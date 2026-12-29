import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import { newMessageId, newThreadId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell, waitForThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import {
  FAILED,
  type QuickReply,
  quickReplyPrompt,
  QuickReplies,
  QuickReplySettings,
  readAnswer,
  withReply,
} from "./quickReplies.logic";

const REPLIES_KEY = "personal:quick-replies:v1";
const NO_REPLIES: QuickReplies = {};
export const SETTINGS_KEY = "personal:quick-reply-settings:v1";
export const DEFAULT_SETTINGS: QuickReplySettings = { enabled: true, models: {} };
const ANSWER_MS = 90_000;

const readReplies = () => readLocalStorageValue(REPLIES_KEY, NO_REPLIES, QuickReplies);
const updateReplies = (update: (replies: QuickReplies) => QuickReplies) =>
  // A full disk must not lose the only record of a side chat that still has to be deleted.
  writeLocalStorageValue(REPLIES_KEY, update, NO_REPLIES, QuickReplies, { keepRejected: true });

export const quickRepliesAtom = Atom.make<QuickReplies>((get) => {
  get.addFinalizer(subscribeLocalStorageKey(REPLIES_KEY, () => get.setSelf(readReplies())));
  return readReplies();
}).pipe(Atom.keepAlive);

/** A quick reply shows under its message, so its side chat's end is no news. */
export function isQuickReplyThread(threadId: ThreadId): boolean {
  return Object.values(appAtomRegistry.get(quickRepliesAtom)).some(
    (reply) => reply.sideThreadId === threadId,
  );
}

type Finished = Pick<QuickReply, "status" | "text">;

const run = <W, A, E>(command: AtomCommand<W, A, E>, value: W) =>
  runAtomCommand(appAtomRegistry, command, value, { reportFailure: false, reportDefect: false });

async function waitForAnswer(reply: QuickReply): Promise<Finished> {
  const atom = environmentThreadDetails.stateAtom({
    environmentId: reply.environmentId,
    threadId: reply.sideThreadId,
  });
  let answer: Finished = FAILED;
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom,
    predicate: (state) => {
      if (state.status === "deleted") return true;
      const read = Option.map(state.data, (thread) => readAnswer(thread, reply.questionId));
      if (Option.isNone(read) || read.value.status === "pending") return false;
      answer = read.value;
      return true;
    },
    timeoutMs: ANSWER_MS,
  });
  return answer;
}

async function finish(messageId: MessageId, reply: QuickReply, end: Finished): Promise<void> {
  updateReplies((replies) => withReply(replies, messageId, { ...reply, ...end }));
  // Also stops an answer that took too long.
  await run(threadEnvironment.delete, {
    environmentId: reply.environmentId,
    input: { threadId: reply.sideThreadId },
  });
}

async function sendQuestion(
  sourceThreadId: ThreadId,
  reply: QuickReply,
  prompt: string,
  modelSelection: ModelSelection | undefined,
): Promise<boolean> {
  const { environmentId, sideThreadId: threadId, questionId } = reply;
  const title = "Quick reply";
  const forked = await run(threadEnvironment.forkSideChat, {
    environmentId,
    input: { sourceThreadId, targetThreadId: threadId, title },
  });
  if (forked._tag === "Failure") return false;
  if (!(await waitForThreadShell(scopeThreadRef(environmentId, threadId)))) return false;
  // It has to ask before it changes anything, and `readAnswer` gives up when it asks.
  const runtimeMode = "approval-required";
  const createdAt = new Date().toISOString();
  const mode = await run(threadEnvironment.setRuntimeMode, {
    environmentId,
    input: { threadId, runtimeMode, createdAt },
  });
  if (mode._tag === "Failure") return false;
  // Without `titleSeed`, or the server would ask a model to name the side chat.
  const asked = await run(threadEnvironment.startTurn, {
    environmentId,
    input: {
      threadId,
      message: { messageId: questionId, role: "user", text: prompt, attachments: [] },
      ...(modelSelection === undefined ? {} : { modelSelection }),
      runtimeMode,
      interactionMode: "default",
      createdAt,
      resendAfterSocketLoss: false,
    },
  });
  return asked._tag === "Success";
}

/** Side chats and subagents cannot start side chats, and neither can an older server. */
function canAnswer(threadRef: ScopedThreadRef): boolean {
  const lineage = readThreadShell(threadRef)?.lineage;
  const server = appAtomRegistry.get(serverEnvironment.configValueAtom(threadRef.environmentId));
  return (
    lineage !== undefined &&
    lineage.sideChat !== true &&
    lineage.relationshipToParent !== "subagent" &&
    server?.environment.capabilities.sideChats === true
  );
}

/**
 * Asks a side chat of the thread for a quick reply to a message its agent has not read yet. The
 * message itself is sent as always: nothing here can hold it up or change it.
 */
export async function askQuickReply(input: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}): Promise<void> {
  const settings = readLocalStorageValue(SETTINGS_KEY, DEFAULT_SETTINGS, QuickReplySettings);
  if (!settings.enabled || input.text.trim() === "" || isSlashCommand(input)) return;
  if (!canAnswer(input.threadRef)) return;
  const { environmentId, threadId } = input.threadRef;
  const reply: QuickReply = {
    environmentId,
    sideThreadId: newThreadId(),
    questionId: newMessageId(),
    status: "pending",
    text: "",
    at: Date.now(),
  };
  updateReplies((replies) => withReply(replies, input.messageId, reply));
  const sent = await sendQuestion(
    threadId,
    reply,
    quickReplyPrompt({ text: input.text, attachments: input.attachments.length }),
    settings.models[environmentId],
  );
  await finish(input.messageId, reply, sent ? await waitForAnswer(reply) : FAILED);
}

const resumed = new Set<EnvironmentId>();

/** Finishes what a reload cut off, or its side chats would stay behind. */
export function resumeQuickReplies(environmentId: EnvironmentId): void {
  if (resumed.has(environmentId)) return;
  resumed.add(environmentId);
  for (const [messageId, reply] of Object.entries(readReplies())) {
    if (reply.status === "pending" && reply.environmentId === environmentId) {
      void waitForAnswer(reply).then((end) => finish(MessageId.make(messageId), reply, end));
    }
  }
}
