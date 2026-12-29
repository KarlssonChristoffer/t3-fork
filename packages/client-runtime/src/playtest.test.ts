import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import {
  feedbackVoiceTarget,
  playtestCitation,
  playtestHeading,
  playtestAction,
} from "./playtest.ts";

describe("playtest cards", () => {
  it("only accepts a standalone build header at the start of a reply", () => {
    expect(playtestHeading("Playtest 457928a\r\nNew engine")).toBe("Playtest 457928a");
    for (const text of [
      "Playtest latest",
      "Playtest 457928a && run",
      "Playtest 123456",
      "Example\nPlaytest 457928a",
      "Playtest 1234567\nPlaytest 7654321",
    ]) {
      expect(playtestHeading(text)).toBeNull();
    }
  });
  it("keeps two observations independently editable after the launcher advances", () => {
    const thread = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("game") };
    const build = "Playtest 457928a";
    const source = MessageId.make("announcement");
    const bug = playtestCitation(thread, source, build, "Bug");
    const good = playtestCitation(thread, source, build, "Good");
    const prompt = [
      "Existing draft",
      serializeAssistantCitation(bug),
      serializeAssistantCitation(good),
    ].join(" ");
    expect(collectAssistantCitations(prompt).map(({ citation }) => citation)).toEqual([bug, good]);
    const target = feedbackVoiceTarget(bug, () => {});
    expect(target.recordingHandler).toBeNull();
    expect(target.ownerKey).not.toBe(
      feedbackVoiceTarget({ ...bug, threadId: ThreadId.make("other") }, () => {}).ownerKey,
    );
  });

  it("only binds an unambiguous configured action", () => {
    const action = { name: "Play latest build" };
    expect(playtestAction([action])).toBe(action);
    expect(playtestAction([action, action])).toBeUndefined();
    expect(playtestAction([{ name: "Play latest build extra" }])).toBeUndefined();
  });
});
