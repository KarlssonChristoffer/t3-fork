import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";

import { readPreviewTunnelUrl } from "../state/previewTunnel";
import { environmentSession } from "../state/session";

/** Where `personal/t3os/t3os-screen.py` listens on a computer with T3OS, reachable only through T3's own tunnel. */
const PORT = 47810;
/** The name pingdotgg/t3code#54979 gives its own panel. */
export const AGENT_SCREEN_LABEL = "Computer";
const ANSWER_MS = 10_000;
const ASK_AGAIN_MS = 5 * 60_000;
// It says something every 10 seconds, also when nothing moves.
const SILENT_MS = 35_000;
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

const HEADER_BYTES = 17;
const META_BYTES = 13;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const RECORD = { image: 5, status: 6 } as const;

interface ScreenRecord {
  readonly type: number;
  readonly payload: Uint8Array;
}

/**
 * Cuts records out of the stream. The framing is that of pingdotgg/t3code#54979 (`SurfaceMediaRecordParser`), so that
 * its own code can replace this one if it gets into T3 Code:
 * `u32be recordLength | u8 recordType | u32be generation | u64be timestampUs | payload`
 */
export class ScreenRecords {
  private buffer = new Uint8Array(64 * 1024);
  private length = 0;

  push(chunk: Uint8Array): ReadonlyArray<ScreenRecord> {
    const needed = this.length + chunk.byteLength;
    if (needed > this.buffer.byteLength) {
      const next = new Uint8Array(Math.max(needed, this.buffer.byteLength * 2));
      next.set(this.buffer.subarray(0, this.length));
      this.buffer = next;
    }
    this.buffer.set(chunk, this.length);
    this.length = needed;

    const view = new DataView(this.buffer.buffer);
    const records: ScreenRecord[] = [];
    let at = 0;
    while (at + HEADER_BYTES <= this.length) {
      const length = view.getUint32(at);
      if (length < META_BYTES || length > MAX_RECORD_BYTES) {
        throw new Error(`Not a screen record (${length} bytes).`);
      }
      if (at + 4 + length > this.length) break;
      records.push({
        type: view.getUint8(at + 4),
        payload: this.buffer.slice(at + HEADER_BYTES, at + 4 + length),
      });
      at += 4 + length;
    }
    this.buffer.copyWithin(0, at, this.length);
    this.length -= at;
    return records;
  }
}

const SESSION = /^[A-Za-z0-9-]{1,64}$/;

/**
 * The thread's own agent sessions, the one in use first: T3OS names each screen after the session that uses it.
 * A projection also holds sessions of other threads, such as subagents.
 */
export function agentSessions(projection: {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "activeProviderThreadId">;
  readonly providerThreads: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["providerThreads"][number],
      "id" | "appThreadId" | "nativeThreadRef"
    >
  >;
}): ReadonlyArray<string> {
  const { id, activeProviderThreadId: active } = projection.thread;
  return projection.providerThreads
    .filter(({ appThreadId }) => appThreadId === id)
    .toSorted((one, other) => Number(other.id === active) - Number(one.id === active))
    .flatMap(({ nativeThreadRef }) => nativeThreadRef?.nativeId ?? [])
    .filter((session) => SESSION.test(session))
    .slice(0, 16);
}

/** `waiting`: the agent has no screen now. `lost`: the computer or its screen doesn't answer. */
export type ScreenState =
  | { readonly kind: "connecting" | "live" | "waiting" }
  | { readonly kind: "lost"; readonly detail?: string };

function readState(payload: Uint8Array): ScreenState {
  const said = JSON.parse(new TextDecoder().decode(payload)) as { state: string; detail?: string };
  if (said.state === "live") return { kind: "live" };
  if (said.state === "idle") return { kind: "waiting" };
  return said.detail === undefined ? { kind: "lost" } : { kind: "lost", detail: said.detail };
}

type ReadTunnelUrl = () => Promise<string | null>;

async function openTunnel(readUrl: ReadTunnelUrl): Promise<WebSocket | null> {
  const base = await readUrl();
  if (base === null) return null;
  const url = new URL(base);
  url.searchParams.set("port", String(PORT));
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  return socket;
}

const ask = (question: object) => new TextEncoder().encode(`${JSON.stringify(question)}\n`);

