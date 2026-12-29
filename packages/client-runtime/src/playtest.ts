import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

export function playtestHeading(text: string) {
  if (!text.startsWith("Playtest ")) return null;
  const header = /^Playtest [a-f0-9]{7,40}(?=\r?\n|$)/u.exec(text)?.[0];
  return header && !text.includes("\nPlaytest ") ? header : null;
}

// A message can identify a build, never select a command or pass arguments to it.
export function playtestAction<T extends { readonly name: string }>(actions: readonly T[]) {
  const matches = actions.filter((action) => action.name === "Play latest build");
  return matches.length === 1 ? matches[0] : undefined;
}

export const feedbackKinds = [
  { icon: "\u{1f44d}", label: msg("Good") },
  { icon: "\u{1f44e}", label: msg("Needs work") },
  { icon: "\u{1f41b}", label: msg("Bug") },
  { icon: "\u{1f399}", label: msg("Comment") },
];

export function playtestCitation(
  thread: ScopedThreadRef,
  messageId: MessageId,
  heading: string,
  label: string,
): AssistantCitation {
  return {
    version: 1,
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    messageId,
    text: heading,
    start: 0,
    end: heading.length,
    prefix: "",
    suffix: "",
    comment: label,
  };
}

export function feedbackVoiceTarget(
  citation: AssistantCitation,
  commitDraft: (text: string) => void,
) {
  const ownerKey = feedbackOwner(citation);
  return {
    ownerKey,
    label: citation.text,
    readDraft: () => ({ ownerKey, text: "", selection: { start: 0, end: 0 } }),
    recordingHandler: null,
    commitDraft,
  };
}

export function feedbackOwner(
  citation: Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">,
) {
  return JSON.stringify([
    "playtest",
    citation.environmentId,
    citation.threadId,
    citation.messageId,
  ]);
}
