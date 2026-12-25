import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import { sshTargetKey } from "@t3tools/client-runtime/connection";

// What closing this app does to the T3 server on an SSH machine. It stops one only through an open
// tunnel, and not an `external` one, which someone else launched. `none`: the last attempt failed,
// and that drops the tunnel; usually the machine is off. Anything unclear is `stops`.
type SshServer = "stops" | "external" | "none";

// Tunnels belong to the app, not to this page, so all windows and reloads share what is known.
const STORAGE = "personal:ssh-servers";
const asking = new Map<string, number>();

function readAll(): Record<string, SshServer> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE) ?? "{}") as Record<string, SshServer>;
  } catch {
    return {};
  }
}

function remember(targets: ReadonlyArray<DesktopSshEnvironmentTarget>, server: SshServer) {
  const all = readAll();
  for (const target of targets) all[sshTargetKey(target)] = server;
  try {
    localStorage.setItem(STORAGE, JSON.stringify(all));
  } catch {
    // Without a record the server counts as ours.
  }
}

/** Wraps the desktop call that opens a tunnel and keeps what its answer says about the server. */
export async function noteSshServer(
  target: DesktopSshEnvironmentTarget,
  pairing: boolean,
  ensure: () => Promise<DesktopSshEnvironmentBootstrap>,
): Promise<DesktopSshEnvironmentBootstrap> {
  const key = sshTargetKey(target);
  asking.set(key, (asking.get(key) ?? 0) + 1);
  try {
    const answer = await ensure();
    remember(
      [target, answer.target],
      answer.remoteServerKind === "external" ? "external" : "stops",
    );
    return answer;
  } catch (error) {
    // Pairing comes after the tunnel, so a failure then can leave it open.
    remember([target], pairing ? "stops" : "none");
    throw error;
  } finally {
    const left = asking.get(key)! - 1;
    if (left > 0) asking.set(key, left);
    else asking.delete(key);
  }
}

export function readSshServer(target: DesktopSshEnvironmentTarget): SshServer {
  const key = sshTargetKey(target);
  return asking.has(key) ? "stops" : (readAll()[key] ?? "stops");
}
