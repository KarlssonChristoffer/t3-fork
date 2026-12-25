import fs from "node:fs";
import * as t from "./lib.mjs";
const { OLD, NEW } = process.env;

const scenarios = {
  // 1. A saved folder: straight into our build, own server, a thread, the same after a restart.
  async start() {
    const times = { bundled: [], ours: [] };
    for (const custom of [false, true]) {
      t.newHome({ version: OLD, custom: custom ? t.FRONT : undefined });
      if (custom) t.addBuild(OLD);
      const name = custom ? "ours" : "bundled";
      for (const round of [1, 2, 3]) {
        const stop = t.watchScreen(`start-${name}-${round}`, { every: round === 1 });
        const app = await t.start();
        await t.usable(app.page);
        times[name].push(Date.now() - app.t0);
        await t.sleep(1500);
        const seen = stop();
        t.note(`${name} start ${round}: usable after ${(times[name].at(-1) / 1000).toFixed(1)}s, screen: ${t.timeline(seen)}`);
        const other = custom ? "bundled" : "ours";
        t.expect(`${name} start ${round}: never shows the ${other} UI`, !seen.some(({ what }) => what === other) && seen.at(-1).what === name);
        await t.expectApp(`${name} start ${round}`, app.page, { build: custom ? OLD : null, app: OLD });
        if (round === 3) t.shot(`start-${name}`);
        await t.quit(app);
      }
      if (custom) t.expect("the setting is still there", t.savedFrontend() === t.FRONT);
    }
  },

  // 2. Choosing the folder by hand: only keys and clicks on the screen, nothing through the debugging port.
  async choose() {
    t.newHome({ version: OLD });
    t.addBuild(OLD);
    const app = await t.start();
    await t.usable(app.page);
    await t.sleep(1000);
    await t.keys("Alt_L"); // a tap of Alt opens the menu, on Windows too
    await t.keys("Down", "Down", "Down", "Right", "Down", "Down", "Down");
    t.shot("choose-1-menu");
    await t.keys("Return");
    await t.sleep(1500);
    t.shot("choose-2-window");
    await t.keys("Tab", "Return"); // Browse...
    await t.sleep(1500);
    t.clickIn("Select Folder", 0.17, 0.107); // the only folder in the home
    await t.sleep(500);
    t.shot("choose-3-browse");
    t.clickIn("Select Folder", 0.956, 0.967); // Open
    await t.sleep(1500);
    t.shot("choose-4-picked");
    t.expect("choose: nothing is saved before Trust and Use", t.savedFrontend() === null);
    const reloaded = app.page.waitForEvent("load", { timeout: 15_000 }).catch(() => null);
    t.clickIn("Custom frontend", 484 / 560, 323 / 355); // Trust and Use
    t.expect("choose: the window reloads by itself", await reloaded);
    await t.usable(app.page);
    t.shot("choose-5-done");
    await t.expectApp("choose", app.page, { build: OLD, app: OLD });
    t.expect("choose: the folder is saved", t.savedFrontend() === t.FRONT, t.savedFrontend());
    await t.quit(app);
    const again = await t.start();
    await t.usable(again.page);
    await t.expectApp("choose, next start", again.page, { build: OLD, app: OLD });
    await t.quit(again);
  },

  // 3. A real update by the app's own updater, with our build for the new version already in the folder.
  async update() {
    const app = await updateFrom({ builds: [OLD, NEW], name: "update" });
    await t.expectApp("after the update", app.page, { build: NEW, app: NEW });
    t.shot("update-after");
    t.expect("after the update: the setting is still there", t.savedFrontend() === t.FRONT);
    t.expect("after the update: the app file is the new official one", t.sameFile(t.APP, t.image(NEW)));
    await t.expectTurn(app.page, "before the update", 2);
    await t.quit(app);
    const again = await t.start();
    await t.usable(again.page);
    await t.expectApp("next start after the update", again.page, { build: NEW, app: NEW });
    await t.quit(again);
  },

  // 4a. The app updates, but the build for the new version comes late or not at all.
  async missing() {
    const app = await updateFrom({ builds: [OLD], name: "missing" });
    const waiting = (page) => page.getByText("is not on this computer yet").waitFor({ timeout: 15_000 }).then(() => true, () => false);
    t.expect("no build for the new version: the window says so", await waiting(app.page));
    t.shot("missing-waiting");
    t.expect("no build for the new version: the setting is kept", t.savedFrontend() === t.FRONT, t.savedFrontend());
    t.addBuild(NEW);
    await t.usable(app.page, 20_000);
    await t.expectApp("the build arrives late", app.page, { build: NEW, app: NEW });
    await t.expectTurn(app.page, "before the update", 2);
    await t.quit(app);

    fs.rmSync(`${t.FRONT}/builds/${NEW}.html`);
    const again = await t.start();
    await waiting(again.page);
    await again.page.getByRole("button", { name: "Use the bundled frontend instead" }).click();
    await t.usable(again.page);
    await t.expectApp("not waiting for it", again.page, { build: null, app: NEW });
    t.shot("missing-bundled");
    t.note(`the saved folder is then: ${t.savedFrontend()}`);
    await t.quit(again);
  },

  // 4b. The build for this version is damaged in the folder.
  async corrupt() {
    const main = () => fs.readFileSync(`${t.FRONT}/builds/${OLD}.html`, "utf8").match(/src="\/?(assets\/[^"]+\.js)"/)[1];
    const damage = {
      "page cut short": () => fs.truncateSync(`${t.FRONT}/builds/${OLD}.html`, 500),
      "main script missing": () => fs.rmSync(`${t.FRONT}/${main()}`),
      "main script cut in half": () => fs.truncateSync(`${t.FRONT}/${main()}`, fs.statSync(`${t.FRONT}/${main()}`).size >> 1),
    };
    for (const [what, harm] of Object.entries(damage)) {
      t.newHome({ version: OLD, custom: t.FRONT });
      t.addBuild(OLD);
      harm();
      const app = await t.start();
      const works = await t.usable(app.page, 10_000).then(() => true, () => false);
      const name = what.replaceAll(" ", "-");
      t.shot(`corrupt-${name}`);
      t.note(`${what}: ${works ? ((await t.whoseUi(app.page)).build ? "our build works" : "the bundled UI works") : "no usable window"}; saved folder: ${t.savedFrontend()}`);
      t.note(`on the page: ${JSON.stringify((await app.page.evaluate(() => document.body.innerText)).slice(0, 300))}`);
      if (!works) {
        // The way back for a person: Alt, View, Restore Bundled Frontend.
        await t.keys("Alt_L", "Down", "Down", "Down", "Right", "Down", "Down", "Down", "Down");
        t.shot(`corrupt-${name}-menu`);
        await t.keys("Return");
        await t.usable(app.page);
      }
      await t.expectApp(what, app.page, { build: null, app: OLD });
      await t.quit(app);
    }
  },

  // 4c. The folder is not there when the app starts, and comes back later.
  async nofolder() {
    t.newHome({ version: OLD, custom: t.FRONT });
    t.addBuild(OLD);
    fs.renameSync(t.FRONT, `${t.FRONT}-away`);
    const app = await t.start();
    await t.usable(app.page);
    await t.expectApp("folder missing", app.page, { build: null, app: OLD });
    t.shot("nofolder");
    t.expect("folder missing: the setting is kept", t.savedFrontend() === t.FRONT);
    fs.renameSync(`${t.FRONT}-away`, t.FRONT);
    await t.quit(app);
    const again = await t.start();
    await t.usable(again.page);
    await t.expectApp("folder back", again.page, { build: OLD, app: OLD });
    await t.quit(again);
  },

  // 5. A build arrives while an agent works.
  async working() {
    fs.rmSync("/tmp/agent.log", { force: true });
    t.newHome({ version: OLD, custom: t.FRONT });
    t.addBuild(OLD);
    t.build(NEW);
    const app = await t.start();
    await t.usable(app.page);
    await t.openThread(app.page);
    let loads = 0;
    app.page.on("load", () => (loads += 1));
    await app.page.evaluate(() => (window.sameWindow = true));
    await t.send(app.page, "work ticks=15");
    await t.until("the turn", 30_000, () => t.agentLog().includes(" tick 3\n"));
    t.addBuild(NEW);
    t.expect("while working: the new build is in the folder", fs.existsSync(`${t.FRONT}/builds/${NEW}.html`));
    await t.sleep(3000);
    t.shot("working");
    await t.until("the end of the turn", 40_000, () => t.agentLog().includes(" done\n"));
    await app.page.getByText("tick 15").first().waitFor({ timeout: 10_000 });
    t.expect("while working: the window did not reload", loads === 0 && (await app.page.evaluate(() => window.sameWindow === true)));
    const agents = [...t.agentLog().matchAll(/ (\d+) tick (\d+)\n/g)];
    t.expect("while working: one agent, no line lost", agents.length === 15 && new Set(agents.map(([, pid]) => pid)).size === 1);
    // The same check must notice a reload: the app reloads when index.html itself changes.
    fs.appendFileSync(`${t.FRONT}/index.html`, "\n");
    await t.sleep(4000);
    t.expect("control: a changed index.html does reload the window", loads > 0);
    await t.usable(app.page);
    await t.quit(app);
  },

  // 6. The guarded Update button of our own UI: OLD runs the build in /alt. Not part of the default run without it.
  async button() {
    const feed = await t.serveUpdate(NEW);
    fs.rmSync("/tmp/agent.log", { force: true });
    t.newHome({ version: OLD, custom: t.FRONT });
    t.addBuild(OLD, "/alt");
    t.build(NEW);
    const app = await t.start(t.LOCAL_FEED);
    const { page } = app;
    const offer = page.locator('[data-sidebar="footer"]').getByRole("button", { name: /ready to download|restart and install/ });
    const update = () => page.evaluate(() => window.desktopBridge.getUpdateState());
    await t.usable(page);
    await t.expectApp("button", page, { build: OLD, app: OLD });
    t.expect("button: it is our own UI", await page.locator("[data-personal-build]").count());
    await t.until("the updater to find the update", 60_000, async () => (await update()).status === "available");
    await t.sleep(3000);
    t.shot("button-1-no-build");
    t.expect("button: hidden while the build is not in the folder", (await offer.count()) === 0);

    t.addBuild(NEW);
    const added = Date.now();
    await t.send(page, "work ticks=90");
    const shown = await offer.waitFor({ timeout: 75_000 }).then(() => true, () => false);
    t.expect("button: appears when the build is there", shown, `${((Date.now() - added) / 1000).toFixed(0)}s later`);
    if (!shown) return t.quit(app);
    await offer.click();
    const refusal = page.getByText(/A restart would stop this/).first();
    const refused = await refusal.waitFor({ timeout: 15_000 }).then(() => true, () => false);
    await t.sleep(300);
    t.shot("button-2-refused");
    t.expect("button: refuses while an agent works, and says why", refused, refused ? (await refusal.innerText()).slice(0, 90) : "");
    await t.sleep(5000);
    t.expect("button: nothing was downloaded meanwhile", (await update()).status === "available", (await update()).status);
    t.expect("button: the agent went on", !t.agentLog().includes(" done\n"));
    await t.until("the end of the turn", 100_000, () => t.agentLog().includes(" done\n"));
    await page.getByText("tick 90").first().waitFor({ timeout: 10_000 });
    t.expect("button: the turn finished whole", t.agentLog().match(/ tick \d+\n/g).length === 90);
    await t.sleep(2000);
    await offer.click();
    const gone = await t.until("the app to restart", 45_000, () => !app.browser.isConnected()).then(() => true, () => false);
    if (!gone) t.shot("button-3-idle-refused");
    t.expect("button: updates with one click when idle", gone);
    if (!gone) return t.quit(app);
    const next = await t.connect();
    await t.usable(next.page);
    await t.expectApp("button, after the update", next.page, { build: NEW, app: NEW });
    t.shot("button-4-after");
    await t.quit(next);
    feed.close();
  },
};

