import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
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
import { environmentSummaries } from "../state/presentation";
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

export const REPLIES_KEY = "personal:quick-replies:v1";
const NO_REPLIES: QuickReplies = {};
export const SETTINGS_KEY = "personal:quick-reply-settings:v1";
export const DEFAULT_SETTINGS: QuickReplySettings = { enabled: true, models: {} };
const ANSWER_MS = 90_000;
const CLEAN_UP_MS = 7 * 24 * 60 * 60 * 1000;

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

/** Deleting also stops an answer that took too long. */
async function deleteSideChat(messageId: MessageId, reply: QuickReply): Promise<void> {
  const { environmentId, sideThreadId: threadId } = reply;
  const deleted = await run(threadEnvironment.delete, { environmentId, input: { threadId } });
  if (deleted._tag === "Failure") return;
  updateReplies((replies) => {
    const current = replies[messageId];
    return current ? withReply(replies, messageId, { ...current, deleted: true }) : replies;
  });
}

async function finish(messageId: MessageId, reply: QuickReply, end: Finished): Promise<void> {
  // Another tab may have finished it already, and would then be right.
  updateReplies((replies) =>
    replies[messageId]?.status === "done"
      ? replies
      : withReply(replies, messageId, { ...reply, ...end }),
  );
  await deleteSideChat(messageId, reply);
}

const busy = new Set<ThreadId>();

/** One tab looks after a side chat at a time. The next one takes over when that tab is closed. */
async function exclusively(threadId: ThreadId, work: () => Promise<void>): Promise<void> {
  if (busy.has(threadId)) return;
  busy.add(threadId);
  try {
    // A page over plain http has no locks.
    if (navigator.locks) await navigator.locks.request(`personal:quick-reply:${threadId}`, work);
    else await work();
  } finally {
    busy.delete(threadId);
  }
}

async function sendQuestion(
  sourceThreadId: ThreadId,
  reply: QuickReply,
  message: { readonly text: string; readonly context?: OrchestrationMessageContext },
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
  // It has to ask before it changes files or runs most commands, and `readAnswer` gives up then.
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
      message: { messageId: questionId, role: "user", ...message, attachments: [] },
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
  readonly context: OrchestrationMessageContext | undefined;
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
    deleted: false,
    at: Date.now(),
  };
  updateReplies((replies) => withReply(replies, input.messageId, reply));
  const text = quickReplyPrompt({ text: input.text, attachments: input.attachments.length });
  const context = withoutAttachments(input.context);
  await exclusively(reply.sideThreadId, async () => {
    const sent = await sendQuestion(
      threadId,
      reply,
      context === undefined ? { text } : { text, context },
      settings.models[environmentId],
    );
    await finish(input.messageId, reply, sent ? await waitForAnswer(reply) : FAILED);
  });
}

/** Attachments belong to the message they were sent with. Quotes and other text can go along. */
function withoutAttachments(
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext | undefined {
  const records = context?.records.filter((record) => !("attachmentId" in record));
  return context === undefined || !records?.length ? undefined : { ...context, records };
}

async function finishLeftOvers(environmentId: EnvironmentId): Promise<void> {
  const leftOvers = Object.entries(readReplies()).filter(
    ([, reply]) =>
      !reply.deleted &&
      reply.environmentId === environmentId &&
      // A side chat the server never made cannot be deleted either.
      Date.now() - reply.at < CLEAN_UP_MS,
  );
  await Promise.all(
    leftOvers.map(([id, reply]) =>
      exclusively(reply.sideThreadId, async () => {
        const messageId = MessageId.make(id);
        const current = readReplies()[id];
        if (current === undefined || current.deleted) return;
        if (current.status === "pending") {
          await finish(messageId, current, await waitForAnswer(current));
        } else {
          await deleteSideChat(messageId, current);
        }
      }),
    ),
  );
}

/** On every new connection: finishes what a reload or a lost connection cut off. */
export function startQuickReplies(): void {
  let connected: ReadonlyArray<EnvironmentId> = [];
  appAtomRegistry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    (ids) => {
      const added = ids.filter((id) => !connected.includes(id));
      connected = ids;
      for (const id of added) void finishLeftOvers(id);
    },
    { immediate: true },
  );
}
