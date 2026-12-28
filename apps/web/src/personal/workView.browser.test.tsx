import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { readComposerDraftPrompt } from "~/composerDraftStore";
import * as primaryAuth from "~/environments/primary/auth";
import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
// Loaded lazily by the button; its first transform would eat the test's timeout.
import "./workProjects";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its login and socket, as in Sidebar.search.browser.test.tsx
vi.mock("~/environments/primary/auth", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its login and socket, as in Sidebar.search.browser.test.tsx
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its login and socket, as in Sidebar.search.browser.test.tsx
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const maker = threadWithHistory("maker", 1);
const other = threadWithHistory("other", 1);
const branch = {
  name: "feat/fog",
  when: Date.parse("2026-12-28T11:00:00Z") / 1000,
  clash: true,
  notPushed: 0,
  remoteOnly: false,
  changed: 0,
  common: false,
  combined: false,
  partOf: null,
  inPlaytest: true,
  pull: null,
};
const project = {
  name: "Game",
  folder: "/workspace/render",
  seen: "2999-01-01T00:00:00Z",
  failed: false,
  old: 3,
  notes: [],
  branches: [branch, { ...branch, name: "feat/part", partOf: "feat/fog" }],
  finished: [
    { folder: "/workspace/old", branch: "feat/old", changed: 0, ignored: [] },
    { folder: "/workspace/keys", branch: "feat/keys", changed: 0, ignored: [".env"] },
  ],
  unsaved: [],
  playtest: {
    parts: [
      {
        branch: "feat/fog-playtest",
        title: "`feat/fog-playtest`",
        text: "Thicker fog\n\n- **Try:** the bridge",
      },
    ],
    leftOut: [],
  },
};

async function open(contents: string | null) {
  await using stack = new AsyncDisposableStack();
  localStorage.clear();
  stack.use(installFakeEnvironment([maker, other]));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  const asked = vi.fn();
  stack.use(
    answerRpc(WS_METHODS.projectsReadFile, (input) => {
      asked(input);
      return Effect.succeed({
        relativePath: "~/.t3-work/work.json",
        contents: contents ?? "",
        byteLength: contents?.length ?? 0,
        truncated: false,
        exists: contents !== null,
      });
    }),
  );
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.searchThreads, () =>
      Effect.succeed({
        matches: [other, maker].map(({ id }) => ({
          threadId: id,
          projectId: PROJECT_ID,
          source: "assistant",
          snippet: id === maker.id ? "Pushed on feat/fog." : "Pushed on feat/fog-lamps.",
          messageCreatedAt: null,
        })),
      }),
    ),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${other.id}`));
  return { app: stack.move(), router: screen.router, asked };
}
const button = () => page.getByRole("button", { name: /^Work(:|$)/ });

it("shows what is new to play and its branch, and takes feedback to the thread that names it", async () => {
  const { app, router } = await open(JSON.stringify({ projects: [project] }));
  await using _app = app;
  await expect.element(button()).toHaveAccessibleName("Work: something new to play");
  await button().click();
  const dialog = page.getByRole("dialog", { name: "Work" });
  await expect.element(dialog.getByText("clashes with main")).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "Branches (1)" })).toBeVisible();
  await expect.element(dialog.getByText("Probably:")).toBeVisible();
  await expect
    .element(
      dialog.getByRole("button", {
        name: "1 finished, can be removed · 1 finished, look first · 1 more branch · 3 untouched for two weeks",
      }),
    )
    .toBeVisible();
  await dialog.getByRole("button", { name: "Thicker fog" }).click();
  await dialog.getByRole("button", { name: "Give feedback" }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${maker.id}`),
  );
  expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, maker.id))).toBe(
    "I played “Thicker fog”: ",
  );
  await expect.element(button()).toHaveAccessibleName("Work");
});

it("is absent without the program that writes the file", async () => {
  const { app, asked } = await open(null);
  await using _app = app;
  await vi.waitFor(() =>
    expect(asked).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "~/.t3-work/work.json", allowMissing: true }),
    ),
  );
  await expect.element(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.element(button()).not.toBeInTheDocument();
});
