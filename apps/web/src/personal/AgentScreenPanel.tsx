import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MonitorIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { isWindowInView, subscribeWindowInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useThreadStructureValue } from "../state/entities";
import { readPreviewTunnelUrl } from "../state/previewTunnel";
import { useShowsAgentScreens, watchAgentScreen } from "./agentScreen";
import { agentSessions, type ScreenState } from "./agentScreen.logic";

const SAYS: Record<ScreenState["kind"], string> = {
  connecting: "Connecting to the agent's screen…",
  live: "",
  waiting: "This agent has no screen open. It shows here as soon as the agent uses one.",
  lost: "No contact with the screen. Trying again…",
};
const NAME = "The agent's screen";
const NOT_OFFERED = "This computer doesn't show agents' screens here.";

const selectSessions = (structure: ThreadStructure | null): string =>
  structure === null ? "" : agentSessions(structure).join(" ");

interface AgentScreenProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  /** The thread's agent sessions, separated by spaces. */
  readonly sessions: string;
  /** Whether the computer has shown that it can show screens. */
  readonly offered: boolean;
  readonly readUrl: (environmentId: EnvironmentId) => Promise<string | null>;
}

/** Shows the screen that T3OS gave this thread's agent. Watching is all it can do. */
export function AgentScreenPanel(props: Pick<AgentScreenProps, "threadRef" | "visible">) {
  const sessions = useThreadStructureValue(props.threadRef, selectSessions);
  const offered = useShowsAgentScreens(props.threadRef.environmentId);
  return (
    <AgentScreen {...props} sessions={sessions} offered={offered} readUrl={readPreviewTunnelUrl} />
  );
}

/** The chat keeps its panels when the thread changes. A new key keeps one agent's picture out of another's. */
export function AgentScreen(props: AgentScreenProps) {
  const { environmentId, threadId } = props.threadRef;
  return <OneAgentScreen key={`${environmentId} ${threadId} ${props.sessions}`} {...props} />;
}

function OneAgentScreen({ threadRef, visible, sessions, offered, readUrl }: AgentScreenProps) {
  const { environmentId } = threadRef;
  // A thread popped out of the main window has a window of its own.
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribeWindowInView(listener, view),
    () => isWindowInView(view),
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
      readUrl: () => readUrl(environmentId),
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
  }, [environmentId, readUrl, sessions, watching]);

  const says =
    shown.kind === "lost"
      ? (shown.detail ?? (offered ? SAYS.lost : NOT_OFFERED))
      : SAYS[shown.kind];
  return (
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/25">
      <canvas
        ref={canvas}
        role="img"
        aria-label={NAME}
        className="block max-h-full max-w-full object-contain"
        hidden={shown.kind !== "live"}
      />
      <div role="status">
        {shown.kind === "live" ? null : (
          <div className="flex max-w-xs flex-col items-center gap-2 p-6 text-center text-xs text-muted-foreground">
            <MonitorIcon className="size-6" />
            <p>{says}</p>
          </div>
        )}
      </div>
    </div>
  );
}
