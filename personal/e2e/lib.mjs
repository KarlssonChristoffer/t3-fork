// Runs inside the test container: starts the official desktop app on a virtual screen and drives it.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { add, seal } from "/frontend/t3-frontend.mjs";
const { chromium } = createRequire("/opt/tools/package.json")("playwright");

export const HOME = process.env.HOME, STATE = `${HOME}/.t3/userdata`, APP = `${HOME}/T3.AppImage`, FRONT = `${HOME}/front`;
export const OUT = "/tmp/out";
const SCREEN = "/tmp/screen/Xvfb_screen0", AGENT_LOG = "/tmp/agent.log", APP_LOG = "/tmp/app.log";
const ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME, DISPLAY: ":9", LANG: "C.UTF-8", USER: "node", AGENT_LOG,
  APPIMAGE_EXTRACT_AND_RUN: "1", // containers have no FUSE
  T3CODE_TELEMETRY_ENABLED: "false", DO_NOT_TRACK: "1",
};
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const short = (version) => version.split(".").at(-1);
export const image = (version) => `/cache/${version}.AppImage`;

export async function until(what, ms, check) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// --- results -------------------------------------------------------------------------------------------------
export const results = [];
export function expect(what, ok, detail = "") {
  results.push({ what, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : " FAIL "} ${what}${detail === "" ? "" : `  [${detail}]`}`);
}
export const note = (text) => console.log(`       ${text}`);

// --- screen --------------------------------------------------------------------------------------------------
export async function startScreen() {
  fs.mkdirSync("/tmp/screen", { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
  spawn("Xvfb", [":9", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-fbdir", "/tmp/screen"], { stdio: "ignore", detached: true }).unref();
  await until("the screen", 10_000, () => fs.existsSync(SCREEN) && fs.existsSync("/tmp/.X11-unix/X9"));
  spawn("openbox", [], { env: ENV, stdio: "ignore", detached: true }).unref();
  await sleep(500);
}
export const x = (...args) => execFileSync("xdotool", args, { env: ENV, encoding: "utf8" });
export const keys = async (...names) => {
  for (const name of names) {
    x("key", name);
    await sleep(250);
  }
};
/** Clicks in the window with this title, at a fraction of its width and height. */
export function clickIn(title, across, down) {
  const id = x("search", "--onlyvisible", "--name", `^${title}$`).trim().split("\n").at(-1);
  const [, width, height] = /Geometry: (\d+)x(\d+)/.exec(x("getwindowgeometry", id)).map(Number);
  x("mousemove", "--window", id, String(Math.round(width * across)), String(Math.round(height * down)), "click", "1");
}
export const shot = (name) => execFileSync("convert", [`xwd:${SCREEN}`, `${OUT}/${name}.png`]);

// A stamped build paints a magenta bar, so a look at the screen tells whose UI is on it.
const BAR = "position:fixed;right:0;bottom:0;z-index:2147483647;background:#f0f;color:#000;font:bold 16px sans-serif;padding:4px 12px";
function look() {
  const file = fs.readFileSync(SCREEN);
  const start = file.readUInt32BE(0) + file.readUInt32BE(76) * 12;
  const pixels = new Uint32Array(new Uint8Array(file.subarray(start)).buffer, 0, 1280 * 800);
  const colours = new Set();
  let bar = 0;
  for (let i = 0; i < pixels.length; i += 1) {
    const colour = pixels[i] & 0xffffff;
    if (colour === 0xff00ff) bar += 1;
    if (i % 7 === 0) colours.add(colour);
  }
  // Below 60 colours it is the empty screen, an empty window or the grey loading shell.
  return bar > 500 ? "ours" : colours.size > 60 ? "bundled" : colours.size > 1 ? "blank" : "none";
}
/** Notes what is on the screen some 20 times a second; keeps a picture of every change of owner, or with `every` of any change. */
export function watchScreen(name, { every = false } = {}) {
  const seen = [], t0 = Date.now();
  let last = "";
  const timer = setInterval(() => {
    const what = look();
    const hash = every ? createHash("sha1").update(fs.readFileSync(SCREEN)).digest("hex") : what;
    if (hash === last || (every && seen.length === 24)) return;
    last = hash;
    seen.push({ what, at: Date.now() - t0 });
    fs.copyFileSync(SCREEN, `/tmp/${name}-${seen.length}.xwd`);
  }, 50);
  return () => {
    clearInterval(timer);
    seen.forEach(({ what }, i) => {
      if (what !== "none") execFileSync("convert", [`xwd:/tmp/${name}-${i + 1}.xwd`, `${OUT}/${name}-${i + 1}-${what}.png`]);
    });
    return seen;
  };
}
export const timeline = (seen) => seen.filter(({ what }, i) => what !== seen[i - 1]?.what).map(({ what, at }) => `${what}@${(at / 1000).toFixed(1)}s`).join(" ");

// --- a throwaway person: home, project, two threads, a fake agent ----------------------------------------------
export function newHome({ version, custom, watching }) {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(STATE, { recursive: true });
  fs.mkdirSync("/tmp/t3-launch-check-workspace", { recursive: true });
  fs.copyFileSync(image(version), APP);
  fs.chmodSync(APP, 0o755);
  // Upstream's own launch-check database: one project with two threads, saved by an older version.
  fs.copyFileSync("/fixture/statev2.sqlite", `${STATE}/statev2.sqlite`);
  const db = new DatabaseSync(`${STATE}/statev2.sqlite`);
  db.exec(`UPDATE orchestration_v2_projection_threads SET provider_instance_id = 'fake', default_provider = 'acpRegistry',
      payload_json = replace(replace(payload_json, '"codex"', '"fake"'), '"gpt-5.4"', '"slow"');
    UPDATE projection_projects SET default_model_selection_json = '{"instanceId":"fake","model":"slow"}'`);
  if (watching) {
    // What the agent's watch_pull_request leaves behind, without a network to ask about the pull request.
    const at = "2026-10-27T10:00:00.000Z", repository = "example/example";
    const watch = { startedAt: at, headSha: null, failedChecks: [], passed: false, passedChecks: [], remarksThrough: at, remarkIds: [], conflicting: false, wakes: 0, checksPending: true };
    const link = { host: "github.com", repository, number: 1, url: `https://github.com/${repository}/pull/1`, source: "agent", linkedAt: at, snapshot: null, stack: null, watch };
    db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.pullRequests', json(?)) WHERE title = 'Second thread'").run(JSON.stringify([link]));
  }
  db.close();
  const config = { source: "local", commandPath: process.execPath, commandArgs: ["/e2e/agent.mjs"] };
  fs.writeFileSync(`${STATE}/settings.json`, JSON.stringify({ providerInstances: { fake: { driver: "acpRegistry", displayName: "Test agent", enabled: true, config } } }));
  if (custom) fs.writeFileSync(`${STATE}/desktop-settings.json`, JSON.stringify({ customFrontend: { directory: custom } }));
}
export const savedFrontend = () => JSON.parse(fs.readFileSync(`${STATE}/desktop-settings.json`, "utf8")).customFrontend?.directory ?? null;
/** The pull request watches the server keeps. */
export function watches() {
  const db = new DatabaseSync(`${STATE}/statev2.sqlite`, { readOnly: true });
  const rows = db.prepare("SELECT payload_json FROM orchestration_v2_projection_threads").all();
  db.close();
  return rows.flatMap((row) => JSON.parse(row.payload_json).pullRequests ?? []).filter((link) => link.watch !== undefined).length;
}
export const agentLog = () => (fs.existsSync(AGENT_LOG) ? fs.readFileSync(AGENT_LOG, "utf8") : "");

