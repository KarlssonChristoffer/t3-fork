// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { threadWork } from "./work";

const FORGOTTEN_MS = 4 * 24 * 60 * 60_000;
// `personal/pc/work.mjs` reads the branches every ten minutes.
const TOO_OLD_MS = 35 * 60_000;

export interface Branch {
  readonly name: string;
  /** Its last commit, in seconds. */
  readonly when: number;
  readonly clash: boolean;
  readonly notPushed: number;
  readonly remoteOnly: boolean;
  /** Files not committed in its folder, or null when that can't be read. */
  readonly changed: number | null;
  /** The same files lie in several folders, such as what a git hook puts in each. */
  readonly common: boolean;
  /** Holds several parts for the playtest, so it is nobody's own work. */
  readonly combined: boolean;
  readonly partOf: string | null;
  readonly inPlaytest: boolean;
  readonly pull: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly draft: boolean;
    readonly checks: string;
    readonly toMain: boolean;
  } | null;
}
export interface Part {
  readonly branch: string | null;
  readonly title: string;
  readonly text: string;
}
export interface Project {
  readonly name: string;
  readonly folder: string;
  readonly seen: string | null;
  /** The last try to read the branches went wrong, so the list is older or empty. */
  readonly failed: boolean;
  /** How many branches had no commit in two weeks and nothing in them to lose. */
  readonly old: number;
  readonly notes: ReadonlyArray<string>;
  readonly branches: ReadonlyArray<Branch>;
  /** Folders with nothing in them that the main branch lacks, but for `changed` files that lie in many folders. */
  readonly finished: ReadonlyArray<{
    readonly folder: string;
    readonly branch: string;
    readonly changed: number;
    /** Files git ignores that would go with the folder, or null when they can't be read. */
    readonly ignored: ReadonlyArray<string> | null;
  }>;
  /** Folders whose work is on no branch in the list. */
  readonly unsaved: ReadonlyArray<{
    readonly folder: string;
    readonly branch: string;
    readonly changed: number | null;
    readonly common: boolean;
    readonly commits: number;
  }>;
  readonly playtest: {
    readonly parts: ReadonlyArray<Part>;
    readonly leftOut: ReadonlyArray<{ readonly branch: string; readonly why: string }>;
  } | null;
}
export type Thread = Pick<
  EnvironmentThreadShell,
  "branch" | "worktreePath" | "pullRequests" | "settledAt" | "source"
>;
export type StatusTone = "warning" | "info" | "success" | "error" | "outline";

/** What the program on this computer wrote, or null when it is no such file. */
export function readProjects(text: string): ReadonlyArray<Project> | null {
  try {
    const { projects } = JSON.parse(text) as { projects: ReadonlyArray<Project> };
    return projects.every((one) =>
      [one.branches, one.finished, one.unsaved, one.notes].every(Array.isArray),
    )
      ? projects
      : null;
  } catch {
    return null;
  }
}

export const isOld = ({ seen }: Project, now: number) =>
  seen === null || now - Date.parse(seen) > TOO_OLD_MS;

const hasUnsaved = (branch: Branch) =>
  branch.notPushed > 0 || (branch.changed !== 0 && !branch.common);

/** The branches that are somebody's own work, and those that only repeat it or lie on the remote. */
export function sortBranches(
  branches: ReadonlyArray<Branch>,
  isBusy: (branch: Branch) => boolean = () => false,
) {
  const byName = new Map(branches.map((branch) => [branch.name, branch]));
  const own = (branch: Branch) => branch.pull !== null || (!branch.combined && !branch.remoteOnly);
  /** Whether the branch that has all of this one, or one that has all of that, is in the list itself. */
  const isCovered = (branch: Branch) => {
    const seen = new Set<string>();
    for (let name = branch.partOf; name !== null && !seen.has(name);) {
      seen.add(name);
      const whole = byName.get(name);
      if (whole === undefined) return false;
      if (whole.partOf === null) return own(whole);
      name = whole.partOf;
    }
    return false;
  };
  const active: Branch[] = [];
  const rest: Branch[] = [];
  for (const branch of branches) {
    // What isn't saved anywhere else is never folded away, nor what somebody works on.
    const shown =
      hasUnsaved(branch) ||
      isBusy(branch) ||
      branch.pull !== null ||
      (own(branch) && !isCovered(branch));
    if (shown) active.push(branch);
    else rest.push(branch);
  }
  return { active, rest };
}

/** The branch that a part of the playtest came from: agents solve clashes on a copy with this ending. */
export const ownBranch = (name: string) => name.replace(/-playtest$/, "");

export function playtestState(
  branch: Branch,
  parts: ReadonlyArray<Part>,
): "in" | "older" | "absent" {
  if (branch.inPlaytest) return "in";
  return parts.some((part) => part.branch !== null && ownBranch(part.branch) === branch.name)
    ? "older"
    : "absent";
}

