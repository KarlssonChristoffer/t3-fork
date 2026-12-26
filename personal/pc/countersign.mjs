// Counts the admin jobs that wait for the user's yes or no, and leaves the numbers where the app's window can read them.
//   node countersign.mjs <frontend folder> <name>=<ssh host> [<name>=<ssh host> ...]
// The file is <frontend folder>/countersign.json: { machines: [{ name, waiting, seen }] }. `waiting` is what the machine last
// said and `seen` when; both are null before its first answer. An old `seen` means that it, or this program, is out of reach.
//
// The ssh hosts are the agents' ordinary login, never the admin user's: that key asks the user in 1Password.
// The ordinary login can't read which jobs are answered, so `review` there lists those too. But every answer leaves a
// readable result with the job's fingerprint, the first 16 letters of its seal. A job counts until its result is there.
//
// One connection for each machine stays open and is asked again and again, as every login is a line in that machine's log.
// Ends by itself when this file is changed or removed.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { sshTo } from "./pull.mjs";
import { printable, writeWhole } from "./t3-frontend.mjs";

const ROUND_MS = 30_000;
const ANSWER_MS = 25_000; // `review` gives itself up to 12 seconds for its list
const MAX_ANSWER = 5_000_000;
const RESULTS = "/var/lib/handover/results";

/** Answers each line it is sent, and ends with the connection. */
export const remoteCommand = (results = RESULTS) =>
  `while read -r _; do review --list 80 24 </dev/null 2>/dev/null || echo; ` +
  `cat '${results}'/*.txt 2>/dev/null | grep -a '^fingerprint: ' | cut -c1-29; echo end || exit; done`;

/** How many jobs wait, from one answer: the list in one line of JSON, then the fingerprints of the answered ones. */
export function countWaiting([list, ...results]) {
  const { jobs, refused = [], later = [] } = JSON.parse(list);
  if (![jobs, refused, later].every(Array.isArray)) throw new Error("not a list of jobs");
  const answered = new Set(results.map((line) => line.slice("fingerprint: ".length)));
  const open = jobs.filter(({ seal }) => {
    if (!/^[0-9a-f]{64}$/.test(seal)) throw new Error("a job without a seal");
    return !answered.has(seal.slice(0, 16));
  });
  // Jobs that can't be shown need a look too; `review` counts them in the line it prints at login.
  return open.length + refused.length + later.length;
}

/** A machine whose `ask` gives the number of waiting jobs, or null. It connects again when the last connection broke. */
export function machine(name, [file, args], answerMs = ANSWER_MS) {
  let child;
  let settle = () => {};
  const drop = () => {
    child?.kill();
    child = undefined;
    settle(null);
  };
  const connect = () => {
    const mine = spawn(file, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    child = mine;
    const ended = () => {
      if (child === mine) drop();
    };
    mine.once("error", ended);
    mine.once("close", ended);
    mine.stdin.on("error", ended);
    let lines = [];
    let size = 0;
    mine.stdout.on("data", (chunk) => {
      if ((size += chunk.length) > MAX_ANSWER) ended();
    });
    createInterface({ input: mine.stdout }).on("line", (line) => {
      if (child !== mine) return;
      if (line !== "end") return void lines.push(line);
      const answer = lines;
      lines = [];
      size = 0;
      try {
        settle(countWaiting(answer));
      } catch {
        settle(null);
      }
    });
  };
  return {
    name,
    async ask() {
      if (!child) connect();
      const timer = setTimeout(drop, answerMs);
      const answer = new Promise((done) => (settle = done));
      child.stdin.write("\n");
      try {
        return await answer;
      } finally {
        clearTimeout(timer);
      }
    },
    close: drop,
  };
}

/** One round: asks all machines at the same time and writes the last that each of them said. */
export async function look(machines, folder, now = Date.now) {
  await Promise.all(
    machines.map(async (one) => {
      const waiting = await one.ask();
      if (waiting !== null) one.last = { waiting, seen: new Date(now()).toISOString() };
    }),
  );
  const said = machines.map(({ name, last }) => ({ name, waiting: null, seen: null, ...last }));
  writeWhole(join(folder, "countersign.json"), `${JSON.stringify({ machines: said })}\n`);
}

export function parseMachines(words) {
  const found = words.map((word) => /^([A-Za-z0-9][\w.-]{0,30})=([A-Za-z0-9][\w.@-]*)$/.exec(word)?.slice(1));
  if (found.length === 0 || found.includes(undefined)) throw new Error("use: countersign.mjs <frontend folder> <name>=<ssh host> ...");
  return found;
}

async function main([folder, ...words]) {
  const machines = parseMachines(words).map(([name, host]) => machine(name, sshTo(host)(remoteCommand())));
  if (!fs.existsSync(join(folder, ".t3-frontend"))) throw new Error(`${folder} is not the frontend folder`);
  const self = fileURLToPath(import.meta.url);
  const version = () => fs.statSync(self, { throwIfNoEntry: false })?.mtimeMs;
  const started = version();
  while (version() === started) {
    const next = Date.now() + ROUND_MS;
    try {
      await look(machines, folder);
    } catch (error) {
      console.error(printable(error.message)); // a full disk, for one: the next round may do better
    }
    await new Promise((done) => setTimeout(done, next - Date.now()));
  }
  for (const one of machines) one.close();
  // Uninstalled: old numbers would look like machines out of reach.
  if (version() === undefined) fs.rmSync(join(folder, "countersign.json"), { force: true });
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(printable(error.message));
    process.exitCode = 1;
  });