/** Starts OLD with a finished turn in its thread, lets it update itself to NEW, and returns the relaunched app. */
async function updateFrom({ builds, name }) {
  const local = !process.env.REAL_FEED;
  const feed = local ? await t.serveUpdate(NEW) : null;
  fs.rmSync("/tmp/agent.log", { force: true });
  t.newHome({ version: OLD, custom: t.FRONT });
  for (const version of builds) t.addBuild(version);
  const app = await t.start(local ? t.LOCAL_FEED : {});
  await t.usable(app.page);
  await t.expectApp("before the update", app.page, { build: OLD, app: OLD });
  await t.send(app.page, "before the update ticks=2");
  await app.page.getByText("tick 2").first().waitFor({ timeout: 40_000 });
  t.shot(`${name}-1-before`);
  await t.updateByHand(app.page, name);
  const left = Date.now();
  const stop = t.watchScreen(`${name}-restart`, { every: true });
  await t.until("the old app to go", 60_000, () => !app.browser.isConnected());
  const next = await t.connect();
  if (builds.includes(NEW)) await t.usable(next.page);
  await t.sleep(1000);
  const seen = stop();
  t.note(`back ${((Date.now() - 1000 - left) / 1000).toFixed(1)}s after the click, screen: ${t.timeline(seen)}`);
  feed?.close();
  return next;
}

await t.startScreen();
const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(scenarios).filter((name) => name !== "button" || fs.existsSync("/alt"))) {
  const began = Date.now();
  console.log(`== ${name}`);
  try {
    await scenarios[name]();
  } catch (error) {
    t.expect(`${name} ran to its end`, false, String(error.message ?? error).split("\n")[0]);
    t.shot(`${name}-failed`);
    t.killApp();
  }
  console.log(`== ${name} took ${((Date.now() - began) / 1000).toFixed(0)}s`);
}
const failed = t.results.filter(({ ok }) => !ok);
console.log(failed.length ? `E2E FAILED: ${failed.length} of ${t.results.length}` : `E2E PASSED: ${t.results.length} checks`);
process.exit(failed.length || !t.results.length ? 1 : 0);
