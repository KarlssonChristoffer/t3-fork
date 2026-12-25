// node --test personal/pc/
// T3_SMALL_DISK=<folder on a drive with 1 to 20 MB free> adds the test with a really full disk.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse as parsePath } from "node:path";
import { connect } from "node:net";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { add, alone, appRunning, appVersion, check, claim, hasPicker, heal, listOf, newestFirst, parseList, placePicker, placeOf, printable, prune as pruneFor, readyBuilds, realPath, replacedLists, requirePlausible, seal } from "./t3-frontend.mjs";

const root = fs.mkdtempSync(join(tmpdir(), "t3-frontend-"));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const script = fileURLToPath(new URL("t3-frontend.mjs", import.meta.url));
const windows = { skip: process.platform !== "win32" };
const V1 = "0.1.18-nightly.20261224.6746";
const V2 = "0.1.18-nightly.20261225.6800";
const own = { reserve: 0 };
const prune = (live, installed, more) => pruneFor(live, installed, { appRunning: () => [], ...more });
const open = { appRunning: () => ["10@1", "11@2"] };
let count = 0;
const folder = () => join(root, `${++count}`);
function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(join(dir, name, ".."), { recursive: true });
    fs.writeFileSync(join(dir, name), text);
  }
}
function build(version, files = {}) {
  const dir = folder();
  write(dir, {
    "index.html": `<html><head></head>${version}</html>`,
    "favicon.ico": version,
    "assets/shared-aaaa.js": "shared",
    [`assets/main-${version}.js`]: version,
    ...files,
  });
  seal(dir, version);
  return dir;
}
const list = (dir) => fs.readdirSync(dir, { recursive: true }).map((name) => name.replaceAll("\\", "/")).sort();
const page = (live, version) => fs.readFileSync(join(live, "builds", `${version}.html`), "utf8");
const icon = (live) => fs.readFileSync(join(live, "favicon.ico"), "utf8");
const editList = (dir, edit) => {
  const sealed = JSON.parse(fs.readFileSync(join(dir, "t3-build.json"), "utf8"));
  edit(sealed);
  fs.writeFileSync(join(dir, "t3-build.json"), JSON.stringify(sealed));
};

test("two versions live side by side, and nothing makes the app reload its window", () => {
  const live = folder();
  add(build(V1), live, own);
  const before = fs.statSync(join(live, "index.html")).mtimeMs;
  assert.equal(add(build(V2), live, own).copied, 3); // its chunk, page and icon, not the shared chunk
  check(live, V1);
  check(live, V2);
  assert.ok(page(live, V1).endsWith(`<!-- t3-build ${V1} -->\n`));
  assert.equal(fs.statSync(join(live, "index.html")).mtimeMs, before);
  assert.ok(!list(live).some((name) => name.endsWith(".tmp")));
});

test("files with the same name in every version come from the installed app's build", () => {
  const live = folder();
  add(build(V1), live, own);
  add(build(V2), live, own);
  assert.equal(icon(live), V1);
  prune(live, V2);
  assert.equal(icon(live), V2);
});

test("seal drops what the app never loads and refuses what it could not copy safely", () => {
  const dir = build(V1, { "assets/a.js.map": "{}", ".vite/manifest.json": "{}", ".well-known/x.json": "{}" });
  assert.deepEqual(list(dir), ["assets", `assets/main-${V1}.js`, "assets/shared-aaaa.js", "favicon.ico", "index.html", "t3-build.json"]);
  for (const name of ["builds/x.html", "assets/nul.js", "-rf", "a b.js"]) {
    const bad = build(V1);
    write(bad, { [name]: "x" });
    assert.throws(() => seal(bad, V1), /file name/);
  }
  for (const version of ["latest", "../0.1.18", "0.1.18-nightly.20261224.6746/..", "0.1.18-x"])
    assert.throws(() => seal(build(V1), version), /version/);
});

test("a build that seal refuses is left exactly as it was", () => {
  const useless = { "assets/a.js.map": "{}", ".vite/manifest.json": "{}", ".well-known/x.json": "{}" };
  const noPage = build(V1);
  fs.rmSync(join(noPage, "index.html"));
  const noHead = build(V1);
  write(noHead, { "index.html": "<html>" });
  const badName = build(V1);
  write(badName, { "a b.js": "x" });
  for (const [dir, version] of [[noPage, V1], [noHead, V1], [badName, V1], [build(V1), "latest"], [build(V1), "0.1.18-nightly.99991231.1"]]) {
    write(dir, useless);
    const before = list(dir);
    assert.throws(() => seal(dir, version));
    assert.deepEqual(list(dir), before);
  }
});

