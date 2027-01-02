import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

const HEADER_BYTES = 17;
const META_BYTES = 13;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
export const RECORD = { image: 5, status: 6 } as const;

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

export function readState(payload: Uint8Array): ScreenState {
  const said = JSON.parse(new TextDecoder().decode(payload)) as { state: string; detail?: string };
  if (said.state === "live") return { kind: "live" };
  if (said.state === "idle") return { kind: "waiting" };
  return said.detail === undefined ? { kind: "lost" } : { kind: "lost", detail: said.detail };
}

/**
 * Whether the JPEG's own header gives a size that the program sends: at most 1600 wide. A small file can claim a size
 * that takes gigabytes to draw, and another program may have the port.
 */
export function isShowable(jpeg: Uint8Array): boolean {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let at = 2;
  while (at + 9 <= jpeg.byteLength && view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1);
    // C4, C8 and CC are tables. Every other marker from C0 to CF gives the size, and ffmpeg writes only the first.
    if (marker > 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return false;
    if (marker === 0xc0) {
      return view.getUint16(at + 7) <= 1600 && view.getUint16(at + 5) <= 4096;
    }
    at += 2 + view.getUint16(at + 2);
  }
  return false;
}
