import {
  EventId,
  MessageId,
  RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import * as primaryAuth from "~/environments/primary/auth";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  pushThreadEvent,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import {
  askQuickReply,
  isQuickReplyThread,
  REPLIES_KEY,
  SETTINGS_KEY,
  startQuickReplies,
} from "./quickReplies";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its login and socket, as in Sidebar.search.browser.test.tsx
vi.mock("~/environments/primary/auth", { spy: true });
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its login and socket, as in Sidebar.search.browser.test.tsx
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const main = threadWithHistory("main", 1);
const MESSAGE = MessageId.make("main-user-0");

async function open(settings?: unknown, replies?: unknown) {
  await using stack = new AsyncDisposableStack();
  localStorage.clear();
  if (settings !== undefined) localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  if (replies !== undefined) localStorage.setItem(REPLIES_KEY, JSON.stringify(replies));
  // The app outlives a test here, so it has to hear that its storage changed.
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
  stack.use(installFakeEnvironment([main], { acceptCommands: true }));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1200, 800);
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${main.id}`));
  await expect.element(page.getByText("main: question 0").first()).toBeVisible();
  return stack.move();
}

const ask = (text = "How is it going?") =>
  askQuickReply({
    threadRef: scopeThreadRef(ENVIRONMENT_ID, main.id),
    messageId: MESSAGE,
    text,
    context: { version: 1, records: [{ kind: "quote" }, { attachmentId: "image" }] as never },
    attachments: [],
  });
const sent = <T extends OrchestrationV2Command["type"]>(type: T) =>
  dispatchedCommands().find(
    (command): command is Extract<OrchestrationV2Command, { readonly type: T }> =>
      command.type === type,
  );

function answer(threadId: ThreadId, messageId: MessageId, text: string) {
  const runId = RunId.make("side-run");
  const [mainRun] = main.runs;
  const [, mainAnswer] = main.items;
  const common = { threadId, occurredAt: mainAnswer!.updatedAt };
  const run = { ...mainRun!, id: runId, threadId, userMessageId: messageId };
  pushThreadEvent({
    ...common,
    id: EventId.make("run"),
    type: "run.created",
    payload: { ...run, status: "running", completedAt: null },
  } as never);
  pushThreadEvent({
    ...common,
    id: EventId.make("item"),
    type: "turn-item.updated",
    payload: { ...mainAnswer!, id: TurnItemId.make("side-item"), threadId, runId, text },
  } as never);
  pushThreadEvent({
    ...common,
    id: EventId.make("end"),
    type: "run.updated",
    payload: { ...run, status: "completed", completedAt: mainAnswer!.updatedAt },
  } as never);
}

it("shows a side chat's answer under the message, and leaves no side chat behind", async () => {
  await using _app = await open({
    enabled: true,
    models: { [ENVIRONMENT_ID]: { instanceId: "codex", model: "gpt-5.4-mini" } },
  });
  const asked = ask();
  await expect.element(page.getByText("Quick reply", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(sent("message.dispatch")).toBeDefined());
  const question = sent("message.dispatch")!;
  expect(sent("thread.fork")).toMatchObject({ sourceThreadId: main.id, sideChat: true });
  expect(question).toMatchObject({
    threadId: sent("thread.fork")!.targetThreadId,
    modelSelection: { model: "gpt-5.4-mini" },
  });
  expect(sent("thread.runtime-mode.set")).toMatchObject({
    threadId: question.threadId,
    runtimeMode: "approval-required",
  });
  // A title here makes the server ask a model for a better one.
  expect(question.titleSeed).toBeUndefined();
  // An attachment belongs to the message it was sent with.
  expect(question.context?.records).toEqual([{ kind: "quote" }]);
  expect(isQuickReplyThread(question.threadId)).toBe(true);

  await vi.waitFor(() => answer(question.threadId, question.messageId, "Two of three are done."));
  await asked;
  await expect.element(page.getByText("Two of three are done.")).toBeVisible();
  expect(sent("thread.delete")).toMatchObject({ threadId: question.threadId });
});

it("deletes a side chat that a reload or a lost connection left behind", async () => {
  const left = {
    environmentId: ENVIRONMENT_ID,
    sideThreadId: "left-behind",
    questionId: "question",
    status: "done",
    text: "All good.",
    deleted: false,
    at: Number.MAX_SAFE_INTEGER,
  };
  await using _app = await open(undefined, { [MESSAGE]: left });
  await expect.element(page.getByText("All good.")).toBeVisible();
  startQuickReplies();
  await vi.waitFor(() => expect(sent("thread.delete")).toMatchObject({ threadId: "left-behind" }));
  await vi.waitFor(() =>
    expect(JSON.parse(localStorage.getItem(REPLIES_KEY)!)[MESSAGE].deleted).toBe(true),
  );
});

it("asks nothing when it is off, or for a command", async () => {
  await using _app = await open({ enabled: false, models: {} });
  await ask();
  localStorage.clear();
  await ask("/compact");
  expect(sent("thread.fork")).toBeUndefined();
});
