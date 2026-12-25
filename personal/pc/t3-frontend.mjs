// Keeps one folder with a web build for each app version. The page in it (frontend-picker.html) opens the
// build made for the running app, so nothing has to be swapped at the moment the app updates.
//   node t3-frontend.mjs seal  <build> <version>    build machine: drop what the app never loads, list the rest
//   node t3-frontend.mjs add   <build> <frontend>   check a sealed build, copy it in, make it selectable last
//   node t3-frontend.mjs check <frontend> <app exe> exit 0 = the installed app has its build, 1 = it doesn't
//   node t3-frontend.mjs prune <frontend> <app exe> keep the installed app's build and the two newest
//
// <frontend>/index.html                  the picker
// <frontend>/assets/...                  shared by all builds; each name carries a hash of the content
// <frontend>/builds/<version>.html       the build's page. It exists only while the build is complete
// <frontend>/builds/<version>.json       the build's file list, with sizes and hashes
// <frontend>/builds/<version>/...        the build's other files, whose names are the same in every version
// <frontend>/favicon.ico and the like    copies of those, from the installed app's build
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SEAL = "t3-build.json";
export const MAX_LIST_BYTES = 2_000_000;
const MAX_FILES = 5_000;
const MAX_FILE_BYTES = 100_000_000;
const MAX_BUILD_BYTES = 400_000_000;
const RESERVE_BYTES = 3_000_000_000;
const KEEP_NEWEST = 2;
const VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-(?:nightly|preview)\.(\d{8})\.(\d{1,8}))?$/;
const NAME = /^\w[\w@+-]*(\.[\w@+-]+)*(\/\w[\w@+-]*(\.[\w@+-]+)*){0,4}$/;
const WINDOWS_DEVICE = /(^|\/)(con|prn|aux|nul|com\d|lpt\d)(\.|\/|$)/i;
const IN_USE = ["EPERM", "EACCES", "EBUSY"];
const PICKER = join(dirname(fileURLToPath(import.meta.url)), "frontend-picker.html");
// The build's page starts by putting back the address the picker was opened at, before the router reads it.
const PUT_ADDRESS_BACK =
  '<script>{const at=new URLSearchParams(location.search).get("at");history.replaceState(null,"",/^\\/(?![\\\\/])/.test(at)?at:"/")}</script>';

