// Fetches the builds this computer needs from the build machine, over the user's own ssh. Run every 10 minutes.
//   node pull.mjs <ssh host> <remote folder> <frontend folder> <app exe>
// The remote folder is absolute, or relative to the home folder there, and holds <version>/ folders made by `t3-frontend.mjs seal`.
// Each run leaves pc-status.json there: { time, installed, installedReady, ready, lists, pickerWaiting, error };
// lists has the sha256 of the t3-build.json of each ready version.
// Where install-task.ps1 has put this script, last-run.json tells how the last run ended, whatever went wrong.
// installedReady means that the installed app can open its build now.
// <frontend folder>-work holds the half-fetched build, state.json and run.json (the run going on now). It is outside
// the folder the app serves. On Windows both must be under %LOCALAPPDATA%, where other accounts can't write.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { constants, homedir, setPriority } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createGunzip } from "node:zlib";
import * as frontend from "./t3-frontend.mjs";

const { SEAL, claim, discard, realPath, MAX_LIST_BYTES, isVersion, newestFirst, parseList, placeOf, holds, printable, writeWhole } = frontend;
const CALL_MS = 60_000;
const FETCH_MS = 15 * 60_000;
const FULL_CHECK_MS = 24 * 60 * 60_000;

/** The user's ssh with their own config and known hosts. Never asks, never hangs. */
export function sshTo(host) {
  if (!/^[A-Za-z0-9][\w.@-]*$/.test(host)) throw new Error("not an ssh host name");
  const ssh = process.platform === "win32" ? join(process.env.SystemRoot, "System32/OpenSSH/ssh.exe") : "ssh";
  const options = [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "ConnectTimeout=15",
    "ServerAliveInterval=10",
    "ServerAliveCountMax=3",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
  ].flatMap((option) => ["-o", option]);
  return (command) => [ssh, [...options, "-T", host, command]];
}

class Refused extends Error {}