/** Puts the sealed build of VERSION into the folder, exactly as the builder made it. */
export const addBuild = (version) => add(`/built/${version}`, FRONT);
/** The same build with the magenta bar on it, sealed again. For the scenarios that watch the screen. */
export function addStamped(version) {
  const folder = `/tmp/stamped/${version}`;
  if (!fs.existsSync(`${folder}/t3-build.json`)) {
    fs.cpSync(`/built/${version}`, folder, { recursive: true });
    const page = fs.readFileSync(`${folder}/index.html`, "utf8");
    // On <html>, because the app replaces what is in <body> while it starts.
    const stamped = page.replace("</head>", `<style>html::after{content:"OUR BUILD ${short(version)}";${BAR}}</style></head>`);
    if (stamped === page) throw new Error("the build's page has no </head>");
    fs.writeFileSync(`${folder}/index.html`, stamped);
    seal(folder, version);
  }
  return add(folder, FRONT);
}

// --- the app -------------------------------------------------------------------------------------------------
const appProcesses = () =>
  fs.readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && /^(t3|t3code|T3\.AppImage)$/.test(fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim());
    } catch {
      return false;
    }
  });
/** Only between scenarios, when one failed halfway. Everything in this container is the test's own. */
export function killApp() {
  for (const pid of appProcesses()) process.kill(Number(pid), "SIGKILL");
}
export const appGone = () => until("the app to be gone", 30_000, () => appProcesses().length === 0);

/** Connects to the running app's window; also used after the app has restarted itself. */
export async function connect() {
  const browser = await until("the app", 90_000, () => chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null));
  const page = await until("the window", 30_000, () => browser.contexts()[0]?.pages().find((p) => p.url().startsWith("t3code:")));
  return { browser, page };
}
export async function start(env = {}) {
  const log = fs.openSync(APP_LOG, "a");
  const t0 = Date.now();
  spawn(APP, ["--remote-debugging-port=9222"], { env: { ...ENV, ...env }, stdio: ["ignore", log, log], detached: true }).unref();
  fs.closeSync(log);
  return { t0, ...(await connect()) };
}
export async function quit({ browser }) {
  const session = await browser.newBrowserCDPSession();
  await Promise.race([session.send("Browser.close").catch(() => {}), sleep(1000)]);
  await appGone();
}
/** Whose UI is running: by the mark in its page, by the line our UI shows, and the version the app reports. */
export const whoseUi = (page) =>
  page.evaluate(() => {
    const comments = [...document.childNodes].filter((node) => node.nodeType === Node.COMMENT_NODE).map((node) => node.nodeValue);
    return {
      build: comments.map((text) => /^ t3-build (\S+) $/.exec(text)?.[1]).find(Boolean) ?? null,
      marker: document.querySelector("[data-personal-build]")?.title ?? null,
      app: /T3Code\w*\/(\S+)/.exec(navigator.userAgent)?.[1],
    };
  });

