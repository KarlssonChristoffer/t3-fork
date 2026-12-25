// oxlint-disable effecttsgo/node-builtin-import -- reads the app's own source from disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

const SRC = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const RESTARTS =
  /(?:\.|\(|await )(?:installUpdate|installDesktopUpdate|updateOutdatedServer|reclaimDatabaseSpace|setServerExposureMode|setTailscaleServeEnabled|setWslBackendEnabled|setWslDistro|setWslOnly|setLocalEnvironmentEnabled)\b|serverEnvironment\.updateServer\b/g;
const GUARDS = /\b(?:mayInstall|requireNoWorkInApp|serverRestartDenial)\(/g;

// When a merge changes this: put the new call behind a guard from ./work, then add it here.
it("knows every place that restarts a server or the app, and its guard", () => {
  const found: Record<string, { restarts: number; guards: number }> = {};
  for (const path of NodeFS.globSync("**/*.{ts,tsx}", { cwd: SRC })) {
    const file = path.replaceAll("\\", "/");
    if (file.startsWith("personal/") || file.includes(".test.")) continue;
    const code = NodeFS.readFileSync(`${SRC}/${path}`, "utf8");
    const restarts = code.match(RESTARTS)?.length ?? 0;
    if (restarts > 0) found[file] = { restarts, guards: code.match(GUARDS)?.length ?? 0 };
  }

  expect(found).toEqual({
    "components/ServerUpdateAction.tsx": { restarts: 2, guards: 2 },
    // Called only by installLocalUpdate in SidebarUpdatePill.tsx.
    "components/desktopUpdate.logic.ts": { restarts: 1, guards: 0 },
    // Called only through applyWslSettingChange in ConnectionsSettings.tsx.
    "components/settings/ConnectionsSettings.logic.ts": { restarts: 3, guards: 0 },
    "components/settings/ConnectionsSettings.tsx": { restarts: 9, guards: 4 },
    "components/settings/DatabaseStorageNotice.tsx": { restarts: 1, guards: 1 },
    "components/settings/LocalEnvironmentSetting.tsx": { restarts: 1, guards: 1 },
    "components/sidebar/SidebarUpdatePill.tsx": { restarts: 1, guards: 3 },
  });
});
