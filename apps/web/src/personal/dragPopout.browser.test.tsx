import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { ThreadContextDragGhost } from "../components/chat/ThreadContextDragGhost";
import Sidebar from "../components/Sidebar";
import { SidebarProvider } from "../components/ui/sidebar";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import {
  useProjects,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
} from "../state/entities";
import { useConnectedEnvironmentIds } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { makeThreadFixture } from "../test-fixtures";
import { useThreadPopoutStore } from "../threadPopoutStore";
import { useThreadSelectionStore } from "../threadSelectionStore";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- a thread in the list needs a connected server
vi.mock("../state/entities", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- a thread in the list needs a connected server
vi.mock("../state/environments", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- a thread in the list needs a connected server
vi.mock("../state/session", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app reads this once, before a test can add a desktop
vi.mock(import("../threadPopoutStore"), async (original) => ({
  ...(await original()),
  threadPopoutsSupported: true as never,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the header and footer need a running server
vi.mock("../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("web");
const thread = makeThreadFixture({
  id: ThreadId.make("thread"),
  environmentId,
  projectId,
  title: "Night race",
});
const threadRef = scopeThreadRef(environmentId, thread.id);
const settings = getClientSettings();
const area = (left: number) => ({
  left,
  top: 0,
  width: 5000,
  height: 5000,
  availLeft: left,
  availTop: 0,
  availWidth: 5000,
  availHeight: 5000,
});
const getScreenDetails = vi.fn(async () => ({ screens: [area(-5000), area(0)] }));
// No window opens, which ends the pop-out after the request that these tests look at.
const open = vi.fn((_url: string, _name: string, _features: string) => null);

/** A desktop with one connected machine that has these threads. */
function desktop(threads = [thread]) {
  const stack = new DisposableStack();
  open.mockClear();
  getScreenDetails.mockClear();
  vi.stubGlobal("open", open);
  vi.stubGlobal("getScreenDetails", getScreenDetails);
  vi.mocked(useProjects).mockReturnValue([
    {
      id: projectId,
      environmentId,
      title: "web",
      workspaceRoot: "/projects/web",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    },
  ]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  // Only threads on a connected machine that the user may operate can be dragged.
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
  stack.defer(() => {
    vi.unstubAllGlobals();
    __setClientSettingsForTests(settings);
  });
  return stack;
}

const pointer = (type: string, x: number, y: number, buttons = 1) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    buttons,
    clientX: x,
    clientY: y,
    screenX: x + 1000,
    screenY: y + 500,
  });

async function dragTo(x: number, y: number, during?: () => Promise<void>) {
  const row = document.querySelector<HTMLElement>(
    `[data-sidebar-row="${scopedThreadKey(threadRef)}"]`,
  )!;
  const title = page.elementLocator(row).getByText("Night race").first().element();
  const box = title.getBoundingClientRect();
  const from = { x: box.x + 4, y: box.y + 4 };
  await act(() => {
    title.dispatchEvent(pointer("pointerdown", from.x, from.y));
  });
  await act(() => {
    document.dispatchEvent(pointer("pointermove", from.x, from.y + 10));
  });
  await act(() => {
    document.dispatchEvent(pointer("pointermove", x, y));
  });
  await during?.();
  await act(() => {
    document.dispatchEvent(pointer("pointerup", x, y, 0));
  });
}

async function openSidebar(threadPopoutWindowsEnabled: boolean) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, threadPopoutWindowsEnabled });
  const screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      <ThreadContextDragGhost />
    </SidebarProvider>,
    { router: "/" },
  );
  await expect.element(screen.getByText("Night race").first()).toBeInTheDocument();
  return screen;
}

const hint = () => page.getByText("Release to open in its own window");

it.each([
  { side: "left", x: () => -300, y: () => 100 },
  { side: "right", x: () => window.innerWidth + 300, y: () => 100 },
  { side: "top", x: () => 40, y: () => -300 },
  { side: "bottom", x: () => 40, y: () => window.innerHeight + 300 },
])("a thread dropped past the $side edge opens in its own window there", async ({ x, y }) => {
  using _desktop = desktop();
  await using _screen = await openSidebar(true);
  await dragTo(x(), y(), () => expect.element(hint()).toBeInViewport({ ratio: 1 }));
  // The pointer is on the new window's title bar.
  const at = `left=${x() + 1000 - 160},top=${y() + 500 - 16}`;
  await expect
    .poll(() => open.mock.calls)
    .toEqual([["about:blank", expect.any(String), `popup,${at}`]]);
  await expect.element(hint()).not.toBeInTheDocument();
});

it("stays in the list after a drop inside the window, just past its edge or with the setting off", async () => {
  using _desktop = desktop();
  {
    await using _screen = await openSidebar(true);
    await dragTo(window.innerWidth - 20, 200);
    await dragTo(-10, 100);
    await dragTo(40, window.innerHeight + 60);
  }
  await using _screen = await openSidebar(false);
  await dragTo(-300, 100, async () => {
    // The ordinary drag label shows, so the drag itself did start.
    await expect.element(page.getByText("Thread", { exact: true })).toBeInTheDocument();
    expect(hint().query()).toBeNull();
  });
  expect(getScreenDetails).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("Escape cancels a drag that is outside the window", async () => {
  using _desktop = desktop();
  await using _screen = await openSidebar(true);
  await dragTo(-300, 100, async () => {
    await expect.element(hint()).toBeInTheDocument();
    await act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await expect.element(hint()).not.toBeInTheDocument();
  });
  expect(getScreenDetails).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("says so and opens nothing when several threads are dragged out", async () => {
  const second = makeThreadFixture({
    id: ThreadId.make("second"),
    environmentId,
    projectId,
    title: "Second race",
  });
  using _desktop = desktop([thread, second]);
  await using _screen = await openSidebar(true);
  const selection = useThreadSelectionStore.getState();
  using _selection = { [Symbol.dispose]: () => useThreadSelectionStore.setState(selection, true) };
  await act(() => {
    useThreadSelectionStore.setState({
      selectedThreadKeys: new Set([
        scopedThreadKey(threadRef),
        scopedThreadKey(scopeThreadRef(environmentId, second.id)),
      ]),
    });
  });
  await dragTo(-300, 100, () =>
    expect.element(page.getByText("Only one thread fits in a window")).toBeInTheDocument(),
  );
  expect(getScreenDetails).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("moves the window a thread already has, and keeps its size", async () => {
  using stack = desktop();
  const view = { innerWidth: 900, innerHeight: 700, moveTo: vi.fn(), resizeTo: vi.fn() };
  const before = useThreadPopoutStore.getState();
  stack.defer(() => useThreadPopoutStore.setState(before, true));
  await using _screen = await openSidebar(true);
  await act(() => {
    useThreadPopoutStore.setState({
      popouts: [{ key: scopedThreadKey(threadRef), threadRef, window: view } as never],
    });
  });
  await dragTo(-300, 100);
  await expect.poll(() => view.moveTo.mock.calls).toEqual([[-300 + 1000 - 160, 100 + 500 - 16]]);
  expect(view.resizeTo.mock.calls).toEqual([[900, 700]]);
  expect(open).not.toHaveBeenCalled();
});
