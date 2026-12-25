import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { describe, expect, it } from "vite-plus/test";

import { scheduledTaskHasWork, threadsWithWork, threadWork } from "./work";

type Shell = Parameters<typeof threadWork>[0];
const lineage = (parentThreadId: ThreadId | null) => ({
  rootThreadId: parentThreadId ?? ThreadId.make("own"),
  parentThreadId,
  relationshipToParent: parentThreadId === null ? null : ("subagent" as const),
});
const idle: Shell = {
  id: ThreadId.make("parent"),
  title: "Fix login",
  lineage: lineage(null),
  status: "completed",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
};

describe("threadWork", () => {
  it.each(["idle", "completed", "failed", "interrupted", "cancelled"] as const)(
    "lets a restart through when the last run is %s",
    (status) => expect(threadWork({ ...idle, status })).toBeNull(),
  );

  it("lets a restart through while a pull request is watched, which the server resumes", () => {
    const pendingBackgroundTasks = derivePendingBackgroundWork({
      latestRun: null,
      providerThreads: [],
      turnItems: [],
      pullRequests: [
        {
          host: "github.com",
          repository: "a/b",
          number: 7,
          url: "https://github.com/a/b/pull/7",
          source: "agent",
          watch: { startedAt: "2026-01-01T00:00:00.000Z" },
          snapshot: { state: "open" },
        } as never,
      ],
    });
    expect(pendingBackgroundTasks).toHaveLength(1);
    expect(threadWork({ ...idle, pendingBackgroundTasks })).toBeNull();
  });

  it("does not call an ordinary running turn queued, which blocks a handoff too", () =>
    expect(
      threadWork({
        ...idle,
        status: "running",
        activityRunStatus: "running",
        handoffBlocked: true,
      }),
    ).toBe("agent working"));

  it.each([
    ["a queued turn", { status: "queued" }, "queued message"],
    ["a turn held behind a failed one", { status: "failed", handoffBlocked: true }, "queued"],
    ["a run", { status: "running" }, "working"],
    ["a run behind the latest", { activityRunStatus: "waiting" }, "working"],
    ["a subagent", { runningSubagentCount: 1 }, "subagents"],
    [
      "a dev server",
      {
        pendingBackgroundTasks: [{ taskId: "1", kind: "command", description: "vite dev" }],
      },
      "background command “vite dev”",
    ],
    ["a monitor", { pendingBackgroundTasks: [{ taskId: "1", kind: "monitor" }] }, "monitor"],
  ] satisfies ReadonlyArray<readonly [string, Partial<Shell>, string]>)(
    "counts %s",
    (_, change, reason) => expect(threadWork({ ...idle, ...change })).toContain(reason),
  );
});

it("names the thread the user knows for a subagent's work, once", () => {
  const child = (id: string): Shell => ({
    ...idle,
    id: ThreadId.make(id),
    title: "Explore",
    lineage: lineage(idle.id),
    status: "running",
  });
  expect(threadsWithWork([child("one"), idle, child("two")])).toEqual(["“Fix login” (subagents)"]);
});

it("counts a scheduled task that runs, waits in the queue or is about to start", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const task = {
    enabled: true,
    nextRunAt: "2026-01-01T01:00:00.000Z",
    lastRunStatus: "succeeded",
  } as const;
  expect(scheduledTaskHasWork(task, now)).toBe(false);
  expect(scheduledTaskHasWork({ ...task, lastRunStatus: "running" }, now)).toBe(true);
  expect(scheduledTaskHasWork({ ...task, lastRunQueued: true }, now)).toBe(true);
  expect(scheduledTaskHasWork({ ...task, lastRunInProgress: true }, now)).toBe(true);
  // Every minute: idle most of it, or it would hold back every restart.
  expect(scheduledTaskHasWork({ ...task, nextRunAt: "2026-01-01T00:00:30.000Z" }, now)).toBe(false);
  const due = { ...task, nextRunAt: "2026-01-01T00:00:05.000Z" };
  expect(scheduledTaskHasWork(due, now)).toBe(true);
  expect(scheduledTaskHasWork({ ...due, enabled: false }, now)).toBe(false);
});