const HISTORY = "The release opens and shows this thread.";
export const threadRow = (page) => page.locator("li[data-thread-item]", { hasText: "Release launch check" }).first();
export const composer = (page) => page.locator('[contenteditable="true"]').first();
export async function usable(page, ms = 60_000) {
  await threadRow(page).waitFor({ timeout: ms });
  await composer(page).waitFor({ timeout: 30_000 });
}
export async function openThread(page) {
  await threadRow(page).click();
  await page.getByText(HISTORY).first().waitFor({ timeout: 20_000 });
  await sleep(500); // it fades in
}
export async function send(page, text) {
  await composer(page).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
export async function expectTurn(page, prompt, ticks) {
  const there = (text) => page.getByText(text).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
  expect("the turn from before the update is still in the thread", (await there(prompt)) && (await there(`tick ${ticks}`)));
}
/** Our own UI's button. One click downloads, restarts and installs, with no question in between. */
export const offerOf = (page) => page.locator('[data-sidebar="footer"]').getByRole("button", { name: /ready to download|restart and install/ });
export const updateState = (page) => page.evaluate(() => window.desktopBridge.getUpdateState());
export const isOffered = (page) => until("the updater to find the update", 60_000, async () => (await updateState(page)).status === "available");
/** The same update without the button, which stays hidden while there is no build: as if that build vanished meanwhile. */
export async function updateWithoutButton(page) {
  await isOffered(page);
  await page.evaluate(() => window.desktopBridge.downloadUpdate());
  await until("the download", 300_000, async () => (await updateState(page)).status === "downloaded");
  await page.evaluate((version) => window.desktopBridge.installUpdate(version), (await updateState(page)).downloadedVersion).catch(() => {});
}
/** Keeps the running app's own server dead, however often the app starts it again. Not the server of the app after it. */
export function keepServerDead({ browser }) {
  const read = (pid, what) => {
    try {
      return what === "exe" ? fs.readlinkSync(`/proc/${pid}/exe`) : fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      return "";
    }
  };
  const servers = () => appProcesses().filter((pid) => read(pid, "cmdline").includes("--bootstrap-fd"));
  const exe = read(servers()[0], "exe");
  if (!exe) throw new Error("the app has no server to kill");
  let killed = 0;
  const kill = () => {
    if (!browser.isConnected()) return clearInterval(timer);
    for (const pid of servers()) {
      if (read(pid, "exe") !== exe) continue;
      try {
        process.kill(Number(pid), "SIGKILL");
        killed += 1;
      } catch {}
    }
  };
  const timer = setInterval(kill, 50);
  kill();
  return { killed: () => killed, stop: () => clearInterval(timer) };
}
/** Everything a working page must hold: right build, right version, own server's thread and its history. */
export async function expectApp(what, page, { build: wanted, app }) {
  const seen = await whoseUi(page);
  expect(`${what}: ${wanted ? `our build ${short(wanted)}` : "the bundled UI"} is running`, seen.build === wanted, `build ${seen.build && short(seen.build)}`);
  const marked = seen.marker === null ? null : seen.marker.replace(/^Unofficial build /, "").replace(/\. .*$/, "");
  expect(`${what}: the marker shows ${wanted ? short(wanted) : "nothing"}`, marked === wanted, seen.marker);
  expect(`${what}: the app is ${short(app)}`, seen.app === app, seen.app);
  const opened = await openThread(page).then(() => true, () => false);
  expect(`${what}: the thread opens with its history`, opened);
}

// --- a local copy of the update feed: the app's own updater, without the internet -------------------------------
let feed;
export function serveUpdate(version) {
  const bytes = fs.readFileSync(image(version));
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const name = "T3-Code-Nightly-x86_64.AppImage";
  const manifest = `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${name}\nsha512: ${sha512}\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`;
  const server = http.createServer((request, response) => {
    const path = new URL(request.url, "http://x").pathname;
    if (path === "/nightly-linux.yml") return response.end(manifest);
    if (path === `/${name}`) return response.end(bytes);
    response.writeHead(404).end();
  });
  feed = server;
  return new Promise((resolve) => server.listen(3000, "127.0.0.1", resolve));
}
export function closeFeed() {
  feed?.close();
  feed?.closeAllConnections();
  feed = undefined;
}
export const LOCAL_FEED = { T3CODE_DESKTOP_MOCK_UPDATES: "true", T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "3000" };
export const sameFile = (a, b) => execFileSync("sha256sum", [a, b], { encoding: "utf8" }).split("\n").slice(0, 2).map((l) => l.slice(0, 64)).reduce((p, q) => p === q);
