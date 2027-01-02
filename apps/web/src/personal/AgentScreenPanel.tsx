import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { useThreadOutline } from "../state/entities";
import { readPreviewTunnelUrl } from "../state/previewTunnel";
import { AGENT_SCREEN_LABEL, type ScreenState, watchAgentScreen } from "./agentScreen";

const SAYS: Record<ScreenState["kind"], string> = {
  connecting: "Connecting to the agent's screen…",
  live: "",
  waiting: "This agent has no screen open. It shows here as soon as the agent uses one.",
  lost: "No contact with the screen. Trying again…",
};

/** The thread's own agent sessions, the one in use first: T3OS names each screen after the session that uses it. */
function useAgentSessions(threadRef: ScopedThreadRef): string {
  const projection = useThreadOutline(threadRef)?.projection;
  if (!projection) return "";
  const active = projection.thread.activeProviderThreadId;
  return projection.providerThreads
    .toSorted((one, other) => Number(other.id === active) - Number(one.id === active))
    .flatMap(({ nativeThreadRef }) => nativeThreadRef?.nativeId ?? [])
    .slice(0, 16)
    .join(" ");
}

/** Shows the screen that T3OS gave this thread's agent. Watching is all it can do. */
export function AgentScreenPanel({
  threadRef,
  visible,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const sessions = useAgentSessions(threadRef);
  const inView = useSyncExternalStore(
    subscribeDocumentActivity,
    () => getDocumentActivity().visible,
    () => true,
  );
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [seen, setSeen] = useState<{ sessions: string; state: ScreenState } | null>(null);
  const watching = visible && inView && sessions !== "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The computer captures its screen only while this connection is open.
  useEffect(() => {
    if (!watching) return;
    return watchAgentScreen({
      readUrl: () => readPreviewTunnelUrl(threadRef.environmentId),
      sessions: sessions.split(" "),
      onState: (state) => setSeen({ sessions, state }),
      onPicture: (picture) => {
        const target = canvas.current;
        if (target) {
          if (target.width !== picture.width) target.width = picture.width;
          if (target.height !== picture.height) target.height = picture.height;
          target.getContext("2d", { alpha: false })?.drawImage(picture, 0, 0);
        }
        picture.close();
      },
    });
  }, [sessions, threadRef.environmentId, watching]);

  const shown: ScreenState =
    sessions === ""
      ? { kind: "waiting" }
      : seen?.sessions === sessions
        ? seen.state
        : { kind: "connecting" };
  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/25">
      <canvas
        ref={canvas}
        role="img"
        aria-label={AGENT_SCREEN_LABEL}
        className="block max-h-full max-w-full object-contain"
        hidden={shown.kind !== "live"}
      />
      {shown.kind === "live" ? null : (
        <div
          role="status"
          className="flex max-w-xs flex-col items-center gap-2 p-6 text-center text-xs text-muted-foreground"
        >
          <MonitorIcon className="size-6" />
          <p>{(shown.kind === "lost" && shown.detail) || SAYS[shown.kind]}</p>
        </div>
      )}
    </div>
  );
}
