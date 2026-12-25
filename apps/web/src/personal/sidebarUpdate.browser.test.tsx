import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../test/render";
import { APP_VERSION } from "../branding";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { SidebarUpdatePill } from "../components/sidebar/SidebarUpdatePill";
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
  await using screen = await render(<SidebarUpdatePill />);
  await vi.waitFor(() =>
    expect(own.fetched).toHaveBeenCalledWith(`/builds/${VERSION}.html`, expect.anything()),
  );
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();

  folder = `<!doctype html>\n<!-- t3-build ${VERSION} -->\n`;
  push({ ...available, checkedAt: "2026-01-01T00:00:00.000Z" });
  await expect
    .element(screen.getByRole("button", { name: `Update ${VERSION} ready to download` }))
    .toBeVisible();
});

it("marks the build as unofficial and names its version", async () => {
  await using screen = await render(
    <SidebarProvider>
      <SidebarChromeFooter isElectron={false} />
    </SidebarProvider>,
  );
  const mark = screen.container.querySelector("[data-personal-build]");
  expect(mark?.getAttribute("title")).toContain(APP_VERSION);
  expect(mark?.textContent).toBe("Unofficial build");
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
