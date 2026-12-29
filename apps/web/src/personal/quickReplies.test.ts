import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { type QuickReplies, type QuickReply, readAnswer, withReply } from "./quickReplies.logic";

const QUESTION = MessageId.make("question");
const RUN = RunId.make("answer");

const thread = (run: { status: string; completedAt: string | null }, ...texts: string[]) =>
  ({
    runtimeRequests: [],
    runs: [
      { id: "parent", userMessageId: "earlier", status: "completed", completedAt: "x" },
      { id: RUN, userMessageId: QUESTION, ...run },
    ],
    turnItems: [
      { type: "assistant_message", runId: "parent", text: "From the main thread" },
      ...texts.map((text) => ({ type: "assistant_message", runId: RUN, text })),
    ],
  }) as unknown as Parameters<typeof readAnswer>[0];

const RUNNING = thread({ status: "running", completedAt: null });
const tool = (toolName: string) => ({ type: "dynamic_tool", toolName });
const working = (item: object) => ({ ...RUNNING, turnItems: [{ runId: RUN, ...item }] });

it.each([
  ["still writing", thread({ status: "running", completedAt: null }, "Half"), "pending", undefined],
  // regression guard: its run stays "running", so it used to hold the user up for the full limit
  ["asks for permission", { ...RUNNING, runtimeRequests: [{ status: "pending" }] }, "failed", ""],
  ["runs a command", working({ type: "command_execution" }), "failed", ""],
  ["uses a T3 tool", working(tool("mcp__t3-code__schedule_task")), "failed", ""],
  ["looks something up", working(tool("mcp__t3-code__t3_thread_read")), "pending", undefined],
  ["stopped", thread({ status: "interrupted", completedAt: "x" }, "Half"), "failed", ""],
  ["ended without a word", thread({ status: "completed", completedAt: "x" }), "failed", ""],
  ["answered", thread({ status: "completed", completedAt: "x" }, "One", " Two "), "done", "Two"],
])("reads a side chat that %s", (_name, side, status, text) => {
  expect(readAnswer(side as Parameters<typeof readAnswer>[0], QUESTION)).toEqual(
    text === undefined ? { status } : { status, text },
  );
});

it("keeps the newest hundred replies", () => {
  const reply = (at: number): QuickReply => ({
    environmentId: EnvironmentId.make("here"),
    sideThreadId: ThreadId.make("side"),
    questionId: QUESTION,
    status: "done",
    text: "",
    deleted: true,
    at,
  });
  let replies: QuickReplies = {};
  for (let at = 0; at < 101; at++)
    replies = withReply(replies, MessageId.make(`m${at}`), reply(at));
  expect(Object.keys(replies)).toHaveLength(100);
  expect(replies).not.toHaveProperty("m0");
});
