import type { DesktopBridge } from "@t3tools/contracts/ipc";

import { requestConfirmDialog } from "../confirmDialog";
import type { Server } from "./restartGuard";

/** The update button's own steps, handed over because importing them here would make a cycle. */
export interface LocalUpdate {
  readonly downloadLocalUpdate: (
    bridge: DesktopBridge,
    options: { readonly notifyDownloaded: boolean },
  ) => Promise<string | null>;
  readonly installLocalUpdate: (
    bridge: DesktopBridge,
    version: string,
    reportError: undefined,
    accepted: ReadonlySet<string>,
  ) => Promise<boolean>;
}

export const confirmUnseen = async (unseen: ReadonlyArray<Server>): Promise<boolean> =>
  (await requestConfirmDialog(
    `Update without seeing ${unseen.map(({ label }) => label).join(", ")}?\nAgents that are working there are stopped, and what they have not finished can be lost.`,
    { variant: "destructive" },
  )) === true;

/** The way out when a server that is down would otherwise hold back the update that repairs it. */
export async function updateAnyway(
  version: string,
  unseen: ReadonlyArray<Server>,
  { downloadLocalUpdate, installLocalUpdate }: LocalUpdate,
): Promise<void> {
  const bridge = window.desktopBridge;
  if (bridge === undefined || !(await confirmUnseen(unseen))) return;
  const downloaded =
    (await bridge.getUpdateState()).downloadedVersion === version
      ? version
      : await downloadLocalUpdate(bridge, { notifyDownloaded: false });
  if (downloaded === null) return;
  await installLocalUpdate(bridge, downloaded, undefined, new Set(unseen.map(({ id }) => id)));
}