test("nothing behind a link inside our folder is deleted or written", () => {
  const files = { "assets/lib-1/a.js": "same", "icons/x.png": "same" };
  for (const place of ["assets/lib-1", `builds/${V1}`, "icons"]) {
    const live = folder();
    add(build(V1, files), live, own);
    for (const n of [1, 2]) add(build(`0.1.19-nightly.20261225.${n}`), live, own); // so that prune drops V1
    const outside = folder();
    fs.cpSync(join(live, place), outside, { recursive: true });
    fs.rmSync(join(live, place), { recursive: true });
    fs.symlinkSync(outside, join(live, place), "junction");
    const before = list(outside);
    const { unknown } = prune(live, V2);
    assert.deepEqual(list(outside), before, place);
    assert.ok(!readyBuilds(live).includes(V1));
    if (place !== "icons") assert.deepEqual(unknown.map((name) => name.replaceAll("\\", "/")), [place]);
    if (place.startsWith("assets")) assert.throws(() => add(build(V2, { "assets/lib-1/b.js": "new" }), live, own), /link leads out/);
    add(build(V2, { "icons/new.png": "new" }), live, own);
    prune(live, V2);
    assert.deepEqual(list(outside), before, place);
  }
});

test("a half-copied, damaged, unsealed or extended build changes nothing", () => {
  const live = folder();
  add(build(V1), live, own);
  const before = list(live);
  const missing = build(V2);
  fs.rmSync(join(missing, `assets/main-${V2}.js`));
  const damaged = build(V2);
  fs.writeFileSync(join(damaged, `assets/main-${V2}.js`), V2.replace("6800", "6801"));
  const unsealed = build(V2);
  fs.rmSync(join(unsealed, "t3-build.json"));
  const extra = build(V2);
  write(extra, { "assets/extra.js": "x" });
  const linked = build(V2);
  fs.symlinkSync(root, join(linked, "assets", "link"), "junction");
  for (const bad of [missing, damaged, unsealed, extra, linked]) assert.throws(() => add(bad, live, own));
  assert.deepEqual(list(live), before);
});

test("a file list is refused for bad names, sizes, hashes, counts and versions", () => {
  const hash = "0".repeat(64);
  const file = (name, more) => ({ name, size: 1, sha256: hash, ...more });
  const parse = (files, version = V1) =>
    parseList(JSON.stringify({ version, files: [file("index.html"), ...files] }), V1);
  assert.equal(parse([file("assets/pdfjs-6.4.299/a_b.C-1+x@2.wasm")]).files.length, 2);
  for (const name of ["../x.js", "assets/../../x.js", "/x.js", "C:/x.js", "C:x.js", "assets\\x.js", "a/./b", "a//b", "a/", "x.",
    "x.js:stream", "CON", "assets/nul.js", "assets/COM1.js", "", ".hidden", "a\nb", "a\0b", "x".repeat(151), "builds/x.html",
    "Builds/x.html", "assets", "t3-build.json", "INDEX.html", "ASSETS/x.js", "Assets/x.js", "index.html/x.js", `assets/${"x".repeat(101)}`, 5, null])
    assert.throws(() => parse([file(name)]), /file name/, String(name));
  for (const size of [-1, 1.5, "1", 1e9]) assert.throws(() => parse([file("a.js", { size })]), /bad size/);
  for (const bad of ["", "zz", null, hash.toUpperCase().replace("0", "A")])
    assert.throws(() => parse([file("a.js", { sha256: bad })]), /bad hash/);
  assert.throws(() => parse([file("favicon.ico"), file("favicon.ico/x.png")]), /also a folder/);
  assert.throws(() => parse([file("assets/A.js/x"), file("assets/a.js")]), /also a folder/);
  assert.throws(() => parse(Array.from({ length: 5001 }, (_, i) => file(`a${i}`))), /not valid/);
  assert.throws(() => parse(Array.from({ length: 5 }, (_, i) => file(`a${i}`, { size: 99_000_000 }))), /too big/);
  assert.throws(() => parse([], V2), /says it is/);
  assert.throws(() => parseList(" ".repeat(2_000_001)), /too long/);
  for (const text of ["{}", "null", "[]", "x"]) assert.throws(() => parseList(text));
});