export const isVersion = (text) => typeof text === "string" && VERSION.test(text);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`;

/** Newest first. A release counts as newer than its own nightlies. */
export function newestFirst(a, b) {
  const [x, y] = [a, b].map((text) => VERSION.exec(text).slice(1).map((part) => Number(part ?? Infinity)));
  const at = x.findIndex((part, i) => part !== y[i]);
  return at < 0 ? 0 : y[at] > x[at] ? 1 : -1;
}

function filesIn(root) {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const name = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
      if (!entry.isFile()) throw new Error(`not a plain file: ${name}`);
      return name;
    });
}

// Windows refuses to touch a file that a program or virus scanner has open just now. Waits up to 5 seconds.
function patiently(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt === 10 || !IN_USE.includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}

// The bytes reach the disk before the name does, so a power cut leaves the old file or the new one.
export function writeWhole(path, bytes) {
  fs.mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", flush: true });
    patiently(() => fs.renameSync(temporary, path));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function readOrNull(path) {
  try {
    return patiently(() => fs.readFileSync(path));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function holds(path, file, full = true) {
  const stat = fs.statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== file.size) return false;
  return !full || sha256(readOrNull(path) ?? "") === file.sha256;
}

/** Reads a build's file list as untrusted text: every name, size and hash is checked before use. */
export function parseList(text, expected) {
  if (text.length > MAX_LIST_BYTES) throw new Error("the build's file list is too long");
  const { version, files } = JSON.parse(text);
  if (!isVersion(version)) throw new Error("the build's file list has no valid version");
  if (expected && version !== expected) throw new Error(`the build in ${expected} says it is ${version}`);
  if (!Array.isArray(files) || files.length > MAX_FILES) throw new Error("the build's file list is not valid");
  const seen = new Set();
  let total = 0;
  for (const { name, size, sha256: hash } of files) {
    if (typeof name !== "string" || name.length > 150 || !NAME.test(name) || WINDOWS_DEVICE.test(name))
      throw new Error(`bad file name: ${String(name).slice(0, 200)}`);
    // Windows does not tell A from a, and the names we use ourselves are taken.
    const key = name.toLowerCase();
    if (seen.has(key) || key === SEAL || /^builds(\/|$)|^assets$/.test(key))
      throw new Error(`file name not allowed here: ${name}`);
    seen.add(key);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error(`bad size: ${name}`);
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`bad hash: ${name}`);
    total += size;
  }
  if (total > MAX_BUILD_BYTES) throw new Error(`the build is too big: ${megabytes(total)}`);
  if (!files.some(({ name }) => name === "index.html")) throw new Error("the build has no index.html");
  return { version, files: files.map(({ name, size, sha256: hash }) => ({ name, size, sha256: hash })) };
}

export function seal(build, version) {
  fs.rmSync(join(build, SEAL), { force: true });
  // The app loads none of these: Vite's own list, files for a public web site, and source maps.
  for (const name of [".vite", ".well-known"]) fs.rmSync(join(build, name), { recursive: true, force: true });
  for (const name of filesIn(build)) if (name.endsWith(".map")) fs.rmSync(join(build, name));
  const files = filesIn(build)
    .toSorted()
    .map((name) => {
      const bytes = fs.readFileSync(join(build, name));
      return { name, size: bytes.length, sha256: sha256(bytes) };
    });
  const list = JSON.stringify({ version, files });
  parseList(list, version);
  pageOf(fs.readFileSync(join(build, "index.html"), "utf8"), version);
  writeWhole(join(build, SEAL), list);
  return { version, files: files.length, bytes: files.reduce((sum, { size }) => sum + size, 0) };
}

const pagePath = (live, version) => join(live, "builds", `${version}.html`);
const listPath = (live, version) => join(live, "builds", `${version}.json`);
export const placeOf = (live, version, name) =>
  name.startsWith("assets/") ? join(live, name) : join(live, "builds", version, name);
export function listOf(live, version) {
  const bytes = readOrNull(listPath(live, version));
  if (bytes === null) throw new Error(`no file list for ${version}`);
  return parseList(bytes.toString(), version);
}

function pageOf(html, version) {
  if (!/<head>/i.test(html)) throw new Error("the build's page has no <head>");
  return `${html.replace(/<head>/i, (head) => head + PUT_ADDRESS_BACK)}\n<!-- t3-build ${version} -->\n`;
}

const versionsWith = (live, extension) =>
  !fs.existsSync(join(live, "builds"))
    ? []
    : fs
        .readdirSync(join(live, "builds"))
        .filter((name) => name.endsWith(extension))
        .map((name) => name.slice(0, -extension.length))
        .filter(isVersion)
        .toSorted(newestFirst);
/** Versions the app can open, newest first. */
export const readyBuilds = (live) => versionsWith(live, ".html");

function checkFiles(live, version, full) {
  for (const file of listOf(live, version).files)
    if (!holds(placeOf(live, version, file.name), file, full)) throw new Error(`missing or damaged: ${file.name}`);
}

/** Throws unless the build is complete. `full` also hashes every file. */
export function check(live, version, full = true) {
  checkFiles(live, version, full);
  const page = pageOf(fs.readFileSync(placeOf(live, version, "index.html"), "utf8"), version);
  if (readOrNull(pagePath(live, version))?.toString() !== page) throw new Error("the page is missing or damaged");
}

function publish(live, version) {
  const html = fs.readFileSync(placeOf(live, version, "index.html"), "utf8");
  writeWhole(pagePath(live, version), pageOf(html, version));
}

/** Makes sure that only complete builds can be opened. Returns what was wrong. */
export function heal(live, full) {
  const problems = [];
  for (const version of new Set([...readyBuilds(live), ...versionsWith(live, ".json")])) {
    try {
      check(live, version, full);
    } catch (error) {
      if (!IN_USE.includes(error.code)) {
        patiently(() => fs.rmSync(pagePath(live, version), { force: true }));
        try {
          checkFiles(live, version, true);
          publish(live, version); // only the page was wrong
          continue;
        } catch {}
      }
      problems.push(`${version}: ${error.message}`);
    }
  }
  return problems;
}

function requireOurs(live) {
  if (!fs.existsSync(live) || fs.readdirSync(live).length === 0 || fs.existsSync(join(live, "builds"))) return;
  throw new Error(`${live} has other files in it; choose an empty folder`);
}

/** Refuses when writing this much would leave the drive too full. */
export function requireSpace(folder, bytes, reserve = RESERVE_BYTES) {
  let existing = folder;
  while (!fs.existsSync(existing)) existing = dirname(existing);
  const { bavail, bsize } = fs.statfsSync(existing);
  if (bavail * bsize - bytes < reserve)
    throw new Error(`disk too full: ${megabytes(bavail * bsize)} free, ${megabytes(bytes)} needed on top of ${megabytes(reserve)}`);
}

// The names that every version shares, such as favicon.ico, can only come from one build at a time.
function placeRootFiles(live, version) {
  for (const file of listOf(live, version).files) {
    if (file.name.startsWith("assets/") || file.name === "index.html") continue;
    if (!holds(join(live, file.name), file))
      writeWhole(join(live, file.name), fs.readFileSync(placeOf(live, version, file.name)));
  }
}

/** `move` takes the files out of `build`; files the folder already has may be missing there. */
export function add(build, live, { move = false, reserve } = {}) {
  requireOurs(live);
  const text = fs.readFileSync(join(build, SEAL), "utf8");
  const { version, files } = parseList(text);
  const listed = new Set([SEAL, ...files.map(({ name }) => name)]);
  const extra = filesIn(build).find((name) => !listed.has(name));
  if (extra) throw new Error(`not in the build's file list: ${extra}`);
  // Everything is checked before anything is written.
  const wanted = files.filter((file) => !holds(placeOf(live, version, file.name), file));
  for (const file of wanted)
    if (!holds(join(build, file.name), file)) throw new Error(`incomplete or damaged build: ${file.name}`);
  const replaced = new Set(wanted.map(({ name }) => name).filter((name) => fs.existsSync(placeOf(live, version, name))));
  for (const other of replaced.size > 0 ? versionsWith(live, ".json") : []) {
    if (other === version) continue;
    const clash = listOf(live, other).files.find(
      ({ name, sha256: hash }) =>
        name.startsWith("assets/") && replaced.has(name) && files.find((file) => file.name === name).sha256 !== hash,
    );
    if (clash) throw new Error(`${clash.name} has other content in ${other}`);
  }
  if (!move) requireSpace(live, wanted.reduce((sum, { size }) => sum + size, 0), reserve);

  // Withdrawn while its files change; the page comes back last and makes the build selectable.
  if (wanted.length > 0) patiently(() => fs.rmSync(pagePath(live, version), { force: true }));
  for (const { name } of wanted) {
    const place = placeOf(live, version, name);
    if (move) {
      fs.mkdirSync(dirname(place), { recursive: true });
      patiently(() => fs.renameSync(join(build, name), place));
    } else writeWhole(place, fs.readFileSync(join(build, name)));
  }
  writeWhole(listPath(live, version), text);
  publish(live, version);
  if (!fs.existsSync(join(live, "favicon.ico"))) placeRootFiles(live, version);
  // The app reloads its window whenever index.html changes, so it is written only when it differs.
  const picker = fs.readFileSync(PICKER);
  if (!readOrNull(join(live, "index.html"))?.equals(picker)) writeWhole(join(live, "index.html"), picker);
  return { version, copied: wanted.length };
}

