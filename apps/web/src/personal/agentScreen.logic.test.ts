import { expect, it } from "vite-plus/test";

import { agentSessions, isShowable, ScreenRecords } from "./agentScreen.logic";

const text = (said: string) => new TextEncoder().encode(said);

it("reads records that arrive in any pieces, and refuses what is no record", () => {
  const record = (type: number, payload: Uint8Array) => {
    const bytes = new Uint8Array(17 + payload.byteLength);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 13 + payload.byteLength);
    view.setUint8(4, type);
    bytes.set(payload, 17);
    return bytes;
  };
  const bytes = new Uint8Array([...record(6, text("status")), ...record(5, text("a picture"))]);
  const records = new ScreenRecords();
  const read: Array<readonly [number, string]> = [];
  for (let at = 0; at < bytes.length; at += 7) {
    for (const { type, payload } of records.push(bytes.subarray(at, at + 7))) {
      read.push([type, new TextDecoder().decode(payload)]);
    }
  }
  expect(read).toEqual([
    [6, "status"],
    [5, "a picture"],
  ]);
  expect(() => new ScreenRecords().push(text("HTTP/1.1 400 Bad Request"))).toThrow();
});

it("takes this thread's own sessions, the one in use first", () => {
  const session = (id: string, appThreadId: string, nativeId: string) =>
    ({
      id,
      appThreadId,
      nativeThreadRef: { driver: "claude", nativeId, strength: "strong" },
    }) as never;
  expect(
    agentSessions({
      thread: { id: "thread", activeProviderThreadId: "now" } as never,
      providerThreads: [
        session("sub", "subagent-thread", "another-agent"),
        session("before", "thread", "earlier"),
        session("open", "thread", "ses_not-a-t3os-name"),
        session("now", "thread", "in-use"),
      ],
    }),
  ).toEqual(["in-use", "earlier"]);
});

it("refuses a picture that claims to be huge, or that is none", () => {
  const jpeg = (width: number, height: number, frame = 0xc0) =>
    Uint8Array.from(
      [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, frame, 0, 17, 8].concat(
        [height >> 8, height & 255],
        [width >> 8, width & 255],
      ),
    );
  expect(isShowable(jpeg(1600, 1000))).toBe(true);
  expect(isShowable(jpeg(65_000, 1000))).toBe(false);
  expect(isShowable(jpeg(1600, 65_000))).toBe(false);
  expect(isShowable(jpeg(1600, 1000, 0xc9))).toBe(false);
  expect(isShowable(text("not a picture"))).toBe(false);
});