test("versions are ordered by number, not by text", () => {
  const sorted = ["0.1.18", V2, "0.1.18-nightly.20261225.10000", V1, "0.1.9-nightly.20261231.9999"];
  assert.deepEqual(sorted.toReversed().toSorted(newestFirst), ["0.1.18", "0.1.18-nightly.20261225.10000", V2, V1, sorted[4]]);
});

test("the same asset name with other content is refused while another build uses it", () => {
  const live = folder();
  add(build(V1), live, own);
  assert.throws(() => add(build(V2, { "assets/shared-aaaa.js": "other" }), live, own), /other content/);
  check(live, V1);
});

test("a damaged installed build is withdrawn, and adding it again repairs it", () => {
  const live = folder();
  add(build(V1), live, own);
  add(build(V2), live, own);
  fs.writeFileSync(join(live, `assets/main-${V1}.js`), V1.replace("6746", "6747")); // same size
  assert.deepEqual(heal(live, false), []); // the quick look can't see it
  assert.match(heal(live, true)[0], /damaged/);
  assert.deepEqual(readyBuilds(live), [V2]);
  add(build(V1), live, own);
  check(live, V1);
});

test("a build that lost only its page gets it back, and a cut-off page does not stay", () => {
  const live = folder();
  add(build(V1), live, own);
  add(build(V2), live, own);
  fs.rmSync(join(live, "builds", `${V1}.html`));
  fs.writeFileSync(join(live, "builds", `${V2}.html`), "<html>");
  assert.deepEqual(heal(live, false), []);
  check(live, V1);
  check(live, V2);
  fs.writeFileSync(join(live, "builds", `${V2}.json`), "\0\0\0"); // what a power cut can leave behind
  assert.equal(heal(live, false).length, 1);
  assert.deepEqual(readyBuilds(live), [V1]);
});

test("killed at any moment, a selectable build is always complete, and a rerun finishes", async () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`assets/c${i}-x.js`, `${i}`.repeat(5000)]));
  const source = build(V2, many);
  let cutShort = 0;
  for (const files of [1, 5, 20, 40, 60]) {
    const live = folder();
    add(build(V1), live, own);
    const child = spawn(process.execPath, [script, "add", source, live], { stdio: "ignore" });
    const gone = new Promise((done) => child.once("exit", done));
    while (child.exitCode === null && fs.readdirSync(join(live, "assets")).length < files + 2)
      await new Promise((done) => setImmediate(done));
    child.kill("SIGKILL");
    await gone;
    check(live, V1);
    if (readyBuilds(live).includes(V2)) check(live, V2);
    else {
      cutShort += 1;
      const tidied = `${live}-tidied`;
      fs.cpSync(live, tidied, { recursive: true });
      assert.deepEqual(prune(tidied, V1).unknown, []); // everything that was copied is known and goes again
      assert.ok(!list(tidied).some((name) => name.includes("assets/c") || name.includes(V2)));
      check(tidied, V1);
    }
    add(source, live, own);
    check(live, V2);
    assert.deepEqual(prune(live, V1).unknown, []);
    assert.ok(!list(live).some((name) => name.endsWith(".tmp")));
  }
  assert.ok(cutShort > 0, "no run was cut short, so this proved nothing");
});

// Rebuilds of one version. `n` names the build; its page asks for its own chunk.
const chunk = (n) => `assets/main-r${n}.js`;
const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`assets/new${i}-x.js`, `${i}`.repeat(3000)]));
function rebuild(n, files) {
  const dir = folder();
  write(dir, { "index.html": `<html><head></head>r${n};</html>`, "favicon.ico": `${n}`, "assets/shared-aaaa.js": "shared", [chunk(n)]: `chunk ${n}`, ...files });
  seal(dir, V1);
  return dir;
}
const opens = (live) => /r(\d+);/.exec(page(live, V1))[1];

