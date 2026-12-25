import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { useEffect, useState } from "react";

import { APP_VERSION } from "../branding";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../components/desktopUpdate.logic";
import { isBuildReady, servedFromOwnFolder } from "./buildReady";

const ASK_AGAIN_MS = 60_000;

/** The update state, without its offer until our own UI for that version is on this computer. */
export function useOfferedUpdate(state: DesktopUpdateState | null): DesktopUpdateState | null {
  const version =
    state !== null && resolveDesktopUpdateButtonAction(state) !== "none"
      ? getDesktopUpdateDownloadedVersion(state)
      : null;
  const [checks] = useState(servedFromOwnFolder);
  const [readyVersion, setReadyVersion] = useState<string | null>(null);
  const waiting = checks && version !== null && version !== readyVersion;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- another program adds the build to the folder and nothing announces it, so ask on each update event and every minute
  useEffect(() => {
    if (!waiting) return;
    let stopped = false;
    const ask = () =>
      void isBuildReady(version).then((ready) => {
        if (ready && !stopped) setReadyVersion(version);
      });
    ask();
    const timer = setInterval(ask, ASK_AGAIN_MS);
    const unsubscribe = window.desktopBridge?.onUpdateState(ask);
    return () => {
      stopped = true;
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [waiting, version]);

  if (state === null || !waiting) return state;
  return {
    ...state,
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    message: null,
    errorContext: null,
  };
}

/** Servers and providers keep their own update buttons in Settings. */
export function thisAppOnly<
  T extends { readonly hasUpdates: boolean; readonly rows: ReadonlyArray<unknown> },
>(everything: T): T {
  return { ...everything, hasUpdates: false, rows: [] };
}

/** One click does both, with no dialog in between, so the popup has to say it. */
export function DownloadHint({ action }: { readonly action: string }) {
  if (action !== "download") return null;
  const hint = "Click to download it and restart. Never while agents are working.";
  return <p className="pt-1 text-xs text-muted-foreground">{hint}</p>;
}

export function PersonalBuildMark() {
  const label = "Unofficial build";
  return (
    <span
      data-personal-build=""
      // oxlint-disable-next-line t3code/no-native-title-tooltip -- the build's smoke test reads the version from it
      title={`${label} ${APP_VERSION}`}
      className="truncate px-2 text-xs text-muted-foreground"
    >
      {label}
    </span>
  );
}
