import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { type QuickReplies, type QuickReply, readAnswer, withReply } from "./quickReplies.logic";

const QUESTION = MessageId.make("question");
const RUN = RunId.make("answer");

const thread = (run: { status: string; completedAt: string | null }, ...texts: string[]) =>
  ({
    runs: [
      { id: "parent", userMessageId: "earlier", status: "completed", completedAt: "x" },
      { id: RUN, userMessageId: QUESTION, ...run },
    ],
    turnItems: [
      { type: "assistant_message", runId: "parent", text: "From the main thread" },
      ...texts.map((text) => ({ type: "assistant_message", runId: RUN, text })),
    ],
  }) as unknown as Parameters<typeof readAnswer>[0];

it.each([
  ["still writing", thread({ status: "running", completedAt: null }, "Half"), "pending", undefined],
  // regression guard: a side chat that asks for permission would otherwise wait for the full limit
  ["asks for permission", thread({ status: "waiting", completedAt: null }, "Let me"), "failed", ""],
  ["stopped", thread({ status: "interrupted", completedAt: "x" }, "Half"), "failed", ""],
  ["ended without a word", thread({ status: "completed", completedAt: "x" }), "failed", ""],
  ["answered", thread({ status: "completed", completedAt: "x" }, "One", " Two "), "done", "Two"],
])("reads a side chat that %s", (_name, side, status, text) => {
  expect(readAnswer(side, QUESTION)).toEqual(text === undefined ? { status } : { status, text });
});

it("keeps the newest hundred replies", () => {
  const reply = (at: number): QuickReply => ({
    environmentId: EnvironmentId.make("here"),
    sideThreadId: ThreadId.make("side"),
    questionId: QUESTION,
    status: "done",
    text: "",
    at,
  });
  let replies: QuickReplies = {};
  for (let at = 0; at < 101; at++)
    replies = withReply(replies, MessageId.make(`m${at}`), reply(at));
  expect(Object.keys(replies)).toHaveLength(100);
  expect(replies).not.toHaveProperty("m0");
});
