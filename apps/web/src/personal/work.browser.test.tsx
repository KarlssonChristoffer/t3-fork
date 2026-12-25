import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellStreamItem } from "@t3tools/contracts/orchestrationV2";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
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
import { serverEnvironment } from "../state/server";
import { downloadLocalUpdate, installLocalUpdate } from "../components/sidebar/SidebarUpdatePill";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentShell } from "../state/shell";
import { environmentCatalog } from "../connection/catalog";
import {
  mayCloseSsh,
  mayInstall,
  prepareServerUpdate,
  requireNoWorkInApp,
  serverUpdateDenial,
} from "./restartGuard";
import { noteSshServer } from "./sshServers";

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
const update = {
  state: { status: "downloaded", downloadedVersion: "0.0.50-nightly.2" },
  listeners: new Set<(state: unknown) => void>(),
  push(status: string) {
    update.state = { ...update.state, status };
    for (const listener of update.listeners) listener(update.state);
  },
};
/** Changes what the app reads from an atom, for state the fake environment cannot make. */
function alter(change: (atom: unknown, value: never) => unknown): Disposable {
  // Not a spy: a second one on the same method would replace the first.
  const registry: { get: (atom: Atom.Atom<unknown>) => unknown } = appAtomRegistry;
  const { get } = registry;
  registry.get = (atom) => change(atom, get.call(registry, atom) as never);
  return { [Symbol.dispose]: () => void (registry.get = get) };
}
const SSH = { alias: "devbox", hostname: "devbox", username: null, port: null };
const SSH_ID = EnvironmentId.make("ssh-env");
/** A saved SSH machine; `threads` are what this window sees live there, null when it sees nothing. */
const withSshMachine = (threads: ReadonlyArray<unknown> | null) =>
  alter((atom, value: { entries: Map<EnvironmentId, unknown> }) => {
    if (atom === environmentCatalog.catalogValueAtom) {
      const connection = { environmentId: SSH_ID, label: "Devbox", connectionId: "ssh:1" };
      const entry = {
        enabled: true,
        target: SshConnectionTarget.make(connection),
        profile: Option.some(SshConnectionProfile.make({ ...connection, target: SSH })),
      };
      return { ...value, entries: new Map([...value.entries, [SSH_ID, entry]]) };
    }
    return threads !== null && atom === environmentShell.stateValueAtom(SSH_ID)
      ? { status: "live", snapshot: Option.some({ threads }) }
      : value;
  });
const connectSsh = (kind: "managed" | "external") =>
  noteSshServer(SSH, async () => ({
    target: SSH,
    httpBaseUrl: "",
    wsBaseUrl: "",
    pairingToken: null,
    remoteServerKind: kind,
  }));
/** Makes the guard's wait for a server that never appears short. */
function hurry(): Disposable {
  let now = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => (now += 2_000));
  return { [Symbol.dispose]: () => spy.mockRestore() };
}

const archived = (threads: ReadonlyArray<unknown> = []) => ({
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads,
});

let pushTasks = (_: ReadonlyArray<unknown>) => {};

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
      Stream.callback((queue) =>
        Effect.sync(() => {
          pushTasks = (tasks) => void Queue.offerUnsafe(queue, { tasks });
          pushTasks([]);
        }),
      ),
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
    onUpdateState: (listener: (state: unknown) => void) => {
      update.listeners.add(listener);
      return () => update.listeners.delete(listener);
    },
    getUpdateState: async () => update.state,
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
    expect.stringContaining("cannot see"),
    expect.anything(),
  );
  expect(app.installUpdate).not.toHaveBeenCalled();
});

it("counts the server this app launched on an SSH machine, which an install stops", async () => {
  await using app = await openIdleApp();
  const busy = { ...Option.getOrThrow(shell().snapshot).threads[0]!, activityRunStatus: "running" };
  await connectSsh("managed");
  {
    using _machine = withSshMachine([busy]);
    expect(await app.install()).toBe(false);
    expect(app.report).toHaveBeenLastCalledWith(
      "Not updated yet",
      expect.stringContaining("(agent working) on Devbox"),
    );
    expect(await mayCloseSsh(SSH_ID)).toBe(false);
  }
  {
    using _machine = withSshMachine(null);
    using _hurry = hurry();
    await expect(requireNoWorkInApp()).rejects.toThrow("cannot see Devbox");
  }
  expect(app.installUpdate).not.toHaveBeenCalled();

  using _machine = withSshMachine([busy]);
  await connectSsh("external");
  await requireNoWorkInApp();
});

it("names an SSH machine that is out of reach, where an agent can still work", async () => {
  await using app = await openIdleApp();
  using _machine = withSshMachine(null);
  using _hurry = hurry();
  for (const kind of ["managed", "external"] as const) {
    await connectSsh(kind);
    await expect(
      noteSshServer(SSH, () => Promise.reject(new Error("unreachable"))),
    ).rejects.toThrow("unreachable");
    expect(await app.install()).toBe(false);
    expect(app.report).toHaveBeenLastCalledWith(
      "Not updated yet",
      expect.stringContaining("cannot see Devbox"),
      expect.any(Function),
    );
  }
  expect(await mayInstall("0.0.50-nightly.2", app.report, new Set([SSH_ID]))).toBe(true);
});