/** Keeps the installed app's build, the newest two and `alsoKeep`. Touches only builds/ and assets/. */
export function prune(live, installed, alsoKeep = []) {
  if (!isVersion(installed)) throw new Error("prune needs the installed version");
  if (!fs.existsSync(join(live, "builds"))) return 0;
  if (fs.existsSync(pagePath(live, installed))) placeRootFiles(live, installed);
  const keep = new Set([installed, ...alsoKeep, ...readyBuilds(live).slice(0, KEEP_NEWEST)]);
  let removed = 0;
  const remove = (path) => {
    try {
      fs.rmSync(path, { recursive: true });
      removed += 1;
    } catch (error) {
      if (error.code !== "ENOENT" && !IN_USE.includes(error.code)) throw error; // in use: next time
    }
  };
  const needed = new Set();
  for (const version of new Set([...readyBuilds(live), ...versionsWith(live, ".json")])) {
    if (!keep.has(version)) {
      // The page goes first, and the files only once it is really gone.
      remove(pagePath(live, version));
      if (!fs.existsSync(pagePath(live, version))) remove(listPath(live, version));
      if (!fs.existsSync(listPath(live, version))) continue;
    }
    needed.add(`builds/${version}.html`).add(`builds/${version}.json`);
    for (const { name } of listOf(live, version).files)
      needed.add(relative(live, placeOf(live, version, name)).split(sep).join("/"));
  }
  for (const folder of ["builds", "assets"]) {
    if (!fs.existsSync(join(live, folder))) continue;
    for (const name of filesIn(join(live, folder)))
      if (!needed.has(`${folder}/${name}`)) remove(join(live, folder, name));
  }
  for (const entry of fs.readdirSync(join(live, "builds"), { withFileTypes: true }))
    if (entry.isDirectory() && ![...needed].some((name) => name.startsWith(`builds/${entry.name}/`)))
      remove(join(live, "builds", entry.name));
  return removed;
}

// The numeric version in the file is useless (0.1.0.65535); only the text field has the nightly number.
export function appVersion(exe) {
  const text = execFileSync(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", "(Get-Item -LiteralPath $env:T3_EXE -ErrorAction Stop).VersionInfo.FileVersion"],
    { env: { ...process.env, T3_EXE: exe }, encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
  if (!isVersion(text)) throw new Error("cannot read the installed app's version");
  return text;
}

if (import.meta.main) {
  const [command, first, second] = process.argv.slice(2);
  try {
    if (!second) throw new Error("use: seal <build> <version> | add <build> <frontend> | check|prune <frontend> <app exe>");
    if (command === "seal") console.log(JSON.stringify(seal(first, second)));
    else if (command === "add") console.log(JSON.stringify(add(first, second)));
    else if (command === "check" || command === "prune") {
      const version = appVersion(second);
      if (command === "check") check(first, version);
      console.log(JSON.stringify({ version, ...(command === "prune" ? { removed: prune(first, version) } : {}) }));
    } else throw new Error(`unknown command: ${command}`);
  } catch (error) {
    console.error(String(error.message ?? error));
    process.exitCode = 1;
  }
}
