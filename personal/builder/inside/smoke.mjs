// Usage (inside the container): node smoke.mjs EXPECTED_VERSION SCREENSHOT [SELECTOR]
// SELECTOR: something only the fork's changes put on the page, so a build without them fails.
// Runs the official server in /work/smoke/app, whose client/ folder is the build under test, with a throwaway
// home; pairs headless Chromium with it and uses the app a little. Exit 0 only if everything held.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire("/opt/tools/package.json")("playwright");

const [version, shot, mine] = process.argv.slice(2);
const app = "/work/smoke/app", home = fs.mkdtempSync("/tmp/smoke-home-"), port = 47700;
const problems = [], started = Date.now();
const step = (text) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${text}`);
fs.mkdirSync(`${home}/project`);
// Upstream's own launch-check database: one project with a thread, saved by an older version.
fs.mkdirSync(`${home}/t3/userdata`, { recursive: true });
fs.copyFileSync("/work/src/scripts/fixtures/desktop-launch/statev2.sqlite", `${home}/t3/userdata/statev2.sqlite`);
const server = spawn(`${app}/t3`, ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser", `${home}/project`], {
  cwd: app, stdio: ["ignore", "pipe", "pipe"],
  env: { PATH: process.env.PATH, HOME: home, TMPDIR: "/tmp", T3CODE_HOME: `${home}/t3`, T3CODE_TELEMETRY_ENABLED: "false" },
});
let output = "";
server.stdout.on("data", (d) => (output += d));
server.stderr.on("data", (d) => (output += d));
const until = async (what, ms, check) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (server.exitCode !== null) throw new Error(`server exited (${server.exitCode}) while waiting for ${what}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
let browser;
try {
  const url = await until("the pairing link", 30_000, () => /Pairing URL: (\S+)/.exec(output)?.[1]);
  step("official server is up");
  // The page must be the build under test, not something embedded in the server.
  const entry = (html) => /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
  const wanted = entry(fs.readFileSync(`${app}/client/index.html`, "utf8"));
  const served = entry(await (await fetch(`http://127.0.0.1:${port}/`)).text());
  if (!wanted || served !== wanted) throw new Error(`server serves ${served}, the build has ${wanted}`);

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console error: ${m.text()} (${m.location().url})`); });
  page.on("response", (r) => {
    const file = new URL(r.url()).pathname;
    if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${file}`);
    // The server answers a missing asset with the start page and status 200.
    else if (file.startsWith("/assets/") && /text\/html/.test(r.headers()["content-type"] ?? "")) problems.push(`missing file: ${file}`);
  });
  await page.goto(url);
  // Pairing reloads the page once, so ask the page again instead of holding on to an element.
  await page.locator("#root > :not(#boot-shell), #boot-error-reload").first().waitFor({ timeout: 30_000 });
  if (await page.locator("#boot-error-reload").count()) throw new Error("the app shows its boot error page");
  step("React mounted");
  const seen = (locator, what) => locator.first().waitFor({ timeout: 15_000 }).then(() => step(what),
    () => { throw new Error(`not on the page: ${what}`); });
  const thread = page.locator("li[data-thread-item]", { hasText: "Release launch check" });
  await seen(thread, "paired, saved thread in the sidebar");
  const bar = await page.getByRole("navigation", { name: "Threads" }).boundingBox();
  if (!bar || bar.width > 640 || bar.height < 400) throw new Error("the page has no layout: styles did not apply");
  if (mine) await page.locator(mine).first().waitFor({ state: "attached", timeout: 5_000 })
    .then(() => step(`fork change present: ${mine}`), () => { throw new Error(`fork change missing: ${mine}`); });
  await thread.click();
  await seen(page.getByText("The release opens and shows this thread."), "thread opens with its messages");
  const composer = page.locator('[contenteditable="true"]').first();
  await seen(composer, "message box");
  await composer.click();
  await page.keyboard.type("smoke test text");
  await seen(composer.filter({ hasText: "smoke test text" }), "message box takes text");
  await page.keyboard.press("Control+k");
  await seen(page.getByRole("dialog", { name: "Command palette" }).getByRole("option"), "command palette with commands");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: shot });
  await page.goto(`http://127.0.0.1:${port}/settings/about`);
  await seen(page.getByRole("button", { name: `Copy version ${version}`, exact: true }), `settings show version ${version}`);
} catch (error) {
  problems.unshift(String(error.message ?? error).split("\n")[0]);
  if (browser) await browser.contexts()[0]?.pages()[0]?.screenshot({ path: shot }).catch(() => {});
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
for (const p of problems) console.log(`FAIL ${p}`);
step(problems.length ? "SMOKE FAILED" : "SMOKE PASSED");
process.exit(problems.length ? 1 : 0);
