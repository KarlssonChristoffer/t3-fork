import { expect, it, vi } from "vite-plus/test";

import {
  agentSessions,
  ScreenRecords,
  type ScreenState,
  showsAgentScreens,
  watchAgentScreen,
} from "./agentScreen";

const TUNNEL = "ws://computer.test/api/preview/tunnel?wsTicket=ticket";
const readUrl = async () => TUNNEL;

/** The far end of T3's tunnel, where the program on the other computer answers. */
class FakeTunnel extends EventTarget {
  static opened: FakeTunnel[] = [];
  binaryType = "blob";
  readonly asked: unknown[] = [];
  readonly url: URL;
  closed = false;
  constructor(url: string | URL) {
    super();
    this.url = new URL(url);
    FakeTunnel.opened.push(this);
    setTimeout(() => this.dispatchEvent(new Event("open")));
  }
  send(data: Uint8Array) {
    this.asked.push(JSON.parse(new TextDecoder().decode(data)));
  }
  close() {
    this.closed = true;
  }
  /** Ends without the page asking for it. */
  drop() {
    this.dispatchEvent(new Event("close"));
  }
  say(bytes: Uint8Array) {
    this.dispatchEvent(new MessageEvent("message", { data: bytes.slice().buffer }));
  }
}

function record(type: number, payload: Uint8Array) {
  const bytes = new Uint8Array(17 + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 13 + payload.byteLength);
  view.setUint8(4, type);
  bytes.set(payload, 17);
  return bytes;
}
const status = (said: object) => record(6, new TextEncoder().encode(JSON.stringify(said)));

async function picture(width: number, height: number) {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  canvas.getContext("2d")?.fillRect(0, 0, width, height);
  const jpeg = await (await fetch(canvas.toDataURL("image/jpeg"))).arrayBuffer();
  return record(5, new Uint8Array(jpeg));
}

function watch() {
  const states: ScreenState[] = [];
  const sizes: string[] = [];
  const stop = watchAgentScreen({
    readUrl,
    sessions: ["session-one"],
    onState: (state) => states.push(state),
    onPicture: (shown) => {
      sizes.push(`${shown.width}x${shown.height}`);
      shown.close();
    },
  });
  return { states, sizes, [Symbol.dispose]: stop };
}
const tunnel = async (index = 0) => {
  await expect.poll(() => FakeTunnel.opened[index]?.asked.length, { timeout: 5_000 }).toBe(1);
  return FakeTunnel.opened[index]!;
};

const useFakeTunnel = () => {
  FakeTunnel.opened = [];
  vi.stubGlobal("WebSocket", FakeTunnel);
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
};

it("reads records that arrive in any pieces, and refuses what is no record", async () => {
  const bytes = new Uint8Array([...status({ state: "live" }), ...(await picture(40, 30))]);
  const records = new ScreenRecords();
  const types: number[] = [];
  for (let at = 0; at < bytes.length; at += 7) {
    types.push(...records.push(bytes.subarray(at, at + 7)).map(({ type }) => type));
  }
  expect(types).toEqual([6, 5]);
  expect(() =>
    new ScreenRecords().push(new TextEncoder().encode("HTTP/1.1 400 Bad")),
  ).not.toThrow();
  expect(() =>
    new ScreenRecords().push(new TextEncoder().encode("HTTP/1.1 400 Bad Request")),
  ).toThrow();
});

it("asks through the tunnel for this thread's session only, and shows its screen", async () => {
  using _tunnel = useFakeTunnel();
  using watched = watch();
  const far = await tunnel();
  expect(far.url.searchParams.get("port")).toBe("47810");
  expect(far.url.searchParams.get("wsTicket")).toBe("ticket");
  expect(far.asked).toEqual([{ v: 1, sessions: ["session-one"] }]);
  far.say(status({ state: "idle" }));
  far.say(status({ state: "live" }));
  // Nothing to show yet, so an older picture stays covered.
  expect(watched.states).toEqual([{ kind: "waiting" }]);
  far.say(await picture(64, 48));
  await expect.poll(() => watched.sizes).toEqual(["64x48"]);
  expect(watched.states).toEqual([{ kind: "waiting" }, { kind: "live" }]);
});

it("connects again after a break, and not after the panel closed", async () => {
  using _tunnel = useFakeTunnel();
  const watched = watch();
  (await tunnel()).drop();
  expect(watched.states).toEqual([{ kind: "lost" }]);
  const second = await tunnel(1);
  watched[Symbol.dispose]();
  expect(second.closed).toBe(true);
  second.drop();
  second.say(status({ state: "live" }));
  expect(watched.states).toHaveLength(1);
});

it("keeps the reason for a refusal, and asks less and less often", async () => {
  using _tunnel = useFakeTunnel();
  using timers = vi.spyOn(globalThis, "setTimeout");
  using watched = watch();
  for (let index = 0; index < 2; index++) {
    const far = await tunnel(index);
    far.say(status({ state: "unavailable", detail: "Too many" }));
    far.drop();
  }
  const refused = { kind: "lost", detail: "Too many" };
  expect(watched.states).toEqual([refused, refused, refused, refused]);
  const waits = timers.mock.calls.map(([, wait]) => wait);
  expect(waits.filter((wait) => wait === 1_000 || wait === 2_000)).toEqual([1_000, 2_000]);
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

it("offers the panel only where the program answers", async () => {
  using _tunnel = useFakeTunnel();
  const here = showsAgentScreens(readUrl);
  (await tunnel()).say(status({ state: "idle" }));
  expect(await here).toBe(true);
  const nothing = showsAgentScreens(readUrl);
  (await tunnel(1)).drop();
  expect(await nothing).toBe(false);
  expect(await showsAgentScreens(async () => null)).toBe(false);
});
