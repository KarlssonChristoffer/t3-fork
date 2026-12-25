// Keeps one folder with a web build for each app version. The page in it (frontend-picker.html) opens the
// build made for the running app, so nothing has to be swapped at the moment the app updates.
//   node t3-frontend.mjs seal  <build> <version>    build machine: drop what the app never loads, list the rest
//   node t3-frontend.mjs add   <build> <frontend>   check a sealed build, copy it in, make it selectable last
//   node t3-frontend.mjs check <frontend> <app exe> exit 0 = the installed app has its build, 1 = it doesn't
//   node t3-frontend.mjs prune <frontend> <app exe> keep the installed app's build and the two newest
//
// <frontend>/.t3-frontend                marks the folder as ours; nothing is changed or deleted without it
// <frontend>/index.html                  the picker
// <frontend>/assets/...                  shared by all builds; each name carries a hash of the content
// <frontend>/builds/<version>.html       the build's page. It exists only while the build is complete
// <frontend>/builds/<version>.json       the build's file list, with sizes and hashes
// <frontend>/builds/<version>/<id>/...   the build's other files, whose names are the same in every version.
//                                        <id> is the start of the list's hash, so a rebuild gets its own folder
//                 .../.list.json         a copy of the list, there before any of the files it names
//                 .../.opened            this build has been the one that opens; if it no longer is, it was replaced
//                 .../.open-in           the processes that may still show it after that
// <frontend>/favicon.ico and the like    copies of those, from the installed app's build
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SEAL = "t3-build.json";
export const MAX_LIST_BYTES = 2_000_000;
const MAX_FILES = 5_000;
const MAX_FILE_BYTES = 100_000_000;
const MAX_BUILD_BYTES = 400_000_000;
const RESERVE_BYTES = 3_000_000_000;
const KEEP_NEWEST = 2;
const MAX_REPLACED = 5;
const MARKER = ".t3-frontend";
const LIST = ".list.json";
const OPENED = ".opened";
const OPEN_IN = ".open-in";
export const TEMPORARY = /\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
const PICKER_END = "<!-- t3-picker -->\n";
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
const keyOf = (name) => name.toLowerCase(); // Windows does not tell A from a
/** Text from elsewhere can carry characters that rewrite a terminal's lines. */
export const printable = (text) => String(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");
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

/** The path with every link in it followed; the part that doesn't exist yet is kept as it is. */
export function realPath(path) {
  const full = resolve(path);
  if (fs.existsSync(full)) return fs.realpathSync.native(full);
  return dirname(full) === full ? full : join(realPath(dirname(full)), basename(full));
}

export function isInside(path, folder) {
  const way = relative(folder, path);
  return way !== "" && way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** False when a folder on the way from `root` to `path` is a link: what is behind it is not ours. */
export function isPlainWay(root, path) {
  for (let at = dirname(path); isInside(at, root); at = dirname(at)) {
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return false;
  }
  return true;
}

export function requirePlainWay(root, paths) {
  const odd = paths.find((path) => !isPlainWay(root, path));
  if (odd) throw new Error(`a link leads out of our folder on the way to ${odd}`);
}

/** Makes a new or empty folder ours, and refuses any other that isn't already. */
export function claim(folder) {
  if (!isAbsolute(folder)) throw new Error("the folder must be an absolute path");
  const real = realPath(folder);
  const home = realPath(homedir());
  if (dirname(real) === real || real === home || isInside(home, real))
    throw new Error(`${folder} is a whole drive or holds the user's own folder`);
  const marker = join(real, MARKER);
  if (!fs.existsSync(marker)) {
    if (fs.existsSync(real) && fs.readdirSync(real).length > 0)
      throw new Error(`${folder} has other files in it; choose a new or empty folder`);
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(marker, "Made by t3-frontend.mjs, which may delete files in this folder.\n", { flag: "wx" });
  }
  requireOurs(real);
  return real;
}

function requireOurs(folder) {
  if (!fs.lstatSync(join(folder, MARKER), { throwIfNoEntry: false })?.isFile())
    throw new Error(`${folder} is not a folder made by t3-frontend.mjs`);
  for (const name of ["assets", "builds"]) {
    const stat = fs.lstatSync(join(folder, name), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`${join(folder, name)} is not a plain folder`);
  }
}

/**
 * One program at a time changes a folder. The process itself holds the lock, so a killed one leaves nothing behind.
 * False when another has it.
 */
export function alone(live) {
  const id = sha256(keyOf(realPath(live))).slice(0, 32);
  const name = process.platform === "win32" ? `\\\\.\\pipe\\t3-frontend-${id}` : `\0t3-frontend-${id}`;
  return new Promise((done, fail) => {
    const server = createServer((socket) => socket.destroy()).unref();
    server.once("error", (error) => (error.code === "EADDRINUSE" ? done(false) : fail(error)));
    server.listen(name, () => done(true));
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

/** Keys of all folders that these files are in. */
function foldersOf(files) {
  const folders = new Set();
  for (const { name } of files)
    for (let at = name.indexOf("/"); at > 0; at = name.indexOf("/", at + 1)) folders.add(keyOf(name.slice(0, at)));
  return folders;
}

/** A made-up version from the future would count as the newest for ever. */
export function requirePlausible(version, now = Date.now()) {
  const [, , , , day] = VERSION.exec(version);
  if (!day) return;
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== iso || time > now + 2 * 24 * 60 * 60_000)
    throw new Error(`not a possible version date: ${version}`);
}

/** Reads a build's file list as untrusted text: every name, size and hash is checked before use. */
export function parseList(text, expected) {
  if (text.length > MAX_LIST_BYTES) throw new Error("the build's file list is too long");
  if (!/^[\n\x20-\x7e]*$/.test(text)) throw new Error("the build's file list has odd characters");
  const { version, files } = JSON.parse(text);
  if (!isVersion(version)) throw new Error("the build's file list has no valid version");
  if (expected && version !== expected) throw new Error(`the build in ${expected} says it is ${version}`);
  if (!Array.isArray(files) || files.length > MAX_FILES) throw new Error("the build's file list is not valid");
  const seen = new Set();
  let total = 0;
  for (const { name, size, sha256: hash } of files) {
    if (typeof name !== "string" || name.length > 150 || !NAME.test(name) || WINDOWS_DEVICE.test(name))
      throw new Error(`bad file name: ${String(name).slice(0, 200)}`);
    // A tar header has room for 100 characters after the last slash it splits at.
    if (name.split("/").some((part) => part.length > 100)) throw new Error(`bad file name, too long: ${name}`);
    const key = keyOf(name);
    if (seen.has(key) || key === SEAL || /^builds(\/|$)|^assets$/.test(key) || (/^assets\//.test(key) && !/^assets\//.test(name)))
      throw new Error(`file name not allowed here: ${name}`);
    seen.add(key);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error(`bad size: ${name}`);
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`bad hash: ${name}`);
    total += size;
  }
  for (const folder of foldersOf(files))
    if (seen.has(folder)) throw new Error(`file name not allowed here, also a folder: ${folder}`);
  if (total > MAX_BUILD_BYTES) throw new Error(`the build is too big: ${megabytes(total)}`);
  if (!files.some(({ name }) => name === "index.html")) throw new Error("the build has no index.html");
  const hash = sha256(text);
  return {
    version,
    hash,
    id: hash.slice(0, 16),
    files: files.map(({ name, size, sha256: digest }) => ({ name, size, sha256: digest })),
  };
}

export function seal(build, version) {
  if (!isVersion(version)) throw new Error(`not an exact version: ${version}`);
  requirePlausible(version);
  const present = filesIn(build).filter((name) => name !== SEAL);
  // The app loads none of these: Vite's own list, files for a public web site, and source maps.
  const useless = present.filter((name) => /^\.(vite|well-known)\//.test(name) || name.endsWith(".map"));
  const files = present
    .filter((name) => !useless.includes(name))
    .toSorted()
    .map((name) => {
      const bytes = fs.readFileSync(join(build, name));
      return { name, size: bytes.length, sha256: sha256(bytes) };
    });
  const list = JSON.stringify({ version, files });
  parseList(list, version);
  pageOf(fs.readFileSync(join(build, "index.html"), "utf8"), version);
  // Nothing can refuse the build from here on, so now it may be changed.
  for (const name of [SEAL, ...useless]) fs.rmSync(join(build, name), { force: true });
  for (const name of [".vite", ".well-known"]) removeEmpty(join(build, name));
  writeWhole(join(build, SEAL), list);
  return { version, files: files.length, bytes: files.reduce((sum, { size }) => sum + size, 0) };
}

const pagePath = (live, version) => join(live, "builds", `${version}.html`);
const listPath = (live, version) => join(live, "builds", `${version}.json`);
const ownFolder = (live, { version, id }) => join(live, "builds", version, id);
/** Where a file of the build with this list belongs. */
export const placeOf = (live, list, name) =>
  name.startsWith("assets/") ? join(live, name) : join(ownFolder(live, list), name);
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

function checkFiles(live, list, full) {
  for (const file of list.files)
    if (!holds(placeOf(live, list, file.name), file, full)) throw new Error(`missing or damaged: ${file.name}`);
}

/** Lists of the builds of this version other than the current one: replaced by a rebuild, or never finished. */
function otherLists(live, version) {
  const folder = join(live, "builds", version);
  if (!fs.existsSync(folder)) return [];
  const current = fs.existsSync(listPath(live, version)) ? listOf(live, version).id : undefined;
  const ids = fs.readdirSync(folder).filter((name) => /^[0-9a-f]{16}$/.test(name));
  return ids.flatMap((id) => {
    const text = id === current ? null : readOrNull(join(folder, id, LIST));
    if (text === null) return [];
    try {
      const list = parseList(text.toString(), version);
      return list.id === id ? [{ ...list, opened: fs.existsSync(join(folder, id, OPENED)) }] : [];
    } catch {
      return []; // damaged, so nobody can tell which files it needs
    }
  });
}
export const replacedLists = (live, version) => otherLists(live, version).filter(({ opened }) => opened);

/** An app that stays open through many rebuilds would otherwise fill the disk. */
export function requireRoom(live, list) {
  const replaced = replacedLists(live, list.version);
  if (replaced.length >= MAX_REPLACED && !replaced.some(({ id }) => id === list.id))
    throw new Error(`${MAX_REPLACED} older builds of ${list.version} may still be open; restart the app to get the newest`);
}

/** Throws unless the build is complete. `full` also hashes every file. */
export function check(live, version, full = true) {
  const list = listOf(live, version);
  checkFiles(live, list, full);
  if (!pageIsOf(live, list)) throw new Error("the page is missing or damaged");
}

function pageIsOf(live, list) {
  const html = readOrNull(placeOf(live, list, "index.html"));
  return html !== null && readOrNull(pagePath(live, list.version))?.toString() === pageOf(html.toString(), list.version);
}

function publish(live, list) {
  const html = fs.readFileSync(placeOf(live, list, "index.html"), "utf8");
  writeWhole(pagePath(live, list.version), pageOf(html, list.version));
}

/** Makes sure that only complete builds can be opened. Returns what was wrong. */
export function heal(live, full) {
  requireOurs(live);
  const problems = [];
  for (const version of new Set([...readyBuilds(live), ...versionsWith(live, ".json")])) {
    try {
      check(live, version, full);
    } catch (error) {
      if (!IN_USE.includes(error.code)) {
        // Only the page is wrong, for one after a rebuild was cut short: replace it without a gap.
        try {
          const list = listOf(live, version);
          checkFiles(live, list, true);
          publish(live, list);
          continue;
        } catch {}
        patiently(() => fs.rmSync(pagePath(live, version), { force: true }));
        try {
          listOf(live, version);
        } catch {
          fs.rmSync(listPath(live, version), { force: true }); // unreadable, and in the way of a new one
        }
      }
      problems.push(`${version}: ${error.message}`);
    }
  }
  return problems;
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
  const list = listOf(live, version);
  for (const file of list.files) {
    if (file.name.startsWith("assets/") || file.name === "index.html") continue;
    try {
      requirePlainWay(live, [join(live, file.name)]);
      if (!holds(join(live, file.name), file))
        writeWhole(join(live, file.name), fs.readFileSync(placeOf(live, list, file.name)));
    } catch (error) {
      console.error(printable(`could not place ${file.name}: ${error.code ?? error.message}`)); // an icon at worst
    }
  }
}

/** The app opens nothing at all without this page. */
export const hasPicker = (live) => readOrNull(join(live, "index.html"))?.toString().endsWith(PICKER_END) === true;

/**
 * The app reloads its window whenever index.html changes, so a newer picker waits until the app is closed.
 * True when one is waiting.
 */
export function placePicker(live, appRunning) {
  requireOurs(live);
  const picker = fs.readFileSync(PICKER);
  if (readOrNull(join(live, "index.html"))?.equals(picker)) return false;
  if (hasPicker(live)) {
    let running;
    try {
      running = appRunning();
    } catch {
      return true;
    }
    if (running.length > 0) return true;
  }
  writeWhole(join(live, "index.html"), picker);
  return false;
}

function requireNoClash(live, list) {
  const mine = new Map(list.files.map((file) => [keyOf(file.name), file]));
  const folders = foldersOf(list.files);
  for (const version of allVersions(live)) {
    const current = fs.existsSync(listPath(live, version)) ? [listOf(live, version)] : [];
    for (const other of [...current, ...otherLists(live, version)]) {
      if (other.version === list.version && other.id === list.id) continue;
      for (const { name, sha256: hash } of other.files)
        if (folders.has(keyOf(name)) || (name.startsWith("assets/") && (mine.get(keyOf(name))?.sha256 ?? hash) !== hash))
          throw new Error(`${name} has other content in ${version}`);
      for (const folder of foldersOf(other.files))
        if (mine.has(folder)) throw new Error(`${folder} is a folder in ${version}`);
    }
  }
}

/** `move` takes the files out of `build`; files the folder already has may be missing there. */
export function add(build, folder, { move = false, reserve, appRunning = () => ["unknown"] } = {}) {
  const text = fs.readFileSync(join(build, SEAL), "utf8");
  const list = parseList(text);
  const { version, files } = list;
  requirePlausible(version);
  const listed = new Set([SEAL, ...files.map(({ name }) => keyOf(name))]);
  // pull.mjs has fetched only what the list names; the rest can be what a killed run left.
  const extra = move ? undefined : filesIn(build).find((name) => !listed.has(keyOf(name)));
  if (extra) throw new Error(`not in the build's file list: ${extra}`);
  // Everything is checked before anything is written.
  const place = (live, { name }) => placeOf(live, list, name);
  const wantedIn = (live) => files.filter((file) => !holds(place(live, file), file));
  for (const file of wantedIn(realPath(folder)))
    if (!holds(join(build, file.name), file)) throw new Error(`incomplete or damaged build: ${file.name}`);
  const bytes = wantedIn(realPath(folder)).reduce((sum, { size }) => sum + size, 0);
  if (!move) requireSpace(realPath(folder), bytes, reserve);
  const live = claim(folder);
  requireRoom(live, list);
  requireNoClash(live, list);
  const wanted = wantedIn(live);
  requirePlainWay(live, [...files.map((file) => place(live, file)), join(ownFolder(live, list), LIST)]);

  placePicker(live, appRunning);
  const current = fs.existsSync(listPath(live, version)) ? listOf(live, version).id : undefined;
  // The same build with files missing is broken as it stands. A rebuild leaves the old one open until the end.
  if (current === list.id && wanted.length > 0)
    patiently(() => fs.rmSync(pagePath(live, version), { force: true }));
  // First of all, so that prune can tell what a killed run has left behind.
  writeWhole(join(ownFolder(live, list), LIST), text);
  for (const file of wanted) {
    if (move) {
      fs.mkdirSync(dirname(place(live, file)), { recursive: true });
      patiently(() => fs.renameSync(join(build, file.name), place(live, file)));
    } else writeWhole(place(live, file), fs.readFileSync(join(build, file.name)));
  }
  writeWhole(join(ownFolder(live, list), OPENED), "");
  fs.rmSync(join(ownFolder(live, list), OPEN_IN), { force: true }); // this one may have been replaced before
  // The page is swapped last, in one step. Cut short in between, the old page still works and heal() finishes.
  writeWhole(listPath(live, version), text);
  publish(live, list);
  if (!fs.existsSync(join(live, "favicon.ico"))) placeRootFiles(live, version);
  return { version, copied: wanted.length };
}

const allVersions = (live) => {
  const builds = join(live, "builds");
  const folders = fs.existsSync(builds) ? fs.readdirSync(builds).filter(isVersion) : [];
  return new Set([...readyBuilds(live), ...versionsWith(live, ".json"), ...folders]);
};

/**
 * Keeps the build of the installed app, of `previous` (which an open app may still run) and the newest two;
 * those that the build machine no longer has (not in `offered`) come after those it has. Of those first two
 * versions it also keeps every replaced build that an open app may have loaded: until every process that ran
 * when it was replaced is gone. `appRunning` gives those processes.
 * Deletes only what a build's list names or what has a name that only we give. Returns the rest as `unknown`.
 */
export function prune(live, installed, { previous, offered = [], appRunning }) {
  requireOurs(live);
  if (installed && !isVersion(installed)) throw new Error("not a version that can be installed");
  if (installed && fs.existsSync(pagePath(live, installed))) placeRootFiles(live, installed);
  const ready = readyBuilds(live);
  const ranked = [...ready.filter((version) => offered.includes(version)), ...ready.filter((version) => !offered.includes(version))];
  const keep = new Set([installed, previous, ...ranked.slice(0, KEEP_NEWEST)]);
  let removed = 0;
  const remove = (path) => {
    if (!isPlainWay(live, path)) return true; // behind a link nothing is ours, whatever its name
    try {
      fs.rmSync(path);
      removed += 1;
    } catch (error) {
      if (error.code !== "ENOENT" && !IN_USE.includes(error.code)) throw error; // in use: next time
    }
    return !fs.existsSync(path);
  };
  let running;
  const mayBeOpen = (list) => {
    if (!list.opened || (list.version !== installed && list.version !== previous)) return false;
    try {
      running ??= appRunning();
      const path = join(ownFolder(live, list), OPEN_IN);
      const before = readOrNull(path);
      if (before !== null) return JSON.parse(before.toString()).some((id) => running.includes(id));
      // Noted after the swap: whatever starts from now on loads the new page.
      if (!pageIsOf(live, listOf(live, list.version))) return true;
      writeWhole(path, JSON.stringify(running));
      return running.length > 0;
    } catch {
      return true; // unknown counts as open
    }
  };
  const key = (path) => keyOf(relative(live, path).split(sep).join("/"));
  const needed = new Set();
  const doomed = [];
  for (const version of allVersions(live)) {
    // The page goes first, and the files only once it is really gone.
    const stays = keep.has(version) || !remove(pagePath(live, version));
    if (stays) needed.add(key(pagePath(live, version)));
    const current = fs.existsSync(listPath(live, version)) ? [listOf(live, version)] : [];
    if (stays) needed.add(key(listPath(live, version)));
    for (const list of [...current, ...otherLists(live, version)]) {
      const isCurrent = list === current[0];
      const own = [LIST, OPENED, OPEN_IN].map((name) => join(ownFolder(live, list), name));
      const all = list.files.map(({ name }) => placeOf(live, list, name));
      if (isCurrent ? stays : mayBeOpen(list)) for (const path of [...all, ...own]) needed.add(key(path));
      else doomed.push({ all, own: [...own.toReversed(), ...(isCurrent ? [listPath(live, version)] : [])], folder: ownFolder(live, list) });
    }
  }
  for (const { all, own, folder } of doomed) {
    // The list goes last: as long as a file is left, the next run must know its name.
    if (all.every((path) => needed.has(key(path)) || remove(path))) own.every(remove);
    if (!isPlainWay(live, folder)) continue;
    removeEmpty(folder);
    removeEmpty(dirname(folder), false);
  }
  const listed = new Set(doomed.flatMap(({ all, own }) => [...all, ...own]).map(key));
  const unknown = [];
  for (const folder of [".", "builds", "assets"].map((name) => join(live, name)).filter((path) => fs.existsSync(path))) {
    const recursive = folder !== live;
    for (const entry of fs.readdirSync(folder, { recursive, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && TEMPORARY.test(entry.name)) remove(path);
      else if (recursive && !entry.isDirectory() && !needed.has(key(path)) && !listed.has(key(path))) unknown.push(relative(live, path));
    }
  }
  return { removed, unknown };
}

/** Removes empty folders, from the inside out. */
export function removeEmpty(folder, inside = true) {
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
  if (inside)
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) removeEmpty(join(folder, entry.name));
  try {
    fs.rmdirSync(folder);
  } catch {} // not empty, or in use
}

/** Empties a half-fetched build's folder of what its own list names. Returns whether anything is left. */
export function discard(work, build) {
  if (!isPlainWay(work, join(build, SEAL))) return true;
  let names = [];
  try {
    names = parseList(fs.readFileSync(join(build, SEAL), "utf8")).files.map(({ name }) => name);
  } catch {} // cut off: then nothing had been fetched yet
  for (const name of [...names, SEAL])
    if (isPlainWay(work, join(build, name)) && fs.lstatSync(join(build, name), { throwIfNoEntry: false })?.isFile()) fs.rmSync(join(build, name));
  for (const name of fs.existsSync(build) ? fs.readdirSync(build) : []) if (TEMPORARY.test(name)) fs.rmSync(join(build, name));
  removeEmpty(build);
  return fs.existsSync(build);
}

function powershell(command, exe, more = {}) {
  return execFileSync(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${command}`],
    { env: { ...process.env, T3_EXE: resolve(exe), ...more }, encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/**
 * The app's running processes, each as "<pid>@<start time>". That names one process for good, whatever the
 * clock does later. Matched by name too, because an app started through a link has another path.
 */
export function appRunning(exe) {
  const real = realPath(exe);
  const text = powershell(
    "$names = $env:T3_NAMES -split '\\|'; $paths = $env:T3_PATHS -split '\\|'; 'ok'; " +
      "Get-Process | Where-Object { $names -contains $_.ProcessName -or ($_.Path -and $paths -contains $_.Path) } | " +
      "ForEach-Object { $at = 0; try { $at = $_.StartTime.ToFileTimeUtc() } catch {}; \"$($_.Id)@$at\" }",
    exe,
    { T3_NAMES: [exe, real].map((path) => basename(path, extname(path))).join("|"), T3_PATHS: [resolve(exe), real].join("|") },
  );
  const [ok, ...ids] = text.split(/\r?\n/);
  if (ok !== "ok" || !ids.every((id) => /^\d+@\d+$/.test(id))) throw new Error("cannot tell whether the app is running");
  return ids;
}

// The numeric version in the file is useless (0.1.0.65535); only the text field has the nightly number.
export function appVersion(exe) {
  const text = powershell("(Get-Item -LiteralPath $env:T3_EXE).VersionInfo.FileVersion", exe);
  if (!isVersion(text)) throw new Error("cannot read the installed app's version");
  return text;
}

/** Runs a command line's work and ends the process, whoever may still be connected to it. */
export async function main(work) {
  let code = 0;
  const say = (to, text) => {
    try {
      fs.writeSync(to, `${printable(text)}\n`);
    } catch {} // nobody listens
  };
  try {
    for (const line of await work()) say(1, JSON.stringify(line));
  } catch (error) {
    say(2, error.message ?? error);
    code = 1;
  }
  process.exit(code);
}

if (import.meta.main)
  await main(async () => {
    const [command, first, second] = process.argv.slice(2);
    if (!second) throw new Error("use: seal <build> <version> | add <build> <frontend> | check|prune <frontend> <app exe>");
    if (command === "seal") return [seal(first, second)];
    if (command === "check") {
      const version = appVersion(second);
      check(first, version);
      if (!hasPicker(first)) throw new Error("index.html is missing or damaged");
      return [{ version }];
    }
    if (command !== "add" && command !== "prune") throw new Error(`unknown command: ${command}`);
    const live = command === "add" ? second : first;
    if (!(await alone(live))) throw new Error("another run is changing this folder; try again in a moment");
    if (command === "add") return [add(first, live)];
    const version = appVersion(second);
    return [{ version, ...prune(realPath(live), version, { appRunning: () => appRunning(second) }) }];
  });
