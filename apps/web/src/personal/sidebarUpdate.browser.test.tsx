import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../test/render";
import { APP_VERSION } from "../branding";
import { AboutSettingsPanel } from "../components/settings/SettingsPanels";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { downloadLocalUpdate, SidebarUpdatePill } from "../components/sidebar/SidebarUpdatePill";
import { SidebarProvider } from "../components/ui/sidebar";
import { showBootError } from "../lib/bootError";

const VERSION = "0.0.50-nightly.2";
// Servers and providers have updates too, which upstream's button would run along.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real one needs a fleet of outdated servers to offer anything
vi.mock("../components/sidebar/useUpdateEverything", () => ({
  useUpdateEverything: () => ({
    hasUpdates: true,
    summary: "Update everything",
    version: null,
    providerCount: 1,
    rows: [],
    machines: [],
    restarts: [],
  }),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app reads this once, before a test can add a desktop
vi.mock(import("../env"), async (original) => ({
  ...(await original()),
  isElectron: true as never,
}));

const available: DesktopUpdateState = {
  enabled: true,
  status: "available",
  channel: "nightly",
  currentVersion: "0.0.50-nightly.1",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: VERSION,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};
const downloaded: DesktopUpdateState = {
  ...available,
  status: "downloaded",
  downloadedVersion: VERSION,
};
let current = available;
const listeners = new Set<(state: DesktopUpdateState) => void>();
/** The desktop's update state, which the app keeps following for the whole file. */
function push(state: DesktopUpdateState) {
  current = state;
  for (const listener of listeners) listener(state);
}
const done = { accepted: true, completed: true, state: downloaded };
const bridge = (localEnvironment: boolean) => ({
  downloadUpdate: vi.fn(async () => done),
  installUpdate: vi.fn(async () => done),
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getUpdateState: async () => current,
  getClientPlatform: () => "win32",
  getLocalEnvironmentEnabled: () => localEnvironment,
  getLocalEnvironmentBootstraps: () => (localEnvironment ? [{ id: "primary" }] : []),
});

/** As `t3-frontend.mjs` ends the page it writes. */
function ownFolder(answer: () => string) {
  const mark = document.appendChild(document.createComment(` t3-build ${APP_VERSION} `));
  const fetched = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(answer()));
  return {
    fetched,
    [Symbol.dispose]: () => {
      mark.remove();
      fetched.mockRestore();
    },
  };
}

it("downloads and installs this app with one click, and leaves servers and providers alone", async () => {
  const desktop = bridge(false);
  push(available);
  using _bridge = stubGlobal("desktopBridge", desktop);
  await using screen = await render(<SidebarUpdatePill />);
  const button = screen.getByRole("button", { name: `Update ${VERSION} ready to download` });
  await userEvent.hover(button);
  await expect.element(page.getByText(/download it and restart/)).toBeVisible();
  await userEvent.click(button);

  await vi.waitFor(() => expect(desktop.installUpdate).toHaveBeenCalledExactlyOnceWith(VERSION));
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});

it("neither downloads nor installs while the app's own server is out of view", async () => {
  const desktop = bridge(true);
  push(available);
  let now = 0;
  using _hurry = vi.spyOn(Date, "now").mockImplementation(() => (now += 5_000));
  using _bridge = stubGlobal("desktopBridge", desktop);
  await using screen = await render(<SidebarUpdatePill />);
  const button = screen.getByRole("button");
  await userEvent.click(button);
  await expect.element(button).not.toHaveAttribute("aria-disabled");
  expect(desktop.downloadUpdate).not.toHaveBeenCalled();

  push(downloaded);
  await expect.element(button).toHaveAccessibleName(/restart and install/);
  await userEvent.click(button);
  await expect.element(button).not.toHaveAttribute("aria-disabled");
  expect(desktop.installUpdate).not.toHaveBeenCalled();
});

it("offers an update from our folder only once its build is there", async () => {
  // The app answers an unknown path with its start page and status 200.
  let folder = "<!doctype html>";
  push(available);
  using _bridge = stubGlobal("desktopBridge", bridge(false));
  using own = ownFolder(() => folder);
  await using screen = await render(
    <SidebarProvider>
      <SidebarChromeFooter isElectron />
      <AboutSettingsPanel />
    </SidebarProvider>,
  );
  const mark = screen.container.querySelector("[data-personal-build]");
  const inAbout = page.getByRole("button", { name: "Download", exact: true });
  await vi.waitFor(() =>
    expect(own.fetched).toHaveBeenCalledWith(`/builds/${VERSION}.html`, expect.anything()),
  );
  const inSidebar = page.getByRole("button", { name: `Update ${VERSION} ready to download` });
  await expect.element(inSidebar).not.toBeInTheDocument();
  await expect.element(inAbout).not.toBeInTheDocument();
  expect(mark?.getAttribute("title")).toContain(`${VERSION} is out, but your own build`);
  expect(await downloadLocalUpdate(window.desktopBridge!, { notifyDownloaded: false })).toBeNull();
  expect(window.desktopBridge!.downloadUpdate).not.toHaveBeenCalled();

  folder = `<!doctype html>\n<!-- t3-build ${VERSION} -->\n`;
  push({ ...available, checkedAt: "2026-01-01T00:00:00.000Z" });
  await expect.element(inSidebar).toBeVisible();
  await expect.element(inAbout).toBeVisible();
  expect(mark?.getAttribute("title")).not.toContain(VERSION);
});

it("marks the build as unofficial and names its version", async () => {
  await using screen = await render(
    <SidebarProvider>
      <div style={{ width: 60 }}>
        <SidebarChromeFooter isElectron={false} />
      </div>
    </SidebarProvider>,
  );
  const mark = screen.container.querySelector("[data-personal-build]");
  expect(mark?.getAttribute("title")).toContain(APP_VERSION);
  expect(mark?.textContent).toBe("Unofficial build");
  // Cut off inside a sidebar that is too narrow for it.
  expect(mark!.scrollWidth).toBeGreaterThan(mark!.clientWidth);
});

it("does not restart the app from the boot error page", async () => {
  const desktop = {
    ...bridge(true),
    getClientPlatform: () => "win32",
    cliCommand: { getState: async () => ({}) },
  };
  push(downloaded);
  using _bridge = stubGlobal("desktopBridge", desktop);
  using _console = vi.spyOn(console, "error").mockImplementation(() => {});
  await using _screen = await render(<div id="boot-shell" />);
  showBootError(new Error("broken"));
  await userEvent.click(page.getByRole("button", { name: "Restart to update" }));

  await expect
    .element(page.getByText(/cannot see whether agents are working/).first())
    .toBeVisible();
  expect(desktop.installUpdate).not.toHaveBeenCalled();
});

it("offers no update on the boot error page in our own folder", async () => {
  const desktop = { ...bridge(true), cliCommand: { getState: async () => ({}) } };
  push(available);
  using _bridge = stubGlobal("desktopBridge", desktop);
  using _own = ownFolder(() => "<!doctype html>");
  using _console = vi.spyOn(console, "error").mockImplementation(() => {});
  await using screen = await render(<div id="boot-shell" />);
  showBootError(new Error("broken"));
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(screen.container.ownerDocument.getElementById("boot-error-update")!.hidden).toBe(true);
});
