import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

const KEPT_REPLIES = 100;

export const QuickReplySettings = Schema.Struct({
  enabled: Schema.Boolean,
  /** Model choices belong to an environment. One without a choice answers with the thread's own model. */
  models: Schema.Record(Schema.String, ModelSelection),
});
export type QuickReplySettings = typeof QuickReplySettings.Type;

const QuickReply = Schema.Struct({
  environmentId: EnvironmentId,
  /** The side chat that answers. It is deleted once its answer is stored here. */
  sideThreadId: ThreadId,
  questionId: MessageId,
  status: Schema.Literals(["pending", "done", "failed"]),
  text: Schema.String,
  /** Whether the side chat is gone. Until then every new connection tries again to delete it. */
  deleted: Schema.Boolean,
  at: Schema.Number,
});
export type QuickReply = typeof QuickReply.Type;

/** By the id of the message each one answers. */
export const QuickReplies = Schema.Record(Schema.String, QuickReply);
export type QuickReplies = typeof QuickReplies.Type;

export function withReply(
  replies: QuickReplies,
  messageId: MessageId,
  reply: QuickReply,
): QuickReplies {
  const newest = Object.entries({ ...replies, [messageId]: reply }).toSorted(
    ([, left], [, right]) => right.at - left.at,
  );
  return Object.fromEntries(newest.slice(0, KEPT_REPLIES));
}

export function quickReplyPrompt(input: {
  readonly text: string;
  readonly attachments: number;
}): string {
  return [
    "<quick_reply_instructions>",
    "The user typed the message below while the agent in the main thread is still working. The working agent gets the same message separately and acts on it. You only give the user a quick reply in the meantime.",
    "- Reply in one to three plain sentences, in the language of the message. No headings, lists, preamble or sign-off.",
    "- Do not use any tools, and do not start, change or continue any work.",
    "- A question: answer it from the conversation you can see. If the answer is not there, say so. Never guess.",
    "- A request or correction: say briefly how you understood it, and that the working agent will get it. Never say that it is done, or promise when it will be.",
    '- You are not the working agent, and what you see of its work may already be out of date. Speak of it as "the agent", and leave out who you are and what you are not doing.',
    ...(input.attachments > 0
      ? [
          `- The message has ${input.attachments} attachment(s) that you cannot see. Say so if the answer depends on them.`,
        ]
      : []),
    "</quick_reply_instructions>",
    "",
    input.text,
  ].join("\n");
}

export const FAILED = { status: "failed", text: "" } as const;
type Answer =
  | { readonly status: "pending" }
  | { readonly status: "done"; readonly text: string }
  | typeof FAILED;

/** T3 lets an agent use T3's own tools without asking, also in Supervised mode. */
const LOOKS_UP = /t3_thread_(read|list|search)$/;

function doesWork(item: OrchestrationV2ThreadProjection["turnItems"][number]): boolean {
  if (item.type === "dynamic_tool") {
    const name = item.toolName ?? "";
    return name.includes("t3-code") && !LOOKS_UP.test(name);
  }
  return ["command_execution", "file_change", "subagent"].includes(item.type);
}

/** What the side chat has answered so far. Only its last message counts: earlier ones lead up to it. */
export function readAnswer(
  thread: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests" | "turnItems">,
  questionId: MessageId,
): Answer {
  const run = thread.runs.find((candidate) => candidate.userMessageId === questionId);
  if (run === undefined) return { status: "pending" };
  // It was told to only answer. Failing here deletes it, which also stops it.
  if (
    thread.runtimeRequests.some((request) => request.status === "pending") ||
    thread.turnItems.some((item) => item.runId === run.id && doesWork(item))
  ) {
    return FAILED;
  }
  if (run.completedAt === null) return { status: "pending" };
  const last = thread.turnItems.findLast(
    (item) => item.type === "assistant_message" && item.runId === run.id,
  );
  const text = last?.type === "assistant_message" ? last.text.trim() : "";
  return run.status === "completed" && text !== "" ? { status: "done", text } : FAILED;
}
