import { useAtomValue } from "@effect/atom-react";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { APP_VERSION } from "../branding";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../components/desktopUpdate.logic";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { isBuildReady, servedFromOwnFolder } from "./buildReady";

const ASK_AGAIN_MS = 60_000;
const READY = Atom.make(true);

/** Another program adds the build and nothing announces it, so ask on update events and each minute. */
const buildReadyAtom = Atom.family((version: string) =>
  Atom.make<boolean>((get) => {
    let stopped = false;
    const ask = () =>
      void isBuildReady(version).then((ready) => {
        if (!ready || stopped) return;
        stop();
        get.setSelf(true);
      });
    const timer = setInterval(ask, ASK_AGAIN_MS);
    const unsubscribe = window.desktopBridge?.onUpdateState(ask);
    const stop = () => {
      stopped = true;
      clearInterval(timer);
      unsubscribe?.();
    };
    get.addFinalizer(stop);
    ask();
    return false;
  }),
);

/** The offered version while our own UI for it is missing, else null. */
function useMissingBuild(state: DesktopUpdateState | null): string | null {
  const [ownFolder] = useState(servedFromOwnFolder);
  const version =
    ownFolder && state !== null && resolveDesktopUpdateButtonAction(state) !== "none"
      ? getDesktopUpdateDownloadedVersion(state)
      : null;
  const ready = useAtomValue(version === null ? READY : buildReadyAtom(version));
  return ready ? null : version;
}

/** The update state, without its offer until our own UI for that version is on this computer. */
export function useOfferedUpdate(state: DesktopUpdateState | null): DesktopUpdateState | null {
  const missing = useMissingBuild(state);
  if (state === null || missing === null) return state;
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
  const missing = useMissingBuild(useDesktopUpdateState());
  const waiting =
    missing === null ? "" : `. ${missing} is out, but your own build of it is not ready yet`;
  return (
    <span
      data-personal-build=""
      // oxlint-disable-next-line t3code/no-native-title-tooltip -- the build's smoke test reads the version from it
      title={`${label} ${APP_VERSION}${waiting}`}
      className="block truncate px-2 text-xs text-muted-foreground"
    >
      {label}
    </span>
  );
}
