import { describe, expect, it } from "vite-plus/test";

import {
  type Branch,
  factsOf,
  hasNewParts,
  type Project,
  seenParts,
  freeFolders,
  knownThread,
  mentions,
  playtestState,
  readProjects,
  samePlace,
  sortBranches,
  splitPart,
  statusOf,
  type Thread,
} from "./workView.logic";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const branch = (fields: Partial<Branch> = {}): Branch => ({
  name: "feat/fog",
  when: NOW / 1000 - 3600,
  clash: false,
  notPushed: 0,
  remoteOnly: false,
  changed: 0,
  common: false,
  combined: false,
  partOf: null,
  inPlaytest: false,
  pull: null,
  ...fields,
});
const pull = (fields: Partial<NonNullable<Branch["pull"]>> = {}) => ({
  number: 7,
  title: "Fog",
  url: "https://example.test/7",
  draft: false,
  checks: "checks passed",
  toMain: true,
  ...fields,
});
const thread = (fields: object = {}, source: object = {}) =>
  ({
    branch: null,
    worktreePath: null,
    pullRequests: [],
    settledAt: null,
    ...fields,
    source: { pendingRuntimeRequest: null, status: "idle", handoffBlocked: false, ...source },
  }) as unknown as Thread;

describe("sortBranches", () => {
  it("folds away copies, parts and what is only on the remote", () => {
    const { active, rest } = sortBranches([
      branch(),
      branch({ name: "copy", combined: true }),
      branch({ name: "part", partOf: "feat/fog" }),
      branch({ name: "far", remoteOnly: true }),
    ]);
    expect(active.map(({ name }) => name)).toEqual(["feat/fog"]);
    expect(rest.map(({ name }) => name)).toEqual(["copy", "part", "far"]);
  });

  it("folds a part only into a branch that is in the list", () => {
    const far = branch({ name: "far", remoteOnly: true });
    const near = branch({ name: "near", partOf: "far" });
    expect(sortBranches([far, near]).active).toEqual([near]);
    const deep = branch({ name: "deep", partOf: "part" });
    const part = branch({ name: "part", partOf: "feat/fog", changed: 3, common: true });
    expect(sortBranches([deep, part, branch()]).active).toEqual([branch()]);
    expect(sortBranches([deep, part, branch()], (one) => one === deep).active).toContain(deep);
  });

  it("never folds away work that is saved nowhere else, or a pull request", () => {
    const { rest } = sortBranches([
      branch({ partOf: "x", notPushed: 1 }),
      branch({ combined: true, changed: 2 }),
      branch({ combined: true, changed: null }),
      branch({ remoteOnly: true, pull: pull() }),
    ]);
    expect(rest).toEqual([]);
  });
});

it.each([
  [
    "waits",
    branch({ pull: pull() }),
    thread({}, { pendingRuntimeRequest: {} }),
    "Waits for your answer",
  ],
  [
    "works",
    branch({ pull: pull() }),
    thread({}, { activityRunStatus: "running" }),
    "Agent working",
  ],
  ["failed", branch({ pull: pull({ checks: "checks FAILED" }) }), thread(), "Checks failed"],
  ["ready", branch({ pull: pull() }), thread(), "Ready to merge"],
  ["unsaved", branch({ changed: 1, pull: pull() }), thread(), "Your turn"],
  ["stacked", branch({ pull: pull({ toMain: false }) }), thread(), "Your turn"],
  ["unchecked", branch({ pull: pull({ checks: "no checks" }) }), thread(), "Ready, no checks"],
  ["a draft", branch({ pull: pull({ draft: true }) }), thread(), "Your turn"],
  ["clashes", branch({ clash: true, pull: pull() }), thread(), "Your turn"],
  ["checks run", branch({ pull: pull({ checks: "checks still running" }) }), thread(), "Your turn"],
  ["old", branch({ when: NOW / 1000 - 9 * 86_400 }), thread(), "Forgotten?"],
  ["settled", branch(), thread({ settledAt: "2026-12-28T10:00:00Z" }), "Thread is settled"],
  ["no thread", branch(), null, "No thread found"],
])("says the most important thing first: %s", (_name, one, owner, label) => {
  expect(statusOf(one, owner, true, NOW).label).toBe(label);
});