test("a rebuild of the same version replaces the page and keeps the old chunks for open windows", () => {
  const live = folder();
  add(rebuild(1), live, own);
  prune(live, V1);
  const picker = fs.statSync(join(live, "index.html"));
  const first = listOf(live, V1);
  add(rebuild(2), live, own);
  assert.equal(opens(live), "2");
  assert.notEqual(listOf(live, V1).hash, first.hash);
  check(live, V1);
  const has = (n) => fs.existsSync(join(live, chunk(n)));
  // The first prune notes who runs. As long as one of those lives, a window may show the old build. The clock plays
  // no part: a process started in what is now the future counts like any other.
  const later = String((Date.now() + 36e5) * 1e4);
  prune(live, V1, { appRunning: () => ["10@5", `11@${later}`] });
  prune(live, V1, { appRunning: () => [`11@${later}`, "12@9"] });
  prune(live, V1, { appRunning: () => { throw new Error("no answer"); } });
  assert.ok(has(1) && fs.existsSync(placeOf(live, first, "index.html")));
  assert.equal(icon(live), "2");
  prune(live, V1, { appRunning: () => ["11@77", "12@9"] }); // the number 11 is another process now
  assert.ok(!has(1) && has(2));
  assert.deepEqual(replacedLists(live, V1), []);
  assert.equal(fs.readdirSync(join(live, "builds", V1)).length, 1);
  check(live, V1);
  const after = fs.statSync(join(live, "index.html"));
  assert.deepEqual([after.mtimeMs, after.size], [picker.mtimeMs, picker.size]);
});

test("replaced builds of a version that no app runs are dropped at once", () => {
  const live = folder();
  add(rebuild(1), live, own);
  add(rebuild(2), live, own);
  prune(live, V2, open);
  assert.ok(!fs.existsSync(join(live, chunk(1))));
  check(live, V1);
});

test("an app left open through many rebuilds keeps five replaced builds; the sixth waits for a restart", () => {
  const live = folder();
  for (let n = 1; n <= 6; n += 1) { add(rebuild(n), live, own); prune(live, V1, open); prune(live, V1, open); }
  const before = list(live);
  assert.throws(() => add(rebuild(7), live, own), /restart the app/);
  assert.deepEqual(list(live), before);
  for (let n = 1; n <= 6; n += 1) assert.ok(fs.existsSync(join(live, chunk(n))));
  add(rebuild(3), live, own); // one that is still here is no extra
  assert.equal(opens(live), "3");
  prune(live, V1, { appRunning: () => ["20@3"] });
  add(rebuild(7), live, own);
  assert.equal(opens(live), "7");
  check(live, V1);
});

test("a rebuild may not change an asset that the replaced build uses", () => {
  const live = folder();
  add(rebuild(1), live, own);
  assert.throws(() => add(rebuild(2, { [chunk(1)]: "other" }), live, own), /other content/);
  assert.equal(opens(live), "1");
  check(live, V1);
});

test("killed at any moment during a replacement, the old or the new build is ready and complete", async () => {
  const sources = { 1: rebuild(1), 2: rebuild(2, many) };
  const seen = new Set();
  for (const files of [1, 12, 25, 27, 28, 29]) {
    const live = folder();
    add(sources[1], live, own);
    const picker = fs.statSync(join(live, "index.html")).mtimeMs;
    const steps = () => list(live).filter((name) => name.includes("new") || (name.startsWith("builds/") && !name.includes(".tmp"))).length;
    const from = steps();
    const child = spawn(process.execPath, [script, "add", sources[2], live], { stdio: "ignore" });
    const gone = new Promise((done) => child.once("exit", done));
    while (child.exitCode === null && steps() < from + files) await new Promise((done) => setImmediate(done));
    child.kill("SIGKILL");
    await gone;
    const now = opens(live);
    seen.add(now);
    assert.ok(page(live, V1).endsWith(`<!-- t3-build ${V1} -->\n`));
    const { files: wanted } = parseList(fs.readFileSync(join(sources[now], "t3-build.json"), "utf8"));
    for (const { name } of wanted.filter(({ name: file }) => file.startsWith("assets/")))
      assert.ok(fs.readFileSync(join(live, name)).equals(fs.readFileSync(join(sources[now], name))), name);
    heal(live, true);
    assert.deepEqual(readyBuilds(live), [V1]);
    assert.deepEqual(prune(live, V1, open).unknown, []);
    add(sources[2], live, own);
    assert.equal(opens(live), "2");
    check(live, V1);
    assert.equal(fs.statSync(join(live, "index.html")).mtimeMs, picker);
  }
  assert.ok(seen.has("1"), "no replacement was cut short, so this proved nothing");
});