/** Whether the computer runs the program that shows its agents' screens. */
export async function showsAgentScreens(readUrl: ReadTunnelUrl): Promise<boolean> {
  const socket = await openTunnel(readUrl);
  if (socket === null) return false;
  return new Promise((resolve) => {
    const records = new ScreenRecords();
    const answer = (here: boolean) => {
      clearTimeout(timer);
      resolve(here);
      socket.close();
    };
    const timer = setTimeout(() => answer(false), ANSWER_MS);
    socket.addEventListener("open", () => socket.send(ask({ v: 1, probe: true })));
    socket.addEventListener("close", () => answer(false));
    socket.addEventListener("message", ({ data }: MessageEvent<ArrayBuffer>) => {
      try {
        // Another program may have the port.
        if (records.push(new Uint8Array(data)).some(({ type }) => type === RECORD.status)) {
          answer(true);
        }
      } catch {
        answer(false);
      }
    });
  });
}

/** Shows the first of `sessions` that has a screen, until the returned function is called. Connects again by itself. */
export function watchAgentScreen(input: {
  readonly readUrl: ReadTunnelUrl;
  readonly sessions: ReadonlyArray<string>;
  readonly onPicture: (picture: ImageBitmap) => void;
  readonly onState: (state: ScreenState) => void;
}): () => void {
  let stopped = false;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = RECONNECT_FIRST_MS;
  let decoding = false;
  let next: Uint8Array | null = null;
  let live = false;
  let uncovered = false;
  let refusal: ScreenState | null = null;

  // `live` is said with the first picture, so that nothing older is ever uncovered.
  const show = (picture: ImageBitmap) => {
    if (stopped || !live) return picture.close();
    input.onPicture(picture);
    if (!uncovered) input.onState({ kind: "live" });
    uncovered = true;
  };
  const say = (state: ScreenState) => {
    live = state.kind === "live";
    refusal = state.kind === "lost" ? state : null;
    if (live) return;
    uncovered = false;
    next = null;
    input.onState(state);
  };

  const draw = () => {
    if (decoding || stopped || next === null) return;
    const bytes = next;
    next = null;
    decoding = true;
    void createImageBitmap(new Blob([bytes as BlobPart], { type: "image/jpeg" }))
      .then(show, () => undefined)
      .finally(() => {
        decoding = false;
        draw();
      });
  };

  const connect = async () => {
    const opened = await openTunnel(input.readUrl).catch(() => null);
    if (stopped) return opened?.close();
    const again = () => {
      if (stopped || (opened !== null && socket !== opened)) return;
      socket = null;
      clearTimeout(timer);
      say(refusal ?? { kind: "lost" });
      timer = setTimeout(() => void connect(), wait);
      wait = Math.min(wait * 2, RECONNECT_MAX_MS);
    };
    if (opened === null) return again();
    socket = opened;
    const records = new ScreenRecords();
    const drop = () => {
      // A dead line can take minutes to report its close, so this doesn't wait for it.
      opened.close();
      again();
    };
    const listen = () => {
      clearTimeout(timer);
      timer = setTimeout(drop, SILENT_MS);
    };
    listen();
    opened.addEventListener("open", () => opened.send(ask({ v: 1, sessions: input.sessions })));
    opened.addEventListener("close", again);
    opened.addEventListener("message", ({ data }: MessageEvent<ArrayBuffer>) => {
      if (stopped || socket !== opened) return;
      listen();
      try {
        for (const { type, payload } of records.push(new Uint8Array(data))) {
          if (type === RECORD.status) {
            say(readState(payload));
            if (refusal === null) wait = RECONNECT_FIRST_MS;
          } else if (type === RECORD.image) {
            next = payload;
            draw();
          }
        }
      } catch {
        drop();
      }
    });
  };
  void connect();

  return () => {
    stopped = true;
    clearTimeout(timer);
    socket?.close();
  };
}

const showsScreensAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<boolean>((get) => {
    // Asked again when the connection changes: the computer may have restarted.
    get(environmentSession.preparedConnectionValueAtom(environmentId));
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const here = await showsAgentScreens(() => readPreviewTunnelUrl(environmentId)).catch(
        () => false,
      );
      if (stopped) return;
      if (here) get.setSelf(true);
      else timer = setTimeout(() => void look(), ASK_AGAIN_MS);
    };
    get.addFinalizer(() => {
      stopped = true;
      clearTimeout(timer);
    });
    void look();
    return false;
  }).pipe(Atom.setIdleTTL(ASK_AGAIN_MS), Atom.withLabel(`agent-screens:${environmentId}`)),
);

export const useShowsAgentScreens = (environmentId: EnvironmentId): boolean =>
  useAtomValue(showsScreensAtom(environmentId));