it("doesn't say that a thread is missing before it has looked", () => {
  expect(statusOf(branch(), null, false, NOW).label).toBe("Finding its thread…");
});

it("offers no folder that an open thread uses", () => {
  const folders = ["a", "b", "c"].map((name) => ({
    folder: `E:/${name}`,
    branch: name,
    changed: 0,
    ignored: [],
  }));
  const threads = [
    thread({ branch: "a" }),
    thread({ worktreePath: "E:\\b" }),
    thread({ branch: "c", settledAt: "2026-12-28T10:00:00Z" }),
  ];
  expect(freeFolders(folders, threads).map(({ branch: name }) => name)).toEqual(["c"]);
});

it("names what can be lost", () => {
  expect(factsOf(branch({ clash: true, changed: 1, notPushed: 2 }))).toEqual([
    "clashes with main",
    "1 file not committed",
    "2 commits not pushed",
  ]);
});

it("finds the open thread of a branch, also by its pull request", () => {
  const settled = thread({ branch: "feat/fog", settledAt: "2026-12-01T00:00:00Z" });
  const open = thread({ pullRequests: [{ number: 7, url: "https://example.test/7" }] });
  const elsewhere = thread({ pullRequests: [{ number: 7, url: "https://other.test/7" }] });
  expect(knownThread("feat/fog", pull(), [thread(), settled, elsewhere, open])).toBe(open);
  expect(knownThread("feat/fog", null, [thread(), settled, open])).toBe(settled);
  expect(knownThread("other", null, [settled, open])).toBeNull();
});

it("knows a part by the branch it was copied from", () => {
  const parts = [{ branch: "feat/fog-playtest", title: "", text: "" }];
  expect(playtestState(branch(), parts)).toBe("older");
  expect(playtestState(branch({ inPlaytest: true }), parts)).toBe("in");
  expect(playtestState(branch({ name: "feat/f" }), parts)).toBe("absent");
});

it.each([
  ["pushed on `feat/fog`.", true],
  ["origin/feat/fog-playtest is up", true],
  ["feat/fog-lamps and x/feat/fog", false],
  ["the feat was fog", false],
])("tells a branch from words like it: %s", (text, about) => {
  expect(mentions(text, "feat/fog")).toBe(about);
  expect(mentions("in the cloud", "cloud")).toBe(false);
});

it("calls a part new when it came or changed, not when one left", () => {
  const playing = (...texts: string[]) =>
    ({
      playtest: { parts: texts.map((text, at) => ({ branch: null, title: `${at}`, text })) },
    }) as unknown as Project;
  const seen = seenParts(playing("fog", "rain"));
  expect(hasNewParts(playing("fog"), seen)).toBe(false);
  expect(hasNewParts(playing("fog", "more rain"), seen)).toBe(true);
  expect(hasNewParts(playing("fog"), undefined)).toBe(true);
  expect(hasNewParts(playing(), undefined)).toBe(false);
});

it("takes a part's first line as its name", () => {
  expect(splitPart({ branch: null, title: "`a`", text: "Fog\n\n- **Try:** it" })).toEqual({
    line: "Fog",
    body: "- **Try:** it",
  });
  expect(splitPart({ branch: null, title: "`a`", text: "**Fog**\n\n- it" })).toEqual({
    line: "Fog",
    body: "- it",
  });
  expect(splitPart({ branch: null, title: "`a`", text: "- **New:** fog.\n- **Try:** it" })).toEqual(
    { line: "fog.", body: "- **New:** fog.\n- **Try:** it" },
  );
});

it("reads only its own file, and paths in either spelling", () => {
  expect(readProjects("<!doctype html>")).toBeNull();
  expect(readProjects('{"machines":[]}')).toBeNull();
  expect(
    readProjects('{"projects":[{"branches":[],"finished":[],"unsaved":[],"notes":[]}]}'),
  ).toHaveLength(1);
  expect(samePlace("E:\\Dev\\Game", "e:/dev/game/")).toBe(true);
});
