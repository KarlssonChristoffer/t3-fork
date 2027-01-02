import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useThreadOutline } from "../state/entities";
import { readPreviewTunnelUrl } from "../state/previewTunnel";
import {
  AGENT_SCREEN_LABEL,
  agentSessions,
  type ScreenState,
  watchAgentScreen,
} from "./agentScreen";

const SAYS: Record<ScreenState["kind"], string> = {
  connecting: "Connecting to the agent's screen…",
  live: "",
  waiting: "This agent has no screen open. It shows here as soon as the agent uses one.",
  lost: "No contact with the screen. Trying again…",
};

/** Shows the screen that T3OS gave this thread's agent. Watching is all it can do. */
export function AgentScreenPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const { environmentId, threadId } = props.threadRef;
  const projection = useThreadOutline(props.threadRef)?.projection;
  const sessions = projection ? agentSessions(projection).join(" ") : "";
  // The chat keeps its panels when the thread changes. A new key keeps one agent's picture out of another's.
  return (
    <AgentScreen
      key={`${environmentId} ${threadId} ${sessions}`}
      environmentId={environmentId}
      sessions={sessions}
      visible={props.visible}
    />
  );
}

function AgentScreen({
  environmentId,
  sessions,
  visible,
}: {
  readonly environmentId: EnvironmentId;
  readonly sessions: string;
  readonly visible: boolean;
}) {
  // A thread popped out of the main window has a window of its own.
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribeDocumentActivity(listener, view),
    () => getDocumentActivity(view).visible,
    () => true,
  );
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [shown, setShown] = useState<ScreenState>({
    kind: sessions === "" ? "waiting" : "connecting",
  });
  const watching = visible && inView && sessions !== "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The computer captures its screen only while this connection is open.
  useEffect(() => {
    if (!watching) return;
    return watchAgentScreen({
      readUrl: () => readPreviewTunnelUrl(environmentId),
      sessions: sessions.split(" "),
      onState: setShown,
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
  }, [environmentId, sessions, watching]);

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