// Runs one remote command. `read` gets its output; anything it throws ends the connection.
async function remote(connect, command, { input = "", timeout = CALL_MS, read }) {
  const [file, args] = connect(command);
  const child = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill();
  }, timeout);
  let complaint = "";
  child.stderr.on("data", (chunk) => (complaint = (complaint + chunk).slice(-300)));
  child.stdin.on("error", () => {}); // the exit code tells
  const exit = new Promise((done) => {
    child.once("error", (error) => done(error.message));
    child.once("close", (code) => done(code));
  });
  child.stdin.end(input);
  try {
    const result = await read(child.stdout);
    const code = await exit;
    if (code !== 0) throw new Error(`exit ${code}`);
    return result;
  } catch (error) {
    if (error instanceof Refused) throw error;
    const said = complaint.trim().split("\n").at(-1);
    throw new Error(`build machine: ${late ? "took too long" : error.message}${said ? `: ${said}` : ""}`);
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

const readText = (limit) => async (stream) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    if ((size += chunk.length) > limit) throw new Refused("the build machine's answer is too long");
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** Writes the files of a tar stream into `folder`. Accepts exactly the plain files in `wanted`, nothing else. */
export async function unpack(stream, folder, wanted) {
  const open = new Map(wanted.map((file) => [file.name, file]));
  const refuse = (why) => {
    throw new Refused(`refused the build machine's archive: ${why}`);
  };
  let rest = Buffer.alloc(0);
  let current; // the file being received
  let padding = 0;
  const text = (header, from, length) => header.toString("latin1", from, from + length).replace(/\0.*$/s, "");
  const finish = () => {
    const { file, handle, hash, path } = current;
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    current = undefined;
    if (hash.digest("hex") !== file.sha256) {
      fs.rmSync(path);
      refuse(`damaged file ${file.name}`);
    }
  };
  try {
    for await (const chunk of stream) {
      rest = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      for (;;) {
        if (current) {
          const part = rest.subarray(0, current.left);
          rest = rest.subarray(part.length);
          fs.writeFileSync(current.handle, part);
          current.hash.update(part);
          current.left -= part.length;
          if (current.left > 0) break;
          finish();
        }
        if (padding > 0) {
          const skipped = Math.min(padding, rest.length);
          rest = rest.subarray(skipped);
          padding -= skipped;
          if (padding > 0) break;
        }
        if (rest.length < 512) break;
        const header = rest.subarray(0, 512);
        rest = rest.subarray(512);
        if (header.every((byte) => byte === 0)) continue;
        const prefix = text(header, 345, 155);
        const name = (prefix ? `${prefix}/` : "") + text(header, 0, 100);
        const file = open.get(name);
        if (!file) refuse(`unexpected ${JSON.stringify(name.slice(0, 200))}`);
        if (!["0", "\0"].includes(String.fromCharCode(header[156]))) refuse(`${name} is not a plain file`);
        if (Number.parseInt(text(header, 124, 12), 8) !== file.size) refuse(`${name} has another size`);
        open.delete(name);
        const path = join(folder, name);
        fs.mkdirSync(dirname(path), { recursive: true });
        fs.rmSync(path, { force: true });
        current = { file, path, left: file.size, handle: fs.openSync(path, "wx"), hash: createHash("sha256") };
        padding = (512 - (file.size % 512)) % 512;
      }
    }
  } finally {
    if (current) fs.closeSync(current.handle);
  }
  if (current || open.size > 0) throw new Error(`the transfer stopped with ${open.size + (current ? 1 : 0)} files to go`);
}

async function fetchBuild({ connect, folder, live, work, version, reserve, appRunning }) {
  const incoming = join(work, "incoming");
  const target = join(incoming, version);
  // What an interrupted run already fetched of this build is used; leftovers of others are not.
  for (const name of fs.existsSync(incoming) ? fs.readdirSync(incoming) : [])
    if (name !== version && isVersion(name)) discard(work, join(incoming, name));
  const text = await remote(connect, `cat '${folder}/${version}/${SEAL}'`, { read: readText(MAX_LIST_BYTES) });
  const list = parseList(text, version);
  frontend.requirePlausible(version);
  frontend.requireRoom(live, list);
  // A list from an earlier attempt may have named other files.
  if (fs.existsSync(join(target, SEAL)) && fs.readFileSync(join(target, SEAL), "utf8") !== text) discard(work, target);
  const missing = list.files.filter(
    (file) => !holds(placeOf(live, list, file.name), file) && !holds(join(target, file.name), file),
  );
  const bytes = missing.reduce((sum, { size }) => sum + size, 0);
  frontend.requireSpace(live, bytes, reserve);
  frontend.requirePlainWay(work, [SEAL, ...list.files.map(({ name }) => name)].map((name) => join(target, name)));
  writeWhole(join(target, SEAL), text);
  if (missing.length > 0)
    await remote(
      connect,
      `cd '${folder}/${version}' && tar -c --format=ustar --hard-dereference --no-recursion --null -T - | gzip -1`,
      {
        input: missing.map(({ name }) => `${name}\0`).join(""),
        timeout: FETCH_MS,
        read: (stream) => unpack(stream.pipe(createGunzip()), target, missing),
      },
    );
  frontend.add(target, live, { move: true, appRunning });
  if (discard(work, target)) console.error(printable(`left alone, not ours: files in ${target}`));
  frontend.removeEmpty(incoming);
  return { version, files: missing.length, bytes };
}

// Reading the version starts PowerShell, so it is read again only when the exe has changed.
function installedVersion(exe, state, readVersion) {
  const { mtimeMs, ctimeMs, size } = fs.statSync(exe);
  const exeKey = `${exe}|${mtimeMs}|${ctimeMs}|${size}`;
  if (state.exeKey === exeKey && isVersion(state.installed)) return;
  const installed = readVersion(exe);
  // An open app may still run the version it was started with.
  if (isVersion(state.installed) && state.installed !== installed) state.previous = state.installed;
  Object.assign(state, { exeKey, installed });
}

/** The folder that nobody but the user can write to, and that this program is allowed in. */
const homeBase = () => (process.platform === "win32" ? process.env.LOCALAPPDATA : homedir());

const tellCommand = (folder) =>
  `cat > '${folder}/pc-status.json.tmp' && mv '${folder}/pc-status.json.tmp' '${folder}/pc-status.json'`;

/** One run. Returns the status that the build machine was given. When it can't even start, that is told there too. */
export async function pull(options) {
  try {
    return await prepareAndRun(options);
  } catch (error) {
    const { connect, folder, now = Date.now } = options;
    const status = { time: new Date(now()).toISOString(), installed: null, installedReady: false, ready: [], lists: {} };
    const input = `${JSON.stringify({ ...status, pickerWaiting: false, error: printable(error.message ?? error).slice(0, 300) })}\n`;
    if (isPlainRemote(folder)) await remote(connect, tellCommand(folder), { input, read: readText(1000) }).catch(() => {});
    throw error;
  }
}

// Also keeps the folder name safe to put between quotes in the remote command.
const isPlainRemote = (folder) => /^\/?\w[\w./-]*$/.test(folder) && !folder.split("/").includes("..");

async function prepareAndRun({ connect, folder, live: asked, exe, readVersion = frontend.appVersion, readRunning = frontend.appRunning, reserve, now = Date.now, base = homeBase() }) {
  if (!isPlainRemote(folder)) throw new Error("not a plain remote folder");
  if (!isAbsolute(asked)) throw new Error("the frontend folder must be an absolute path");
  if (!base || !frontend.isInside(realPath(asked), realPath(base))) throw new Error(`the frontend folder must be under ${base}`);
  const live = claim(asked);
  const work = claim(join(dirname(live), `${basename(live)}-work`));
  const appRunning = () => readRunning(exe);
  const statePath = join(work, "state.json");
  // Lets an uninstall end this run, and only this one.
  try {
    writeWhole(join(work, "run.json"), JSON.stringify({ pid: process.pid, started: Math.round(Date.now() - process.uptime() * 1000) }));
  } catch (error) {
    console.error(printable(error.message)); // on a full disk this run may still make room
  }
  try {
    return await run({ connect, folder, live, work, statePath, exe, readVersion, appRunning, reserve, now });
  } finally {
    fs.rmSync(join(work, "run.json"), { force: true });
  }
}

async function run({ connect, folder, live, work, statePath, exe, readVersion, appRunning, reserve, now }) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, "utf8")) ?? {};
  } catch {} // first run, or damaged: everything in it can be found again
  for (const name of ["installed", "previous"]) if (!isVersion(state[name])) delete state[name];
  if (!Array.isArray(state.offered)) state.offered = [];
  const errors = [];
  const attempt = async (action) => {
    try {
      return await action();
    } catch (error) {
      errors.push(printable(error.message ?? error).slice(0, 300));
    }
  };
  let pickerWaiting = false;
  const status = () => {
    const ready = frontend.readyBuilds(live);
    return {
      installed: state.installed ?? null,
      installedReady: ready.includes(state.installed) && frontend.hasPicker(live),
      ready,
      lists: Object.fromEntries(ready.map((version) => [version, frontend.listOf(live, version).hash])),
      pickerWaiting,
      error: errors[0] ?? null,
    };
  };
  const tell = tellCommand(folder);
  const stamped = (value) => `${JSON.stringify({ time: new Date(now()).toISOString(), ...value })}\n`;

  // Before anything else, so that the folder can be chosen in the app and says what it waits for.
  await attempt(() => (pickerWaiting = frontend.placePicker(live, appRunning)));
  await attempt(() => {
    const full = !(now() - state.fullCheck < FULL_CHECK_MS) || now() < state.fullCheck;
    const problems = frontend.heal(live, full);
    if (full) state.fullCheck = now();
    if (problems.length > 0) console.error(printable(problems.join("; ")));
  });
  const tidy = async () => {
    // Read again: the app may have been updated during the transfer and have opened a build replaced by it.
    // Without an answer, for one while the app is being installed, the last known version counts.
    await attempt(() => installedVersion(exe, state, readVersion));
    await attempt(() => {
      const { installed, previous, offered } = state;
      state.unknown = frontend.prune(live, installed, { previous, offered, appRunning }).unknown.slice(0, 20).map(printable);
      for (const name of fs.readdirSync(work)) if (frontend.TEMPORARY.test(name)) fs.rmSync(join(work, name));
    });
  };
  await tidy();

  const sent = status();
  const answer = await attempt(() =>
    remote(connect, `${tell} && cd '${folder}' && for f in */${SEAL}; do [ ! -f "$f" ] || sha256sum "$f"; done`, {
      input: stamped(sent),
      read: readText(100_000),
    }),
  );
  const fetched = [];
  if (answer !== undefined) {
    const offered = new Map();
    for (const line of answer.split("\n")) {
      const [, hash, version] = /^([0-9a-f]{64}) [ *](.+)\/t3-build\.json$/.exec(line) ?? [];
      if (!isVersion(version)) continue;
      // One impossible version must not stand in the way of the real newest.
      await attempt(() => (frontend.requirePlausible(version), offered.set(version, hash)));
    }
    state.offered = [...offered.keys()];
    // The same version is built again after a change to our own code; its list then has another hash.
    const outdated = (version) => offered.has(version) && offered.get(version) !== sent.lists[version];
    const wanted = new Set();
    if (outdated(state.installed)) wanted.add(state.installed);
    const newest = [...offered.keys()].toSorted(newestFirst)[0];
    // One older than the installed app is of no use to it. The newest offered one is always among those that prune keeps.
    if (newest && outdated(newest) && (!isVersion(state.installed) || newestFirst(newest, state.installed) < 0)) wanted.add(newest);
    for (const version of wanted) {
      const done = await attempt(() => fetchBuild({ connect, folder, live, work, version, reserve, appRunning }));
      if (done) fetched.push(done);
    }
    if (fetched.length > 0) await tidy();
    if (state.installed && !status().installedReady && errors.length === 0)
      errors.push(`no build for the installed version ${state.installed}`);
    const final = status();
    if (JSON.stringify(final) !== JSON.stringify(sent))
      await attempt(() => remote(connect, tell, { input: stamped(final), read: readText(1000) }));
  }
  Object.assign(state, { time: new Date(now()).toISOString(), status: status() });
  writeWhole(statePath, JSON.stringify(state));
  return { ...status(), fetched };
}

