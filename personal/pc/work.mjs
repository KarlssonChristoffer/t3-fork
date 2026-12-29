// node work.mjs <folder> <catchup.py> <name>=<project folder> ... keeps <folder>/work.json up to date, for the app to read.
// Not in the frontend folder: T3's server gives those files to anyone on the network, without a login.
// Reading the branches takes a while, so it is done every ten minutes and at low priority; the playtest list each round.
// Ends by itself when this file is changed or removed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { printable, writeWhole } from "./t3-frontend.mjs";

const ROUND_MS = 30_000;
const BRANCHES_MS = 10 * 60_000;
const ANSWER_MS = 4 * 60_000;

/** PLAYTEST.md, as devkit's playtest.py writes it: a part for each `###` under "New", and a line for each branch that stays out. */
export function parsePlaytest(text) {
  const sections = new Map();
  for (const section of text.replaceAll("\r\n", "\n").split(/^## /m).slice(1)) {
    const end = section.indexOf("\n");
    sections.set(section.slice(0, end).trim(), section.slice(end + 1));
  }
  const parts = (sections.get("New") ?? "")
    .split(/^### /m)
    .slice(1)
    .map((part) => {
      const [title, ...lines] = part.split("\n");
      return {
        branch: /^`(.+)`\s*$/.exec(title)?.[1] ?? null,
        title: title.trim(),
        text: lines.join("\n").trim(),
      };
    });
  const leftOut = Array.from(
    (sections.get("Left out") ?? "").matchAll(/^- `(.+?)` stays out: (.+)$/gm),
    ([, branch, why]) => ({ branch, why }),
  );
  return { parts, leftOut };
}

function readPlaytest(folder) {
  try {
    return parsePlaytest(NodeFS.readFileSync(NodePath.join(folder, "PLAYTEST.md"), "utf8"));
  } catch {
    return null; // no playtest here, or it is being written this moment
  }
}

export function parseProjects(words) {
  const found = words.map((word) => /^([^=]{1,40})=(.+)$/.exec(word)?.slice(1));
  if (found.length === 0 || found.includes(undefined))
    throw new Error("use: work.mjs <folder> <catchup.py> <name>=<project folder> ...");
  return found.map(([name, folder]) => ({ name, folder }));
}

/** What `catchup.py --json` says about one project. */
export async function readBranches(catchup, folder) {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "python",
    ["-I", catchup, "--json", folder],
    {
      encoding: "utf8",
      maxBuffer: 20_000_000,
      timeout: ANSWER_MS,
      windowsHide: true,
    },
  );
  const [project] = JSON.parse(stdout).projects;
  if (!project) throw new Error(`${folder} is not a git project`);
  return project;
}

/** What an earlier run left, so that a restart doesn't begin with an empty list. */
export function remember(projects, folder) {
  try {
    const { projects: known } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(folder, "work.json"), "utf8"),
    );
    for (const one of projects) {
      const last = known.find(({ name, seen }) => name === one.name && seen);
      if (last) one.last = { ...last, playtest: last.playtestFolder };
    }
  } catch {
    // the first run, or a broken file: everything is read anew
  }
}

/** One round. A project that can't be read keeps what was known, with the time of that. */
export async function look(projects, folder, read, now = Date.now, current = () => true) {
  for (const one of projects) {
    if (now() < (one.next ?? 0)) continue;
    one.next = now() + BRANCHES_MS;
    try {
      one.last = { ...(await read(one.folder)), seen: new Date(now()).toISOString() };
      one.failed = false;
    } catch (error) {
      one.failed = true;
      console.error(printable(`${one.name}: ${error.message}`));
    }
  }
  const said = projects.map(({ name, folder: root, last, failed }) => ({
    ...(last ?? {
      folder: root,
      branches: [],
      finished: [],
      unsaved: [],
      worktrees: 0,
      old: 0,
      notes: [],
      seen: null,
    }),
    name,
    failed: failed === true,
    playtestFolder: last?.playtest ?? null,
    playtest: last?.playtest ? readPlaytest(last.playtest) : null,
  }));
  // Another run may have taken over during a long read.
  if (current())
    writeWhole(NodePath.join(folder, "work.json"), `${JSON.stringify({ projects: said })}\n`);
}

async function main([folder, catchup, ...words]) {
  const projects = parseProjects(words);
  if (!NodeFS.existsSync(catchup)) throw new Error(`${catchup} is missing`);
  NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL); // what it starts gets the same
  const self = NodeURL.fileURLToPath(import.meta.url);
  const version = () => NodeFS.statSync(self, { throwIfNoEntry: false })?.mtimeMs;
  const started = version();
  remember(projects, folder);
  while (version() === started) {
    const next = Date.now() + ROUND_MS;
    try {
      await look(
        projects,
        folder,
        (project) => readBranches(catchup, project),
        Date.now,
        () => version() === started,
      );
    } catch (error) {
      console.error(printable(error.message)); // a full disk, for one: the next round may do better
    }
    await new Promise((done) => setTimeout(done, Math.max(0, next - Date.now())));
  }
  // Uninstalled: an old list would pass for the truth.
  if (version() === undefined) NodeFS.rmSync(NodePath.join(folder, "work.json"), { force: true });
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(printable(error.message));
    process.exitCode = 1;
  });
