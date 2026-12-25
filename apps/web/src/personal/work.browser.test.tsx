import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts/orchestrationV2";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";

// Loaded lazily by the route; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  answerRpc,
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { stubGlobal } from "../../test/render";
import { installLocalUpdate } from "../components/sidebar/SidebarUpdatePill";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentShell } from "../state/shell";
import { requireNoWorkInApp } from "./work";

const live = vi.hoisted(() => ({ push: (_: OrchestrationV2ShellStreamItem) => {} }));

// The socket is the only fake layer. This one also lets a test push shell rows.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the app has no other seam for its socket, as in Sidebar.shortcuts.browser.test.tsx
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const pushed = Stream.callback<OrchestrationV2ShellStreamItem>((queue) =>
    Effect.sync(() => {
      live.push = (item) => void Queue.offerUnsafe(queue, item);
    }),
  );
  const connect: FakeDriver["connect"] = (entry) =>
    fakeDriver.connect(entry).pipe(
      Effect.map((lease) => ({
        ...lease,
        session: {
          ...lease.session,
          client: new Proxy(lease.session.client, {
            get: (target, method) => {
              const call = Reflect.get(target, method) as (
                input: unknown,
              ) => Stream.Stream<unknown>;
              return method === ORCHESTRATION_V2_WS_METHODS.subscribeShell
                ? (input: unknown) => Stream.merge(call(input), pushed)
                : call;
            },
          }),
        },
      })),
    );
  return {
    ...actual,
    layer: Layer.succeed(actual.ConnectionDriver, { ...fakeDriver, connect }),
  };
});

const shell = () => appAtomRegistry.get(environmentShell.stateValueAtom(ENVIRONMENT_ID));
let sequence = 1_000;
function change(changes: Record<string, unknown>) {
  const { threads } = Option.getOrThrow(shell().snapshot);
  sequence += 1;
  live.push({
    kind: "thread.updated",
    sequence,
    location: "active",
    thread: { ...threads[0]!, ...changes },
  });
}
const archived = (threads: ReadonlyArray<unknown> = []) => ({
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads,
});

async function openIdleApp() {
  const thread = threadWithHistory("thread-a", 1);
  const stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([thread]));
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
      Effect.succeed(archived()),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.scheduledTasksSubscribe, () =>
      Stream.concat(Stream.make({ tasks: [] }), Stream.never),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.workflowsSubscribe, () =>
      Stream.concat(Stream.make({ workflows: [], runs: [], questions: [] }), Stream.never),
    ),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  await vi.waitFor(() => expect(shell().status).toBe("live"));
  const installUpdate = vi.fn(async () => ({ accepted: true, completed: true, state: {} }));
  const bridge = {
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [{ id: "primary" }],
    getWindowZoomFactor: () => 1,
    onUpdateState: () => () => {},
    installUpdate,
  } as unknown as DesktopBridge;
  stack.use(stubGlobal("desktopBridge", bridge));
  const report = vi.fn();
  return {
    installUpdate,
    report,
    install: () => installLocalUpdate(bridge, "0.0.50-nightly.2", report),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("installs only while nothing works, and says what is in the way", async () => {
  await using app = await openIdleApp();

  change({
    pendingBackgroundTasks: [{ taskId: "1", kind: "command", description: "vite dev" }],
  });
  await vi.waitFor(async () => {
    await expect(requireNoWorkInApp()).rejects.toThrow("vite dev");
  });
  expect(await app.install()).toBe(false);
  expect(app.report).toHaveBeenCalledWith(
    "Not updated yet",
    expect.stringMatching(/“Thread thread-a” \(background command “vite dev”\).*dev server/),
  );
  expect(app.installUpdate).not.toHaveBeenCalled();

  change({ pendingBackgroundTasks: [] });
  await vi.waitFor(() => requireNoWorkInApp());
  expect(await app.install()).toBe(true);
  expect(app.installUpdate).toHaveBeenCalledExactlyOnceWith("0.0.50-nightly.2");
});

it("sees a run that starts while the server is still answering", async () => {
  await using app = await openIdleApp();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  using _slow = answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
    Effect.promise(async () => {
      asked.resolve();
      await answer.promise;
      return archived();
    }),
  );
  const installing = app.install();
  await asked.promise;
  change({ status: "running", activityRunStatus: "running" });
  await vi.waitFor(() =>
    expect(Option.getOrThrow(shell().snapshot).threads[0]!.status).toBe("running"),
  );
  answer.resolve();

  expect(await installing).toBe(false);
  expect(app.report).toHaveBeenCalledWith(
    "Not updated yet",
    expect.stringContaining("“Thread thread-a” (agent working)"),
  );
  expect(app.installUpdate).not.toHaveBeenCalled();
});

it("counts work in an archived thread, and a server that does not answer as working", async () => {
  await using app = await openIdleApp();
  const row = Option.getOrThrow(shell().snapshot).threads[0]!;
  using _busy = answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
    Effect.succeed(archived([{ ...row, title: "Old one", status: "running" }])),
  );
  await expect(requireNoWorkInApp()).rejects.toThrow("archived “Old one”");

  using _broken = answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
    Effect.die("gone"),
  );
  expect(await app.install()).toBe(false);
  expect(app.report).toHaveBeenCalledWith(
    "Not updated yet",
    expect.stringContaining("cannot see whether agents are working"),
  );
  expect(app.installUpdate).not.toHaveBeenCalled();
});