/** The thread T3 itself ties to a branch. Agents often work in folders of their own, which T3 doesn't know about. */
export function knownThread<T extends Thread>(
  name: string,
  pull: Pick<NonNullable<Branch["pull"]>, "url"> | null,
  threads: ReadonlyArray<T>,
): T | null {
  const own = threads.filter(
    (thread) =>
      thread.branch === name ||
      (pull !== null && thread.pullRequests.some((one) => one.url === pull.url)),
  );
  return (
    own.find((thread) => thread.branch === name && thread.settledAt === null) ??
    own.find((thread) => thread.settledAt === null) ??
    own[0] ??
    null
  );
}

/** Whether a message is about this branch. The search also finds its words apart, or a longer name. */
export function mentions(text: string, name: string): boolean {
  // A name like "cloud" is an ordinary word.
  if (!/[/_-]/.test(name)) return false;
  const exact = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w/-])(origin/)?${exact}(-playtest)?(?![\\w/-])`, "i").test(text);
}

/** `searched` is false while the thread is still being looked for. The rank puts what the user can act on first. */
export function statusOf(
  branch: Branch,
  thread: Thread | null,
  searched: boolean,
  now: number,
): { readonly label: string; readonly tone: StatusTone; readonly rank: number } {
  const { pull } = branch;
  if (thread?.source.pendingRuntimeRequest)
    return { label: "Waits for your answer", tone: "warning", rank: 0 };
  if (thread && threadWork(thread.source) !== null)
    return { label: "Agent working", tone: "info", rank: 1 };
  if (pull?.checks === "checks FAILED") return { label: "Checks failed", tone: "error", rank: 2 };
  if (
    pull?.toMain &&
    !pull.draft &&
    !branch.clash &&
    !hasUnsaved(branch) &&
    pull.checks !== "checks still running"
  )
    return pull.checks === "checks passed"
      ? { label: "Ready to merge", tone: "success", rank: 3 }
      : { label: "Ready, no checks", tone: "success", rank: 3 };
  if (now - branch.when * 1000 > FORGOTTEN_MS)
    return { label: "Forgotten?", tone: "outline", rank: 6 };
  if (thread)
    return thread.settledAt === null
      ? { label: "Your turn", tone: "warning", rank: 4 }
      : { label: "Thread is settled", tone: "outline", rank: 5 };
  return { label: searched ? "No thread found" : "Finding its thread…", tone: "outline", rank: 5 };
}

/** The folders that no open thread uses, so that nobody removes one from under an agent. */
export function freeFolders(
  finished: Project["finished"],
  threads: ReadonlyArray<Pick<Thread, "branch" | "worktreePath" | "settledAt">>,
) {
  const open = threads.filter((thread) => thread.settledAt === null);
  return finished.filter(
    ({ folder, branch }) =>
      !open.some(
        (thread) =>
          (branch !== "" && thread.branch === branch) ||
          (thread.worktreePath !== null && samePlace(thread.worktreePath, folder)),
      ),
  );
}

/** What can be lost or in the way, in words. */
export function factsOf(
  branch: Pick<Branch, "clash" | "changed" | "common" | "notPushed">,
): string[] {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return [
    ...(branch.clash ? ["clashes with main"] : []),
    ...(branch.changed === null ? ["its folder can't be read"] : []),
    ...(branch.changed && !branch.common ? [`${count(branch.changed, "file")} not committed`] : []),
    ...(branch.notPushed > 0 ? [`${count(branch.notPushed, "commit")} not pushed`] : []),
  ];
}

/** A part's first line, for a row that folds out, and what is left to show below it. */
export function splitPart({ title, text }: Part): { readonly line: string; readonly body: string } {
  const [first = "", ...rest] = text.split("\n");
  // Some agents start with a plain line that sums it up, others go straight to the list.
  const plain = first !== "" && (!/^[-*#>]/.test(first) || /^\*\*[^*]+\*\*$/.test(first));
  const line = (first || title).replace(/\*\*|`/g, "").replace(/^[-*#>\s]*(New:\s*)?/i, "");
  return { line, body: (plain ? rest.join("\n") : text).trim() };
}

const partKeys = ({ playtest }: Project) =>
  (playtest?.parts ?? []).map(({ title, text }) => `${title}:${text.length}`);

/** What the user has seen of a project's playtest, to be kept. */
export const seenParts = (project: Project) => partKeys(project).join("\n");

/** Whether a part came or changed since. One that left is nothing new. */
export function hasNewParts(project: Project, seen: string | undefined): boolean {
  const known = new Set(seen?.split("\n"));
  return partKeys(project).some((key) => !known.has(key));
}

export const samePlace = (a: string, b: string) => {
  const plain = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return plain(a) === plain(b);
};
