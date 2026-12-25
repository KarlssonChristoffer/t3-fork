// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PRIMARY_LOCAL_ENVIRONMENT_ID, type DesktopBridge } from "@t3tools/contracts/ipc";
import {
  type ConnectionCatalogEntry,
  connectionRouteId,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";

import { toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { environmentCatalog } from "../connection/catalog";
import { desktopLocalBackendId, isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { isBuildReady, servedFromOwnFolder } from "./buildReady";
import { readSshServer } from "./sshServers";
import { confirmUnseen, type LocalUpdate, updateAnyway } from "./updateAnyway";
import { readThreads, threadsWithWork, workBesideThreads, workMessage } from "./work";

// Longer than ssh's own limit for reaching a machine, so one that is off is known to be off.
const APPEAR_MS = 15_000;
const LOOK_AGAIN_MS = 250;
const CHECK_MS = 95_000;

export interface Server {
  readonly id: string;
  /** Null for a server this window has never reached. */
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
}
interface Found {
  readonly work: ReadonlyArray<string>;
  readonly unseen: ReadonlyArray<Server>;
}
type Report = (
  title: string,
  description: string,
  action?: (update: LocalUpdate) => { readonly children: string; readonly onClick: () => void },
) => void;

const names = (servers: ReadonlyArray<Server>) => servers.map(({ label }) => label).join(", ");
const unseenMessage = (servers: ReadonlyArray<Server>) =>
  `This window cannot see ${names(servers)}, so agents may be working there. Nothing was stopped.`;
const notReadyMessage = (version: string) =>
  `Your own UI for ${version} is not on this computer yet. It is offered again when it is.`;

const isLive = ({ environmentId }: Server) =>
  environmentId !== null && readThreads(environmentId).live;
const liveWork = (server: Server) =>
  isLive(server) ? threadsWithWork(readThreads(server.environmentId!).threads) : [];

/**
 * Looks for work on these servers, waiting a while for one that is out of view. The answer is a
 * function that reads the threads at that moment: call it with nothing awaited before the restart.
 */
async function look(
  servers: () => ReadonlyArray<Server>,
  appearMs = APPEAR_MS,
): Promise<() => Found> {
  const until = Date.now() + appearMs;
  while (
    Date.now() < until &&
    servers().some((server) => !isLive(server)) &&
    !servers().some((server) => liveWork(server).length > 0)
  ) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
  const working = servers().some((server) => liveWork(server).length > 0);
  const beside = new Map(
    await Promise.all(
      (working ? [] : servers())
        .filter(isLive)
        .map(
          async ({ id, environmentId }) => [id, await workBesideThreads(environmentId!)] as const,
        ),
    ),
  );
  return () => {
    const now = servers();
    const at = ({ label }: Server) => (now.length > 1 ? ` on ${label}` : "");
    return {
      work: now.flatMap((server) =>
        [...liveWork(server), ...(beside.get(server.id)?.work ?? [])].map(
          (line) => line + at(server),
        ),
      ),
      unseen: now.filter((server) => !isLive(server) || beside.get(server.id)?.complete !== true),
    };
  };
}

const catalog = () => appAtomRegistry.get(environmentCatalog.catalogValueAtom);

function localServers(): ReadonlyArray<Server> {
  const started = window.desktopBridge?.getLocalEnvironmentBootstraps() ?? [];
  if (started.length === 0 && isLocalEnvironmentDisabled()) return [];
  const known = Array.from(catalog().entries).flatMap(([environmentId, { target }]) =>
    target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target)
      ? [
          {
            id: environmentId,
            environmentId,
            label: target.label,
            backend: desktopLocalBackendId(target) ?? PRIMARY_LOCAL_ENVIRONMENT_ID,
          },
        ]
      : [],
  );
  const expected =
    started.length > 0 ? started : [{ id: PRIMARY_LOCAL_ENVIRONMENT_ID, label: "this computer" }];
  const missing = expected
    .filter(({ id }) => !known.some(({ backend }) => backend === id))
    .map(({ id, label }) => ({ id, environmentId: null, label: label || "this computer" }));
  return [...known, ...missing];
}

/** Null for a saved SSH route whose address is unknown. */
const sshTargets = (entry: ConnectionCatalogEntry, routeId?: string) =>
  connectionRoutes(entry).flatMap(({ target, profile }) => {
    if (routeId !== undefined && connectionRouteId(target) !== routeId) return [];
    if (Option.isSome(profile) && profile.value._tag === "SshConnectionProfile") {
      return [profile.value.target];
    }
    return target._tag === "SshConnectionTarget" ? [null] : [];
  });

/**
 * T3 servers on other machines that this app launched over SSH. It stops them when it closes, and
 * one it cannot reach then when it comes back newer, because it replaces an older server it finds.
 */
function sshServersOfApp(): ReadonlyArray<Server> {
  const { isReady, entries } = catalog();
  if (!isReady) return [{ id: "catalog", environmentId: null, label: "your saved machines" }];
  return Array.from(entries).flatMap(([environmentId, entry]) => {
    // Switching a machine off has already closed its tunnel and stopped its server.
    if (!entry.enabled) return [];
    return sshTargets(entry).some((target) => target === null || readSshServer(target) === "stops")
      ? [{ id: environmentId, environmentId, label: entry.target.label }]
      : [];
  });
}

const serversInApp = () => [...localServers(), ...sshServersOfApp()];

/** Throws the reason when restarting this app could stop an agent. */
export async function requireNoWorkInApp(): Promise<void> {
  const { work, unseen } = (await look(serversInApp))();
  if (work.length > 0) throw new Error(workMessage(work));
  if (unseen.length > 0) throw new Error(unseenMessage(unseen));
}

/** Servers the user agreed to update unseen, until the next attempt. */
const acceptedUnseen = new Set<EnvironmentId>();

/** Undefined means this one server may restart. */
export async function serverRestartDenial(
  environmentId: EnvironmentId,
): Promise<string | undefined> {
  const { work, unseen } = await lookAtServer(environmentId);
  if (work.length > 0) return workMessage(work);
  return unseen.length > 0 ? unseenMessage(unseen) : undefined;
}

/** The same for an update. The user may let it go on unseen, or it could never repair a server. */
export async function serverUpdateDenial(
  environmentId: EnvironmentId,
  quiet = false,
): Promise<string | undefined> {
  acceptedUnseen.delete(environmentId);
  const { work, unseen } = await lookAtServer(environmentId);
  if (work.length > 0) return workMessage(work);
  if (unseen.length === 0) return undefined;
  if (quiet || !(await confirmUnseen(unseen))) return unseenMessage(unseen);
  const now = await lookAtServer(environmentId, 0);
  if (now.work.length > 0) return workMessage(now.work);
  acceptedUnseen.add(environmentId);
  return undefined;
}

async function lookAtServer(environmentId: EnvironmentId, appearMs = APPEAR_MS): Promise<Found> {
  const entry = catalog().entries.get(environmentId);
  const server = { id: environmentId, environmentId, label: entry?.target.label ?? "that server" };
  // A server too old for this window never comes into view.
  return (await look(() => [server], entry?.unsupportedReason === undefined ? appearMs : 0))();
}

/**
 * Downloads a server's update first where the server can, and only then asks again, so that no
 * download lies between the answer and the restart. Undefined means it may restart now.
 */
export async function prepareServerUpdate(
  {
    environmentId,
    serverLabel,
    targetVersion,
    targetDatabaseMigration,
    trackOnly,
  }: {
    readonly environmentId: EnvironmentId;
    readonly serverLabel: string;
    readonly targetVersion: string;
    readonly targetDatabaseMigration?: number;
    readonly trackOnly?: boolean;
  },
  quiet: boolean,
): Promise<string | undefined> {
  if (trackOnly === true) return undefined;
  if (
    window.desktopBridge !== undefined &&
    localServers().some((server) => server.environmentId === environmentId)
  ) {
    return "This server is part of this app. Use the Update button in the sidebar.";
  }
  const stages =
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .serverUpdateStaging === true;
  if (!quiet) {
    toastManager.add({
      type: "info",
      title: `Downloading the update for ${serverLabel}`,
      description: stages
        ? "It restarts after that, if no agent is working there then."
        : "It restarts by itself after that. This server cannot look again first, so work that starts there meanwhile is stopped.",
    });
  }
  if (!stages) return undefined;
  const staged = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.stageServerUpdate,
    {
      environmentId,
      input: {
        targetVersion,
        stageOnly: true,
        ...(targetDatabaseMigration === undefined ? {} : { targetDatabaseMigration }),
      },
    },
    { reportFailure: false },
  );
  if (staged._tag === "Failure") {
    const error = isAtomCommandInterrupted(staged) ? null : squashAtomCommandFailure(staged);
    return error instanceof Error ? error.message : "The download was interrupted.";
  }
  const { work, unseen } = await lookAtServer(environmentId);
  if (work.length > 0) return workMessage(work);
  return unseen.length > 0 && !acceptedUnseen.has(environmentId)
    ? unseenMessage(unseen)
    : undefined;
}

/** False when our UI for the version the app would download is missing. */
export async function mayDownload(bridge: DesktopBridge, report: Report): Promise<boolean> {
  if (!servedFromOwnFolder()) return true;
  const { availableVersion } = await bridge.getUpdateState();
  if (availableVersion === null || (await isBuildReady(availableVersion))) return true;
  report("Not updated yet", notReadyMessage(availableVersion));
  return false;
}

/** The app holds an install back while it checks for updates, for up to 90 s. True if it did. */
async function waitForUpdateCheck(bridge: DesktopBridge | undefined): Promise<boolean> {
  if ((await bridge?.getUpdateState())?.status !== "checking") return false;
  const { promise, resolve } = Promise.withResolvers<void>();
  const stop = bridge!.onUpdateState(({ status }) => status !== "checking" && resolve());
  const timer = setTimeout(resolve, CHECK_MS);
  await promise;
  clearTimeout(timer);
  stop();
  return true;
}

/**
 * Install in the same breath as a true answer: anything awaited in between lets new work start.
 * `accepted` holds the servers the user agreed to stop unseen. Work that is seen always refuses.
 */
export async function mayInstall(
  version: string | null,
  report: Report,
  accepted: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  const title = "Not updated yet";
  if (version !== null && !(await isBuildReady(version))) {
    report(title, notReadyMessage(version));
    return false;
  }
  let read = await look(serversInApp);
  if (await waitForUpdateCheck(window.desktopBridge)) {
    read = await look(serversInApp);
    if (await waitForUpdateCheck(window.desktopBridge)) {
      report(title, "The app is checking for updates. Try again in a moment.");
      return false;
    }
  }
  const { work, unseen } = read();
  if (work.length > 0) {
    report(title, workMessage(work));
    return false;
  }
  const open = unseen.filter(({ id }) => !accepted.has(id));
  if (open.length === 0) return true;
  report(
    title,
    unseenMessage(open),
    version === null
      ? undefined
      : (update) => ({
          children: "Update anyway…",
          onClick: () => void updateAnyway(version, unseen, update),
        }),
  );
  return false;
}

/** Removing or switching off an SSH machine stops the T3 server this app launched there. */
export async function mayCloseSsh(environmentId: EnvironmentId, routeId?: string) {
  const entry = catalog().entries.get(environmentId);
  if (window.desktopBridge === undefined || entry === undefined) return true;
  const targets = sshTargets(entry, routeId);
  if (targets.every((target) => target !== null && readSshServer(target) === "external")) {
    return true;
  }
  const { label } = entry.target;
  const { work, unseen } = (await look(() => [{ id: environmentId, environmentId, label }], 0))();
  if (work.length > 0) {
    toastManager.add({
      type: "error",
      title: `${label} is still connected`,
      description: workMessage(work),
    });
    return false;
  }
  return (
    unseen.length === 0 ||
    (await requestConfirmDialog(
      `Disconnect ${label} without seeing it?\nThis stops its T3 server if it can be reached. Agents working there are stopped too.`,
      { variant: "destructive" },
    )) === true
  );
}