it("updates past a server that is down only after a separate, confirmed choice", async () => {
  await using app = await openIdleApp();
  const row = Option.getOrThrow(shell().snapshot).threads[0]!;
  let status = "disconnected";
  let threads: ReadonlyArray<unknown> = [row];
  using _down = alter((atom, value) =>
    atom === environmentShell.stateValueAtom(ENVIRONMENT_ID)
      ? { status, snapshot: Option.some({ threads }) }
      : value,
  );
  using _hurry = hurry();
  expect(await app.install()).toBe(false);
  const [, reason, anyway] = app.report.mock.lastCall!;
  expect(reason).toContain("cannot see Render scenarios");
  const action = anyway({ downloadLocalUpdate, installLocalUpdate });

  action.onClick();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByText(/working there are stopped/)).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(app.installUpdate).not.toHaveBeenCalled();

  // Back in view and working: the same choice no longer installs.
  status = "live";
  threads = [{ ...row, activityRunStatus: "running" }];
  expect(await mayInstall("0.0.50-nightly.2", app.report, new Set([ENVIRONMENT_ID]))).toBe(false);
  expect(app.report).toHaveBeenLastCalledWith(
    "Not updated yet",
    expect.stringContaining("agent working"),
  );

  status = "disconnected";
  action.onClick();
  await userEvent.click(dialog.getByRole("button", { name: "Confirm" }));
  await vi.waitFor(() => expect(app.installUpdate).toHaveBeenCalledOnce(), { timeout: 10_000 });
});

it("looks again after an update check that would have held the install back", async () => {
  await using app = await openIdleApp();
  update.push("checking");
  const installing = app.install();
  await vi.waitFor(() => expect(update.listeners.size).toBeGreaterThan(0));
  change({ status: "running", activityRunStatus: "running" });
  await vi.waitFor(() =>
    expect(Option.getOrThrow(shell().snapshot).threads[0]!.status).toBe("running"),
  );
  update.push("downloaded");
  expect(await installing).toBe(false);
  expect(app.installUpdate).not.toHaveBeenCalled();
});

it("downloads a server's update first, then asks again before it restarts", async () => {
  await using _app = await openIdleApp();
  const target = {
    environmentId: ENVIRONMENT_ID,
    serverLabel: "Remote",
    targetVersion: "0.0.50-nightly.2",
  };
  expect(await prepareServerUpdate(target, true)).toContain("part of this app");

  using _browser = stubGlobal("desktopBridge", undefined as never);
  using _stages = alter((atom, value: { environment: { capabilities: object } }) =>
    atom === serverEnvironment.configValueAtom(ENVIRONMENT_ID)
      ? {
          ...value,
          environment: {
            ...value.environment,
            capabilities: { ...value.environment.capabilities, serverUpdateStaging: true },
          },
        }
      : value,
  );
  {
    using _old = answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
      Effect.die("unknown method"),
    );
    using _staged = answerRpc(WS_METHODS.serverUpdateServer, () =>
      Effect.succeed({ targetVersion: target.targetVersion, method: "boot-service" }),
    );
    expect(await prepareServerUpdate(target, true)).toContain("cannot see");
    const accepted = serverUpdateDenial(ENVIRONMENT_ID);
    await userEvent.click(page.getByRole("button", { name: "Confirm" }));
    expect(await accepted).toBeUndefined();
    expect(await prepareServerUpdate(target, true)).toBeUndefined();
  }
  const requested = vi.fn();
  using _download = answerRpc(WS_METHODS.serverUpdateServer, (input) => {
    requested(input);
    change({ status: "running", activityRunStatus: "running" });
    return Effect.promise(async () => {
      await vi.waitFor(() =>
        expect(Option.getOrThrow(shell().snapshot).threads[0]!.status).toBe("running"),
      );
      return { targetVersion: target.targetVersion, method: "boot-service" };
    });
  });
  expect(await prepareServerUpdate(target, true)).toContain("agent working");
  expect(requested).toHaveBeenCalledExactlyOnceWith({
    targetVersion: target.targetVersion,
    stageOnly: true,
  });
});

it("updates a server it can only partly read after a confirmed choice, but never past known work", async () => {
  await using _app = await openIdleApp();
  using _old = answerRpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, () =>
    Effect.die("unknown method"),
  );
  const dialog = page.getByRole("alertdialog");

  expect(await serverUpdateDenial(ENVIRONMENT_ID, true)).toContain("cannot see");
  await expect.element(dialog).not.toBeInTheDocument();

  const refused = serverUpdateDenial(ENVIRONMENT_ID);
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(await refused).toContain("cannot see");

  const accepted = serverUpdateDenial(ENVIRONMENT_ID);
  await userEvent.click(dialog.getByRole("button", { name: "Confirm" }));
  expect(await accepted).toBeUndefined();

  // Work in the part that can be read still refuses, without a question.
  pushTasks([{ title: "Nightly", enabled: true, nextRunAt: null, lastRunStatus: "running" }]);
  await vi.waitFor(async () =>
    expect(await serverUpdateDenial(ENVIRONMENT_ID, true)).toContain("scheduled task “Nightly”"),
  );
  expect(await serverUpdateDenial(ENVIRONMENT_ID)).toContain("scheduled task “Nightly”");
});
