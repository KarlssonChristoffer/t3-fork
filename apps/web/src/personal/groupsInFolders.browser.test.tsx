import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import Sidebar from "~/components/Sidebar";
import { SidebarProvider } from "~/components/ui/sidebar";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { useProjects, useQuietThreadShells, useServerConfigEnvironmentIds } from "~/state/entities";
import { makeThreadFixture } from "~/test-fixtures";
import { useUiStateStore } from "~/uiStateStore";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the sidebar has no other seam for its threads, as in Sidebar.browser.test.tsx
vi.mock("~/state/entities", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the sidebar has no other seam for its route, as in Sidebar.browser.test.tsx
vi.mock("~/hooks/useThreadRouteTarget", { spy: true });

const environmentId = EnvironmentId.make("local");
const swarm = { id: "swarm", name: "Cloud swarm" };

function project(id: string) {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Threads newest first, as the folders sort them. */
function threads(
  ...rows: ReadonlyArray<readonly [title: string, project: string, grouped: boolean]>
) {
  return rows.map(([title, projectId, grouped], index) =>
    makeThreadFixture({
      environmentId,
      id: ThreadId.make(title),
      projectId: ProjectId.make(projectId),
      title,
      createdAt: `2026-01-01T00:00:${String(59 - index).padStart(2, "0")}.000Z`,
      ...(grouped ? { group: swarm } : {}),
    }),
  );
}

async function open(
  shells: ReturnType<typeof threads>,
  route: string | null = null,
  multiline = false,
) {
  await using stack = new AsyncDisposableStack();
  localStorage.clear();
  const settings = getClientSettings();
  const ui = useUiStateStore.getState();
  stack.defer(() => __setClientSettingsForTests(settings));
  stack.defer(() => useUiStateStore.setState(ui, true));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    boringSidebarMultilineRows: multiline,
  });
  vi.mocked(useProjects).mockReturnValue([project("fork"), project("styr")]);
  vi.mocked(useQuietThreadShells).mockReturnValue(shells);
  vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    route === null
      ? null
      : { kind: "server", threadRef: scopeThreadRef(environmentId, ThreadId.make(route)) },
  );
  const screen = stack.use(
    await render(
      <SidebarProvider>
        <div className="flex w-72 min-w-0 flex-col overflow-hidden bg-sidebar">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    ),
  );
  const list = () =>
    [...screen.container.querySelectorAll<HTMLElement>("[data-sidebar-row]")].map((row) => {
      const id = row.dataset.sidebarRow!;
      return id.startsWith("group:") ? "heading" : id.replace(/^local:/, "");
    });
  const row = (id: string) =>
    screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:${id}"]`)!;
  await expect.poll(() => list().length).toBeGreaterThan(0);
  return { app: stack.move(), screen, list, row };
}
const folder = (id: string) => expect.stringMatching(new RegExp(`folder.*${id}`));

it("lists a group's threads together under a heading in each folder that has some", async () => {
  const { app, screen, list, row } = await open(
    threads(
      ["cloud-2", "fork", true],
      ["cloud-1", "fork", true],
      ["other", "fork", false],
      // Started the other two, so it is the oldest of the group.
      ["lead", "fork", true],
      ["trial", "styr", true],
      ["alone", "styr", false],
    ),
  );
  await using _app = app;
  expect(list()).toEqual([
    folder("fork"),
    "heading",
    "lead",
    "cloud-1",
    "cloud-2",
    "other",
    folder("styr"),
    "heading",
    "trial",
    "alone",
  ]);
  const heading = screen.getByRole("button", { name: /^Cloud swarm/ }).first();
  // The arrow keys walk from a thread to its heading, and on to the folder.
  expect(row("lead").dataset.sidebarParent).toBe(
    heading.element().getAttribute("data-sidebar-row"),
  );
  expect(heading.element().getAttribute("data-sidebar-parent")).toBe(
    row("other").dataset.sidebarParent,
  );

  await userEvent.click(heading);
  await expect
    .poll(list)
    .toEqual([folder("fork"), "heading", "other", folder("styr"), "heading", "alone"]);
});

it("counts a group as one row before Show more, and keeps the open thread in view", async () => {
  const swarmRows = Array.from({ length: 9 }, (_, i) => [`cloud-${i}`, "fork", true] as const);
  const single = Array.from({ length: 9 }, (_, i) => [`single-${i}`, "fork", false] as const);
  const { app, screen, list } = await open(threads(...swarmRows, ...single), "cloud-8");
  await using _app = app;
  const before = list();
  expect(before.filter((id) => id.startsWith("cloud-"))).toHaveLength(9);
  expect(before.filter((id) => id.startsWith("single-")).length).toBeLessThan(9);

  await userEvent.click(screen.getByRole("button", { name: /^Cloud swarm/ }));
  await expect.poll(() => list().filter((id) => id.startsWith("cloud-"))).toEqual(["cloud-8"]);

  // A closed folder keeps the open thread alone, without a heading.
  await userEvent.click(screen.getByRole("button", { name: /^fork/ }).first());
  await expect.poll(list).toEqual([folder("fork"), "cloud-8"]);
});
