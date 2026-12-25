// oxlint-disable effecttsgo/node-builtin-import -- reads the app's own source from disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

const SRC = NodeURL.fileURLToPath(new URL("..", import.meta.url));
// Everything that restarts the app or a server, closes an SSH tunnel, or starts to download an update.
const CALLS =
  /(?:\.|\(|await )(installUpdate|downloadUpdate|installDesktopUpdate|updateOutdatedServer|stageServerUpdate|reclaimDatabaseSpace|setServerExposureMode|setTailscaleServeEnabled|setWslBackendEnabled|setWslDistro|setWslOnly|setLocalEnvironmentEnabled|disconnectSshEnvironment)\b|(serverEnvironment\.updateServer|environmentCatalog\.(?:remove|removeRoute|setEnabled))\b/g;
const GUARDS =
  /\b(mayInstall|mayDownload|mayCloseSsh|prepareServerUpdate|requireNoWorkInApp|serverRestartDenial|serverUpdateDenial)\(/g;

const names = (code: string, pattern: RegExp) =>
  [...new Set(Array.from(code.matchAll(pattern), (match) => match[1] ?? match[2]))].sort();
const count = (code: string, pattern: RegExp) => Array.from(code.matchAll(pattern)).length;

// When a merge changes this: put the new call behind a guard from ./restartGuard, then add it here.
it("knows every place that can stop a server, and its guard", () => {
  const found: Record<string, string> = {};
  for (const path of NodeFS.globSync("**/*.{ts,tsx}", { cwd: SRC })) {
    const file = path.replaceAll("\\", "/");
    if (file.startsWith("personal/") || file.includes(".test.")) continue;
    const code = NodeFS.readFileSync(`${SRC}/${path}`, "utf8");
    if (count(code, CALLS) === 0) continue;
    found[file] =
      `${count(code, CALLS)} calls: ${names(code, CALLS).join(", ")} | ${count(code, GUARDS)} guards: ${names(code, GUARDS).join(", ")}`;
  }

  expect(found).toEqual({
    "components/ServerUpdateAction.tsx":
      "2 calls: serverEnvironment.updateServer, updateOutdatedServer | 3 guards: prepareServerUpdate, serverUpdateDenial",
    "components/chat/useSystemComposerBanners.tsx":
      "1 calls: environmentCatalog.setEnabled | 1 guards: mayCloseSsh",
    // Called only by installLocalUpdate, behind mayInstall.
    "components/desktopUpdate.logic.ts": "1 calls: installUpdate | 0 guards: ",
    // Called only through applyWslSettingChange, behind requireNoWorkInApp.
    "components/settings/ConnectionsSettings.logic.ts":
      "3 calls: setWslBackendEnabled, setWslDistro, setWslOnly | 0 guards: ",
    // mayCloseSsh: the environmentCatalog calls. requireNoWorkInApp: the rest, all WSL ones through one function.
    "components/settings/ConnectionsSettings.tsx":
      "11 calls: environmentCatalog.remove, environmentCatalog.setEnabled, setServerExposureMode, setTailscaleServeEnabled, setWslBackendEnabled, setWslDistro, setWslOnly | 6 guards: mayCloseSsh, requireNoWorkInApp",
    "components/settings/DatabaseStorageNotice.tsx":
      "1 calls: reclaimDatabaseSpace | 1 guards: serverRestartDenial",
    "components/settings/EnvironmentRoutesList.tsx":
      "1 calls: environmentCatalog.removeRoute | 1 guards: mayCloseSsh",
    // Only switches a machine on.
    "components/settings/LinkMachineSelect.tsx":
      "1 calls: environmentCatalog.setEnabled | 0 guards: ",
    "components/settings/LocalEnvironmentSetting.tsx":
      "1 calls: setLocalEnvironmentEnabled | 1 guards: requireNoWorkInApp",
    "components/sidebar/SidebarUpdatePill.tsx":
      "2 calls: downloadUpdate, installDesktopUpdate | 4 guards: mayDownload, mayInstall",
    // Downloads without restarting.
    "components/sidebar/useUpdateEverything.ts": "1 calls: stageServerUpdate | 0 guards: ",
    // Runs when a machine is removed or switched off, each behind mayCloseSsh.
    "connection/platform.ts": "1 calls: disconnectSshEnvironment | 0 guards: ",
    // Shows no button from our own folder.
    "lib/bootError.ts": "1 calls: downloadUpdate | 0 guards: ",
  });
});