test("cut short between the new list and the new page, the old page opens until heal puts the new one there", () => {
  const live = folder();
  add(rebuild(1), live, own);
  const old = page(live, V1);
  add(rebuild(2), live, own);
  fs.writeFileSync(join(live, "builds", `${V1}.html`), old);
  prune(live, V1); // must not note who runs while the old page can still be opened
  assert.ok(!list(live).some((name) => name.endsWith(".open-in")));
  assert.ok(fs.existsSync(join(live, chunk(1))));
  assert.deepEqual(heal(live, false), []);
  assert.equal(opens(live), "2");
  check(live, V1);
});

test("a reader that asks all the time always gets a whole page while builds are replaced", async () => {
  const live = folder();
  add(rebuild(1), live, own);
  const file = join(live, "builds", `${V1}.html`);
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs"); let reads = 0; const bad = []; let stop = false;
    process.stdin.on("data", () => { stop = true; }); console.log("go");
    (async () => { while (!stop) { reads += 1;
      const text = await fs.promises.readFile(process.argv[1], "utf8").catch((error) => error.code);
      if (!text.endsWith(process.argv[2] + " -->\\n")) bad.push(text.slice(0, 40)); await new Promise((next) => setTimeout(next, 1)); }
      console.log(JSON.stringify({ reads, bad })); process.exit(); })();`, file, V1]);
  let out = "";
  child.stdout.on("data", (text) => (out += text));
  await new Promise((done) => child.stdout.once("data", done));
  for (let n = 2; n <= 6; n += 1) {
    add(rebuild(n), live, own);
    await new Promise((done) => setTimeout(done, 20));
  }
  child.stdin.write("x");
  await new Promise((done) => child.once("close", done));
  const { reads, bad } = JSON.parse(out.split("\n")[1]);
  assert.ok(reads > 20, `${reads}`);
  assert.deepEqual(bad, []);
});

test("nothing is written when the disk would get too full", () => {
  const live = folder();
  assert.throws(() => add(build(V1), live, { reserve: Number.MAX_SAFE_INTEGER }), /disk too full/);
  assert.ok(!fs.existsSync(live));
});

test("a disk that fills up midway leaves the older build and no trace of the new one", { skip: !process.env.T3_SMALL_DISK }, () => {
  const live = join(process.env.T3_SMALL_DISK, "live");
  add(build(V1), live, own);
  const big = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`assets/big${i}.js`, String(i % 10).repeat(1e6)]));
  assert.throws(() => add(build(V2, big), live, { reserve: -1e12 }), { code: "ENOSPC" });
  assert.deepEqual(readyBuilds(live), [V1]);
  check(live, V1);
  assert.ok(prune(live, V1).removed > 0);
  assert.ok(!list(live).some((name) => name.includes("big")));
  check(live, V1);
});

test("a folder that isn't ours is never touched, whatever is in it", () => {
  const live = folder();
  write(live, { "assets/holiday.jpg": "mine", "builds/thesis.docx": "mine", [`builds/${V1}.html`]: "mine" });
  const before = list(live);
  assert.throws(() => add(build(V1), live, own), /other files in it/);
  assert.throws(() => prune(live, V1), /not a folder made by/);
  assert.throws(() => heal(live, true), /not a folder made by/);
  assert.throws(() => placePicker(live, () => []), /not a folder made by/);
  assert.deepEqual(list(live), before);
  for (const wide of [parsePath(root).root, homedir(), dirname(homedir())]) assert.throws(() => claim(wide), /whole drive or holds/);
  assert.throws(() => claim("relative"), /absolute/);
  const linked = claim(folder());
  fs.symlinkSync(join(live, "assets"), join(linked, "assets"), "junction");
  assert.throws(() => prune(linked, V1), /not a plain folder/);
  assert.deepEqual(list(live), before);
});

test("in our own folder, files that no list names are left alone and reported", () => {
  const live = folder();
  add(build(V1), live, own);
  const mine = ["assets/holiday.jpg", "builds/notes.txt", `builds/${V1}/letter.txt`, "builds/old/x.txt"];
  write(live, Object.fromEntries(mine.map((name) => [name, "mine"])));
  write(live, { "assets/a.js.0b8c1f0e-1111-4111-8111-111111111111.tmp": "cut off", "index.html.0b8c1f0e-1111-4111-8111-111111111111.tmp": "" });
  const { unknown } = prune(live, V2);
  assert.deepEqual(unknown.map((name) => name.replaceAll("\\", "/")).sort(), mine.toSorted());
  for (const name of mine) assert.ok(fs.existsSync(join(live, name)));
  assert.ok(!list(live).some((name) => name.endsWith(".tmp")));
});

test("names that differ only in case can't damage another build", () => {
  const live = folder();
  add(build(V1, { "assets/Lib-aaaa.js": "one" }), live, own);
  assert.throws(() => add(build(V2, { "assets/lib-aaaa.js": "two" }), live, own), /other content/);
  assert.throws(() => add(build(V2, { "assets/LIB-aaaa.js/x.js": "two" }), live, own), /other content/);
  check(live, V1);
  add(build(V2, { "assets/lib-aaaa.js": "one" }), live, own);
  prune(live, V2, { previous: V2 });
  for (const n of [1, 2, 3]) add(build(`0.1.18-nightly.20261223.${n}`), live, own);
  prune(live, V2, { offered: ["0.1.18-nightly.20261223.3", "0.1.18-nightly.20261223.2"] });
  assert.ok(!readyBuilds(live).includes(V1)); // removed, but not the file that V2 calls something else
  check(live, V2);
});

test("an invented version can't take the place of real ones", () => {
  for (const day of ["99991231", "20261399", "20260231", "00000000"]) {
    const version = `0.1.18-nightly.${day}.1`;
    assert.throws(() => seal(build(V1), version), /version date/);
    assert.throws(() => requirePlausible(version), /version date/);
  }
  const live = folder();
  const versions = ["999.0.0", "998.0.0", V2, V1];
  for (const version of versions) add(build(version), live, own);
  prune(live, V1, { offered: [V2] }); // the build machine has removed the invented ones
  assert.deepEqual(readyBuilds(live), ["999.0.0", V2, V1]);
});

test("a newer picker waits until the app is closed; a missing or cut-off one does not", () => {
  const live = claim(folder());
  const file = join(live, "index.html");
  assert.equal(placePicker(live, () => ["1@1"]), false);
  assert.ok(hasPicker(live));
  const older = fs.readFileSync(file, "utf8").replace("Waiting", "Still waiting");
  assert.ok(!older.includes("\r"));
  const text = () => fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, older);
  assert.equal(placePicker(live, () => ["1@1"]), true); // waiting
  placePicker(live, () => { throw new Error("no answer"); });
  add(build(V1), live, own);
  assert.equal(text(), older);
  placePicker(live, () => []);
  assert.notEqual(text(), older);
  fs.writeFileSync(file, older.slice(0, 500));
  assert.ok(!hasPicker(live));
  placePicker(live, () => ["1@1"]);
  assert.ok(hasPicker(live));
});

test("nothing printed can carry control characters", () => {
  assert.equal(printable("a\u001b[2Jb\r\nc\u202ed\u009b å"), "a?[2Jb??c?d? å");
  const bad = build(V1);
  editList(bad, (sealed) => sealed.files.push({ name: "\u001b]0;x", size: 1, sha256: "0" }));
  const { status, stderr } = spawnSync(process.execPath, [script, "add", bad, folder()], { encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /^bad file name: \?\]0;x\r?\n$/);
});

test("a command waits for no one: it is refused while another run works, and ends though someone is connected", async () => {
  const live = folder();
  const source = build(V1);
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `
    import { alone, main } from ${JSON.stringify(new URL("t3-frontend.mjs", import.meta.url).href)};
    await main(async () => { console.log(await alone(process.argv[1])); await new Promise((done) => process.stdin.once("data", done)); return []; });`, live]);
  const gone = new Promise((done) => holder.once("exit", done));
  await new Promise((done) => holder.stdout.once("data", done));
  assert.equal(await alone(live.toUpperCase()), false);
  const busy = spawnSync(process.execPath, [script, "add", source, live], { encoding: "utf8" });
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /another run/);
  const id = createHash("sha256").update(realPath(live).toLowerCase()).digest("hex").slice(0, 32);
  const socket = connect(process.platform === "win32" ? `\\\\.\\pipe\\t3-frontend-${id}` : `\0t3-frontend-${id}`);
  const closed = new Promise((done) => socket.once("close", done));
  socket.on("error", () => {});
  await closed; // thrown out at once
  holder.stdin.write("x");
  assert.equal(await gone, 0);
  assert.equal(spawnSync(process.execPath, [script, "add", source, live], { encoding: "utf8" }).status, 0);
});

test("a file another program holds open is waited for", windows, async () => {
  const live = folder();
  add(build(V1), live, own);
  const source = build(V2);
  // FileShare None for 1.5 seconds, on the page that add withdraws first.
  add(source, live, own);
  fs.rmSync(join(live, `assets/main-${V2}.js`));
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", "$f=[IO.File]::Open($env:HELD,'Open','Read','None');'held';Start-Sleep -Milliseconds 1500;$f.Close()"], { env: { ...process.env, HELD: join(live, "builds", `${V2}.html`) } });
  await new Promise((done) => holder.stdout.once("data", done));
  const result = spawnSync(process.execPath, [script, "add", source, live], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  check(live, V2);
});

test("prune keeps the installed build, the newest two and the ones asked for", () => {
  const live = folder();
  const versions = Array.from({ length: 6 }, (_, i) => `0.1.18-nightly.2026122${i}.${9998 + i}`);
  for (const version of versions) add(build(version), live, own);
  prune(live, versions[0], { previous: versions[1] });
  assert.deepEqual(readyBuilds(live), [versions[5], versions[4], versions[1], versions[0]]);
  for (const version of readyBuilds(live)) check(live, version);
  assert.ok(!fs.existsSync(join(live, "assets", `main-${versions[2]}.js`)));
  assert.ok(!fs.existsSync(join(live, "builds", versions[2])));
  assert.throws(() => prune(live, "unknown"), /not a version/);
});

test("prune keeps every file of a build whose page is in use and can't be removed", windows, async () => {
  const live = folder();
  const versions = [1, 2, 3, 4].map((i) => `0.1.18-nightly.2026122${i}.670${i}`);
  for (const version of versions) add(build(version), live, own);
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", "$f=[IO.File]::Open($env:HELD,'Open','Read','Read');'held';Start-Sleep 60"], { env: { ...process.env, HELD: join(live, "builds", `${versions[0]}.html`) } });
  await new Promise((done) => holder.stdout.once("data", done));
  prune(live, versions[3]);
  check(live, versions[0]);
  const gone = new Promise((done) => holder.once("exit", done));
  holder.kill();
  await gone;
  prune(live, versions[3]);
  assert.deepEqual(readyBuilds(live), [versions[3], versions[2]]);
});

test("the version comes from an exe's version text, and a missing or foreign exe is an error", windows, async () => {
  const exe = join(root, "Fake T3 (it's).exe");
  // Windows' own C# compiler writes the text field that the real installer writes too.
  fs.writeFileSync(join(root, "a.cs"), `[assembly: System.Reflection.AssemblyFileVersion("${V2}")] class A { static void Main() {} }`);
  execFileSync(join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), ["/nologo", "/nowarn:1607", `/out:${exe}`, join(root, "a.cs")]);
  assert.equal(appVersion(exe), V2);
  assert.throws(() => appVersion(join(root, "none.exe")));
  assert.throws(() => appVersion(join(process.env.SystemRoot, "System32", "where.exe")));
  assert.deepEqual(appRunning(exe), []);
  // Found through a link too, and under its own name wherever it is.
  const real = join(root, "real app");
  fs.mkdirSync(real);
  fs.copyFileSync(join(process.env.SystemRoot, "System32", "PING.EXE"), join(real, "T3 stand-in.exe"));
  fs.symlinkSync(real, join(root, "link"), "junction");
  const child = spawn(join(root, "link", "T3 stand-in.exe"), ["-n", "60", "127.0.0.1"], { stdio: "ignore" });
  const ended = new Promise((done) => child.once("exit", done));
  for (const path of [join(real, "T3 stand-in.exe"), join(root, "link", "T3 stand-in.exe"), join(root, "elsewhere", "T3 stand-in.exe")]) {
    const ids = appRunning(path);
    assert.equal(ids.length, 1, path);
    assert.match(ids[0], new RegExp(`^${child.pid}@[1-9]\\d+$`));
  }
  child.kill();
  await ended;
  const live = folder();
  add(build(V1), live, own);
  const run = () => spawnSync(process.execPath, [script, "check", live, exe]).status;
  assert.equal(run(), 1); // the app moved to V2 and there is no build for it: raise the alarm
  add(build(V2), live, own);
  assert.equal(run(), 0);
});

test("an edited list can't smuggle a file out of the folder", () => {
  const bad = build(V1);
  editList(bad, (sealed) => sealed.files.push({ name: "../../x.js", size: 1, sha256: "0".repeat(64) }));
  assert.throws(() => add(bad, folder(), own), /bad file name/);
});
