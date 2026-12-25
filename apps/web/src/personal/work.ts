import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { reportedScheduledRunStatus, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { terminalEnvironment } from "../state/terminal";
import { isBuildReady } from "./buildReady";

const ANSWER_MS = 10_000;
const DUE_SOON_MS = 60_000;
const NAMED = 3;

type Shell = Pick<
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
  if (thread.pendingRuntimeRequest !== null) reasons.push("waiting for your answer");
  // A held message sits behind a run that ended, which hides it from `status`.
  else if (thread.status === "queued" || thread.handoffBlocked) reasons.push("queued message");
  if ((thread.activityRunStatus ?? null) !== null) reasons.push("agent working");
  const tasks = thread.pendingBackgroundTasks ?? [];
  if ((thread.runningSubagentCount ?? 0) > 0 || tasks.some((task) => task.kind === "subagent")) {
    reasons.push("subagents");
  }
  for (const task of tasks) {
    if (task.kind === "subagent") continue;
    const kind = task.kind === "monitor" ? "monitor" : "background command";
    reasons.push(task.description ? `${kind} ${quote(task.description)}` : kind);
  }
  if (reasons.length > 0) return reasons.join(", ");
  return isLiveSubagentShell(thread) ? "agent working" : null;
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
    (task.enabled && task.nextRunAt !== null && Date.parse(task.nextRunAt) <= now + DUE_SOON_MS)
  );
}

export function workMessage(work: ReadonlyArray<string>): string {
  const more = work.length > NAMED ? ` and ${work.length - NAMED} more` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
  return `A restart would stop this: ${work.slice(0, NAMED).join("; ")}${more}. Try again when it is done. Commands that never end, like a dev server, have to be stopped first.`;
}

const UNSEEN =
  "This window cannot see whether agents are working there, so nothing was restarted. Try again in a moment.";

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
async function workBesideThreads(environmentId: EnvironmentId): Promise<string[] | null> {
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
  if (archived._tag !== "Success" || !tasks || !terminals || !workflows) return null;
  const now = Date.now();
  return [
    ...threadsWithWork(archived.value.threads).map((line) => `archived ${line}`),
    ...tasks.tasks
      .filter((task) => scheduledTaskHasWork(task, now))
      .map((task) => `scheduled task ${quote(task.title)}`),
    ...terminals
      .filter((terminal) => terminal.hasRunningSubprocess)
      .map((terminal) => {
        const thread = liveThreads(environmentId)?.find(({ id }) => id === terminal.threadId);
        return `terminal ${quote(terminal.label)}${thread ? ` in ${quote(thread.title)}` : ""}`;
      }),
    ...workflows.runs
      .filter((run) => run.status === "running")
      .map((run) => `workflow ${quote(run.title)}`),
  ];
}

function liveThreads(environmentId: EnvironmentId): ReadonlyArray<Shell> | null {
  const { status, snapshot } = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
  return status === "live" && Option.isSome(snapshot) ? snapshot.value.threads : null;
}

/**
 * Why these servers may not restart now, or null. Not knowing counts as working. Threads are read
 * last, so a caller that restarts right after awaiting this leaves no gap for a new run to be seen.
 */
async function restartDenial(
  environmentIds: () => ReadonlyArray<EnvironmentId> | null,
): Promise<string | null> {
  const asked = environmentIds();
  if (asked === null) return UNSEEN;
  const beside = await Promise.all(asked.map(workBesideThreads));
  const now = environmentIds();
  if (now === null || now.some((id) => !asked.includes(id))) return UNSEEN;
  const work: string[] = [];
  for (const environmentId of now) {
    const threads = liveThreads(environmentId);
    if (threads === null) return UNSEEN;
    work.push(...threadsWithWork(threads));
  }
  for (const lines of beside) {
    if (lines === null) return UNSEEN;
    work.push(...lines);
  }
  return work.length === 0 ? null : workMessage(work);
}

/** The servers that stop with this app; null while one of them is not in view. */
function serversInApp(): ReadonlyArray<EnvironmentId> | null {
  const inside = window.desktopBridge?.getLocalEnvironmentBootstraps().length ?? 0;
  if (inside === 0 && isLocalEnvironmentDisabled()) return [];
  const known = Array.from(appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries)
    .filter(
      ([, { target }]) =>
        target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target),
    )
    .map(([environmentId]) => environmentId);
  return known.length < Math.max(1, inside) ? null : known;
}

/** For servers other than this app's own as well. Undefined means it may restart. */
export async function serverRestartDenial(
  environmentId: EnvironmentId,
): Promise<string | undefined> {
  return (await restartDenial(() => [environmentId])) ?? undefined;
}

/** Throws the reason when restarting this app could stop an agent. */
export async function requireNoWorkInApp(): Promise<void> {
  const denial = await restartDenial(serversInApp);
  if (denial !== null) throw new Error(denial);
}

/** Install in the same breath as the answer: anything awaited in between lets new work start. */
export async function mayInstall(
  version: string | null,
  report: (title: string, description: string) => void,
): Promise<boolean> {
  const denial =
    version === null || (await isBuildReady(version))
      ? await restartDenial(serversInApp)
      : `Your own UI for ${version} is not on this computer yet. It is offered again when it is.`;
  if (denial === null) return true;
  report("Not updated yet", denial);
  return false;
}
