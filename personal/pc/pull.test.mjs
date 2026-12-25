// node --test personal/pc/
// Runs the real remote commands in a local bash, so no build machine is needed. Windows uses Git's bash.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { pull, sshTo, unpack } from "./pull.mjs";
import { check, listOf, parseList, readyBuilds, seal } from "./t3-frontend.mjs";

const root = fs.mkdtempSync(join(tmpdir(), "t3-pull-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git/bin/bash.exe") : "bash";
const version = (n) => `0.1.18-nightly.20261224.${6700 + n}`;
let count = 0;

function setup() {
  const base = join(root, `${++count}`);
  const app = join(base, "app.exe");
  const machine = {
    out: join(base, "home/out"),
    live: join(base, "live"),
    calls: 0,
    installed: version(1),
    install(n) {
      machine.installed = version(n);
      fs.writeFileSync(app, "x".repeat(n));
    },
    build(n, files = {}) {
      const dir = join(machine.out, version(n));
      const all = { "index.html": `<html><head></head>${n}</html>`, "favicon.ico": `${n}`, "assets/shared-a.js": "s".repeat(70_000), [`assets/main-${n}.js`]: `${n}`.repeat(1000), "assets/empty-a.js": "", ...files };
      for (const [name, text] of Object.entries(all)) {
        fs.mkdirSync(join(dir, name, ".."), { recursive: true });
        fs.writeFileSync(join(dir, name), text);
      }
      seal(dir, version(n));
    },
    connect: (command) => {
      machine.calls += 1;
      return [bash, ["-c", `cd "$0" && ${command}`, join(base, "home").replaceAll("\\", "/")]];
    },
    // A rebuild takes the place of the old folder in one step, like the builder does it.
    rebuild(n, files) {
      fs.renameSync(join(machine.out, version(n)), join(base, `old${(count += 1)}`));
      machine.build(n, files);
    },
    hash: (n) => createHash("sha256").update(fs.readFileSync(join(machine.out, version(n), "t3-build.json"))).digest("hex"),
    status: () => JSON.parse(fs.readFileSync(join(machine.out, "pc-status.json"), "utf8")),
    run: (more) =>
      pull({ connect: machine.connect, folder: "out", live: machine.live, exe: app, readVersion: () => machine.installed, readStart: () => null, reserve: 0, ...more }),
  };
  fs.mkdirSync(machine.out, { recursive: true });
  machine.install(1);
  return machine;
}

test("first run fetches the installed version's build and the newest, and then has nothing to do", async () => {
  const machine = setup();
  for (const n of [1, 2, 3]) machine.build(n);
  fs.mkdirSync(join(machine.out, version(9))); // not sealed yet
  const first = await machine.run();
  assert.deepEqual(first.fetched.map((build) => build.version), [version(1), version(3)]);
  assert.equal(first.fetched[1].files, 3); // the shared chunk was here already
  for (const n of [1, 3]) check(machine.live, version(n));
  const { time, ...status } = machine.status();
  assert.ok(Math.abs(Date.now() - Date.parse(time)) < 60_000);
  const lists = Object.fromEntries([3, 1].map((n) => [version(n), machine.hash(n)]));
  assert.deepEqual(status, { installed: version(1), installedReady: true, ready: [version(3), version(1)], lists, error: null });

  machine.calls = 0;
  const before = fs.statSync(join(machine.live, "index.html")).mtimeMs;
  assert.deepEqual((await machine.run({ now: () => Date.now() + 1000 })).fetched, []);
  assert.equal(machine.calls, 1);
  assert.equal(fs.statSync(join(machine.live, "index.html")).mtimeMs, before);
  assert.notEqual(machine.status().time, time); // still a sign of life
});

test("over many nightlies it keeps the installed build, the one before it and the newest two", async () => {
  const machine = setup();
  machine.build(1);
  for (const n of [2, 3, 4]) {
    machine.build(n);
    await machine.run();
  }
  assert.deepEqual(readyBuilds(machine.live), [4, 3, 1].map(version));
  machine.install(4);
  for (const n of [5, 6]) {
    machine.build(n);
    await machine.run();
  }
  assert.deepEqual(readyBuilds(machine.live), [6, 5, 4, 1].map(version)); // an app still open may run 1
});

test("a rebuild of the installed and of the newest version is fetched, an old one of another is not", async () => {
  const machine = setup();
  for (const n of [1, 2]) machine.build(n);
  await machine.run();
  machine.build(3);
  await machine.run(); // 1 installed, 2 and 3 newest
  const picker = fs.statSync(join(machine.live, "index.html")).mtimeMs;
  for (const n of [1, 2, 3]) machine.rebuild(n, { "assets/mine-b.js": `new ${n}`, "index.html": `<html><head></head>again ${n}</html>` });
  fs.rmSync(join(machine.out, version(2), "assets/mine-b.js"));
  const { fetched, error } = await machine.run({ readStart: () => 0 });
  assert.equal(error, "assets/mine-b.js has other content in " + version(1));
  // Real asset names carry their content's hash; give them that and it works.
  for (const n of [1, 3]) machine.rebuild(n, { [`assets/mine-b${n}.js`]: `new ${n}`, "index.html": `<html><head></head>again ${n}</html>` });
  const again = await machine.run({ readStart: () => 0 });
  assert.equal(again.error, null);
  assert.deepEqual([...fetched, ...again.fetched].map((build) => build.version).slice(-1), [version(3)]);
  for (const n of [1, 3]) {
    check(machine.live, version(n));
    assert.equal(listOf(machine.live, version(n)).hash, machine.hash(n));
    assert.equal(machine.status().lists[version(n)], machine.hash(n));
    assert.match(fs.readFileSync(join(machine.live, "builds", `${version(n)}.html`), "utf8"), new RegExp(`again ${n}`));
  }
  assert.notEqual(machine.status().lists[version(2)], machine.hash(2));
  assert.equal(fs.statSync(join(machine.live, "index.html")).mtimeMs, picker);
  machine.calls = 0;
  await machine.run();
  assert.equal(machine.calls, 1);
});

test("a build swapped while it is being copied is refused, and the next round gets the new one", async () => {
  const machine = setup();
  machine.build(1);
  await machine.run();
  machine.rebuild(1, { "assets/main-1.js": "1".repeat(1000), "assets/second-b.js": "second" });
  const swap = (command) => {
    if (command.includes("gzip")) machine.rebuild(1, { "assets/third-c.js": "third" });
    return machine.connect(command);
  };
  const { error } = await machine.run({ connect: swap });
  assert.match(error, /build machine|refused/);
  check(machine.live, version(1));
  assert.ok(!fs.existsSync(join(machine.live, "assets/second-b.js")));
  assert.equal((await machine.run()).error, null);
  check(machine.live, version(1));
  assert.equal(listOf(machine.live, version(1)).hash, machine.hash(1));
});

test("the remote folder may be absolute", async () => {
  const machine = setup();
  machine.build(1);
  const folder = machine.out.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  assert.equal((await machine.run({ folder })).error, null);
  check(machine.live, version(1));
});

test("an app newer than any build is reported, and nothing older is fetched", async () => {
  const machine = setup();
  machine.build(1);
  machine.install(5);
  const result = await machine.run();
  assert.deepEqual(result.fetched, []);
  assert.equal(machine.status().installedReady, false);
  assert.match(machine.status().error, /no build for the installed version/);
  machine.build(5);
  await machine.run();
  assert.equal(machine.status().error, null);
  assert.equal(machine.status().installedReady, true);
});

test("a build tampered with after sealing never becomes ready, and only the bad file is fetched again", async () => {
  const machine = setup();
  machine.build(1);
  const file = join(machine.out, version(1), "assets/main-1.js");
  const good = fs.readFileSync(file);
  fs.writeFileSync(file, good.toString().replaceAll("1", "2"));
  assert.match((await machine.run()).error, /damaged file assets\/main-1.js/);
  assert.match(machine.status().error, /damaged file/);
  assert.deepEqual(readyBuilds(machine.live), []);
  fs.writeFileSync(file, good);
  const { fetched, error } = await machine.run();
  assert.equal(error, null);
  assert.ok(fetched[0].files < 5, `${fetched[0].files}`);
  check(machine.live, version(1));
});

test("a damaged installed build is replaced", async () => {
  const machine = setup();
  machine.build(1);
  await machine.run();
  fs.writeFileSync(join(machine.live, "assets/main-1.js"), "2".repeat(1000)); // same size
  assert.deepEqual((await machine.run()).fetched, []);
  const tomorrow = () => Date.now() + 25 * 60 * 60_000;
  assert.equal((await machine.run({ now: tomorrow })).fetched[0].files, 1);
  check(machine.live, version(1));
});

test("no network, a missing remote folder and a cut-off transfer change nothing here", async () => {
  const machine = setup();
  machine.build(1);
  await machine.run();
  machine.build(2);
  const offline = await machine.run({ connect: () => [bash, ["-c", "echo 'ssh: no route' >&2; exit 255"]] });
  assert.match(offline.error, /exit 255: ssh: no route|EPIPE|build machine/);
  assert.match((await machine.run({ connect: () => [join(root, "no-such-ssh"), []] })).error, /build machine/);
  assert.match((await machine.run({ folder: "nowhere" })).error, /No such file/);
  const cut = (command) => machine.connect(command.includes("gzip") ? `{ ${command}; } | head -c 200` : command);
  assert.match((await machine.run({ connect: cut })).error, /build machine/);
  assert.deepEqual(readyBuilds(machine.live), [version(1)]);
  await machine.run();
  assert.deepEqual(readyBuilds(machine.live), [2, 1].map(version));
});

test("a full disk is reported and nothing is fetched", async () => {
  const machine = setup();
  machine.build(1);
  await machine.run({ reserve: Number.MAX_SAFE_INTEGER });
  assert.match(machine.status().error, /disk too full/);
  assert.deepEqual(readyBuilds(machine.live), []);
});

test("killed while receiving, a rerun uses what had arrived", async () => {
  const machine = setup();
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`assets/c${i}-x.js`, `${i}`.repeat(5000)]));
  machine.build(1, many);
  const incoming = join(`${machine.live}-work`, "incoming", version(1), "assets");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { pull } from ${JSON.stringify(new URL("pull.mjs", import.meta.url).href)};
    const [bash, home, live, exe] = process.argv.slice(1);
    await pull({ connect: (c) => [bash, ["-c", 'cd "$0" && ' + c, home]], folder: "out", live, exe, readVersion: () => "${version(1)}", readStart: () => null, reserve: 0 });
  `, bash, join(machine.out, "..").replaceAll("\\", "/"), machine.live, join(machine.out, "../../app.exe")]);
  const gone = new Promise((done) => child.once("exit", done));
  while (child.exitCode === null && !(fs.existsSync(incoming) && fs.readdirSync(incoming).length > 5))
    await new Promise((done) => setTimeout(done, 1));
  child.kill("SIGKILL");
  await gone;
  assert.deepEqual(readyBuilds(machine.live), []);
  const { fetched } = await machine.run();
  assert.ok(fetched[0].files < 45 && fetched[0].files > 0, `${fetched[0].files}`);
  check(machine.live, version(1));
  assert.deepEqual(fs.readdirSync(`${machine.live}-work`), ["state.json"]);
});

const wanted = [{ name: "assets/a.js", size: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }]; // "abc"
function member(name, { type = "0", size = 3, text = "abc", link = "", prefix = "" } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0, "latin1");
  header.write(size.toString(8).padStart(11, "0"), 124, "latin1");
  header.write(type, 156, "latin1");
  header.write(link, 157, "latin1");
  header.write(prefix, 345, "latin1");
  return Buffer.concat([header, Buffer.from(text.padEnd(Math.ceil(text.length / 512) * 512, "\0"))]);
}

test("the archive may hold exactly the files asked for", async () => {
  const outside = join(root, "outside.js");
  const bad = {
    extra: member("assets/b.js"),
    traversal: member("../outside.js"),
    "traversal through the prefix": member("outside.js", { prefix: ".." }),
    absolute: member(outside),
    symlink: member("assets/a.js", { type: "2", size: 0, text: "", link: "../../outside.js" }),
    hardlink: member("assets/a.js", { type: "1", size: 0, text: "", link: "../../outside.js" }),
    folder: member("assets/a.js", { type: "5", size: 0, text: "" }),
    "long name": member("././@LongLink", { type: "L" }),
    "other size": member("assets/a.js", { size: 600, text: "a".repeat(600) }),
    "other content": member("assets/a.js", { text: "abd" }),
    twice: Buffer.concat([member("assets/a.js"), member("assets/a.js")]),
  };
  for (const [what, archive] of Object.entries(bad))
    await assert.rejects(unpack(Readable.from([archive]), join(root, "u", what), wanted), /refused/, what);
  assert.ok(!fs.existsSync(outside));
  for (const cut of [0, 100, 513])
    await assert.rejects(unpack(Readable.from([member("assets/a.js").subarray(0, cut)]), join(root, "u", `cut${cut}`), wanted), /stopped/);
  const good = Buffer.concat([member("assets/a.js"), Buffer.alloc(1024)]);
  const bytes = Array.from(good, (_, i) => good.subarray(i, i + 1)); // any split of the stream must work
  await unpack(Readable.from(bytes), join(root, "u", "good"), wanted);
  assert.equal(fs.readFileSync(join(root, "u/good/assets/a.js"), "utf8"), "abc");
});

test("hosts and folders can't carry options or commands", async () => {
  for (const host of ["-oProxyCommand=x", "a b", "a;b", "", "$(x)"]) assert.throws(() => sshTo(host), /host name/);
  const machine = setup();
  for (const folder of ["../x", "a/../b", "a'b", "//x", "/", "/a/../b", "/a;b", "-x", "~/x", "a b", ""])
    await assert.rejects(machine.run({ folder }), /plain remote folder/);
  await assert.rejects(machine.run({ live: "relative" }), /absolute/);
  const args = sshTo("box")("true").join(" ");
  assert.match(args, /BatchMode=yes.*StrictHostKeyChecking=yes.*ConnectTimeout/);
});

test("a second copy leaves at once and quietly", { skip: process.platform !== "win32" && process.platform !== "linux" }, async () => {
  const script = fileURLToPath(new URL("pull.mjs", import.meta.url));
  const live = join(root, "single");
  const first = spawn(process.execPath, ["--input-type=module", "-e", `
    import { alone } from ${JSON.stringify(new URL("pull.mjs", import.meta.url).href)};
    console.log(await alone(process.argv[1])); setInterval(() => {}, 1000);`, live]);
  assert.equal(String(await new Promise((done) => first.stdout.once("data", done))).trim(), "true");
  const run = () => spawnSync(process.execPath, [script, "no-such-host.invalid", "out", live, join(root, "none.exe")], { encoding: "utf8" });
  const second = run();
  assert.deepEqual([second.status, second.stdout, second.stderr], [0, "", ""]);
  const gone = new Promise((done) => first.once("exit", done));
  first.kill("SIGKILL");
  await gone;
  assert.equal(run().status, 1); // a killed run leaves nothing locked
});

test("the list written by seal is one that pull accepts", () => {
  const machine = setup();
  machine.build(1);
  parseList(fs.readFileSync(join(machine.out, version(1), "t3-build.json"), "utf8"), version(1));
});
