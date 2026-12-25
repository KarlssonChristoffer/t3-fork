import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { reportedScheduledRunStatus, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { terminalEnvironment } from "../state/terminal";

const ANSWER_MS = 10_000;
// A task that is only due starts after the restart just as well.
const DUE_NOW_MS = 10_000;
const NAMED = 3;

export type Shell = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "title"
  | "lineage"
  | "status"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "handoffBlocked"
>;

const quote = (text: string) => `“${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`;

/** What a server restart would end in this thread, or null. */
export function threadWork(thread: Shell): string | null {
  const reasons: string[] = [];
  const working = (thread.activityRunStatus ?? null) !== null;
  if (thread.pendingRuntimeRequest !== null) reasons.push("waiting for your answer");
  // A held message sits behind a run that ended, which hides it from `status`. A run that still
  // works sets `handoffBlocked` too.
  else if (thread.status === "queued" || (thread.handoffBlocked && !working)) {
    reasons.push("queued message");
  }
  if (working) reasons.push("agent working");
  // The server stores a pull request watch and picks it up again when it starts.
  const tasks = (thread.pendingBackgroundTasks ?? []).filter(
    (task) => !isPullRequestWatchTask(task),
  );
  if ((thread.runningSubagentCount ?? 0) > 0 || tasks.some((task) => task.kind === "subagent")) {
    reasons.push("subagents");
  }
  for (const task of tasks) {
    if (task.kind === "subagent") continue;
    const kind = task.kind === "monitor" ? "monitor" : "background command";
    reasons.push(task.description ? `${kind} ${quote(task.description)}` : kind);
  }
  if (reasons.length > 0) return reasons.join(", ");
  return isLiveSubagentShell({ ...thread, pendingBackgroundTasks: tasks }) ? "agent working" : null;
}

/** One line per thread with work. A subagent's work is named by the thread the user knows. */
export function threadsWithWork(threads: ReadonlyArray<Shell>): string[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const found = new Map<Shell["id"], string>();
  for (const thread of threads) {
    const work = threadWork(thread);
    if (work === null) continue;
    let owner = thread;
    const seen = new Set([thread.id]);
    while (owner.lineage.relationshipToParent === "subagent") {
      const parentId = owner.lineage.parentThreadId;
      const parent = parentId === null || seen.has(parentId) ? undefined : byId.get(parentId);
      if (parent === undefined) break;
      seen.add(parent.id);
      owner = parent;
    }
    if (owner === thread) found.set(thread.id, `${quote(thread.title)} (${work})`);
    else if (!found.has(owner.id)) found.set(owner.id, `${quote(owner.title)} (subagents)`);
  }
  return Array.from(found.values());
}

export function scheduledTaskHasWork(
  task: Pick<
    ScheduledTask,
    "enabled" | "nextRunAt" | "lastRunStatus" | "lastRunQueued" | "lastRunInProgress"
  >,
  now: number,
): boolean {
  const status = reportedScheduledRunStatus(task);
  return (
    status === "running" ||
    status === "queued" ||
    (task.enabled &&
      task.nextRunAt !== null &&
      Math.abs(Date.parse(task.nextRunAt) - now) <= DUE_NOW_MS)
  );
}

export function workMessage(work: ReadonlyArray<string>): string {
  const more = work.length > NAMED ? ` and ${work.length - NAMED} more` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
  return `A restart would stop this: ${work.slice(0, NAMED).join("; ")}${more}. Try again when it is done. Commands that never end, like a dev server, have to be stopped first.`;
}

/** A subscription never settles, so this takes its newest value; null when none comes. */
async function newest<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  signal: AbortSignal,
): Promise<A | null> {
  const { promise, resolve } = Promise.withResolvers<A | null>();
  signal.addEventListener("abort", () => resolve(null), { once: true });
  const stop = appAtomRegistry.subscribe(
    atom,
    (result) => {
      if (result._tag !== "Initial") resolve(result._tag === "Success" ? result.value : null);
    },
    { immediate: true },
  );
  try {
    return await promise;
  } finally {
    stop();
  }
}

/** What the shell stream leaves out: archived threads, schedules, terminals and workflows. */
export async function workBesideThreads(
  environmentId: EnvironmentId,
): Promise<{ readonly work: ReadonlyArray<string>; readonly complete: boolean }> {
  const signal = AbortSignal.timeout(ANSWER_MS);
  const [archived, tasks, terminals, workflows] = await Promise.all([
    executeAtomQuery(
      appAtomRegistry,
      orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
      { signal, refresh: true, reportFailure: false, reportDefect: false },
    ),
    newest(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }), signal),
    newest(terminalEnvironment.metadata({ environmentId, input: null }), signal),
    newest(serverEnvironment.workflowsLive({ environmentId, input: {} }), signal),
  ]);
  const now = Date.now();
  const work = [
    ...threadsWithWork(archived._tag === "Success" ? archived.value.threads : []).map(
      (line) => `archived ${line}`,
    ),
    ...(tasks?.tasks ?? [])
      .filter((task) => scheduledTaskHasWork(task, now))
      .map((task) => `scheduled task ${quote(task.title)}`),
    ...(terminals ?? [])
      .filter((terminal) => terminal.hasRunningSubprocess)
      .map((terminal) => {
        const thread = readThreads(environmentId).threads.find(
          ({ id }) => id === terminal.threadId,
        );
        return `terminal ${quote(terminal.label)}${thread ? ` in ${quote(thread.title)}` : ""}`;
      }),
    ...(workflows?.runs ?? [])
      .filter((run) => run.status === "running")
      .map((run) => `workflow ${quote(run.title)}`),
  ];
  return { work, complete: archived._tag === "Success" && !!tasks && !!terminals && !!workflows };
}

export function readThreads(environmentId: EnvironmentId) {
  const { status, snapshot } = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  return {
    live: status === "live" && Option.isSome(snapshot),
    threads: Option.isSome(snapshot) ? snapshot.value.threads : [],
  };
}