/** Runs `work` and notes how it ended next to this script, but only where the installer has put it. */
async function noted(work) {
  const note = ({ installed = null, installedReady = false, pickerWaiting = false, error = null }) => {
    if (!fs.existsSync(join(import.meta.dirname, ".t3-frontend"))) return;
    const path = join(import.meta.dirname, "last-run.json");
    const time = new Date().toISOString();
    try {
      writeWhole(path, JSON.stringify({ time, installed, installedReady, pickerWaiting, error }));
    } catch {
      fs.rmSync(path, { force: true }); // on a full disk: no record is better than an old one that says all is well
    }
  };
  try {
    const result = await work();
    if (result) note(result);
    return result;
  } catch (error) {
    note({ error: printable(error.message ?? error).slice(0, 300) });
    throw error;
  }
}

if (import.meta.main)
  await frontend.main(async () => {
    const [host, folder, live, exe] = process.argv.slice(2);
    if (!exe) throw new Error("use: pull.mjs <ssh host> <remote folder> <frontend folder> <app exe>");
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
    const result = await noted(async () => {
      if (!(await frontend.alone(live))) return undefined; // the run going on does the work, and notes it
      return pull({ connect: sshTo(host), folder, live, exe });
    });
    if (result?.error) throw new Error(result.error);
    return result?.fetched ?? [];
  });
