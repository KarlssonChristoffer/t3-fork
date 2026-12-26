// node --test personal/pc/
// Runs the real remote command in a local bash, on an inbox and results that the test made.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { look, machine, parseMachines, remoteCommand } from "./countersign.mjs";

const root = fs.mkdtempSync(join(tmpdir(), "t3-countersign-"));
const open = [];
after(() => {
  for (const one of open) one.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const bash = process.platform === "win32" ? join(process.env.ProgramFiles, "Git/bin/bash.exe") : "bash";
const stamp = (minute) => `20260601-12${String(minute).padStart(2, "0")}00`;

function pretend(name) {
  const home = join(root, name).replaceAll("\\", "/");
  for (const folder of ["inbox", "results"]) fs.mkdirSync(join(home, folder), { recursive: true });
  const one = machine(name, [bash, ["-c", `echo login >> '${home}/logins'; ${remoteCommand(home)}`]]);
  open.push(one);
  return Object.assign(one, {
    handOver: (job, minute) => {
      const time = new Date(2026, 5, 1, 12, minute);
      fs.mkdirSync(join(home, "inbox", job), { recursive: true });
      fs.utimesSync(join(home, "inbox", job), time, time);
    },
    answer: (job, minute, output = "") =>
      fs.writeFileSync(join(home, "results", `${stamp(minute)}-${job}.txt`), `job: ${job}\n${output}`),
    breakIt: () => fs.renameSync(join(home, "results"), join(home, "gone")),
    repair: () => fs.renameSync(join(home, "gone"), join(home, "results")),
    logins: () => fs.readFileSync(join(home, "logins"), "utf8").trim().split("\n").length,
  });
}

test("a job waits until it is answered, over one connection", async () => {
  const one = pretend("answered");
  assert.equal(await one.ask(), 0);
  one.handOver("fix", 10);
  one.handOver("share-fix", 11);
  one.handOver(".fix.Xa1b2c", 11);
  assert.equal(await one.ask(), 2);
  one.answer("share-fix", 12, "job: fix\ndone 20990101-000000-fix.txt\n");
  assert.equal(await one.ask(), 1);
  one.answer("fix", 13);
  assert.equal(await one.ask(), 0);
  one.handOver("fix", 14);
  assert.equal(await one.ask(), 1, "the same name again, after the answer");
  assert.equal(one.logins(), 1);
});

test("no answer is not the same as no jobs, and a lost connection comes back", async () => {
  const one = pretend("broken");
  one.handOver("fix", 10);
  one.breakIt();
  assert.equal(await one.ask(), null);
  one.repair();
  assert.equal(await one.ask(), 1);
  one.close();
  assert.equal(await one.ask(), 1);
  assert.equal(one.logins(), 2);
});

test("a silent machine keeps its last number and time, and holds nobody up", async () => {
  const [one, other] = [pretend("one"), pretend("other")];
  const folder = join(root, "live");
  fs.mkdirSync(folder);
  const read = () => JSON.parse(fs.readFileSync(join(folder, "countersign.json"), "utf8")).machines;
  const silent = machine("silent", [bash, ["-c", "cat > /dev/null"]], 300);
  open.push(silent);
  one.handOver("fix", 10);
  await look([one, other, silent], folder, () => 0);
  const start = "1970-01-01T00:00:00.000Z";
  assert.deepEqual(read(), [
    { name: "one", waiting: 1, seen: start },
    { name: "other", waiting: 0, seen: start },
    { name: "silent", waiting: null, seen: null },
  ]);
  one.breakIt();
  await look([one, other], folder, () => 60_000);
  assert.deepEqual(read(), [
    { name: "one", waiting: 1, seen: start },
    { name: "other", waiting: 0, seen: "1970-01-01T00:01:00.000Z" },
  ]);
});

test("the program that ssh starts can't be missing without a word", async () => {
  const gone = machine("gone", [join(root, "no-such-program"), []]);
  assert.equal(await gone.ask(), null);
});

test("only plain names and hosts are taken", () => {
  assert.deepEqual(parseMachines(["Pi=clanker", "a=me@b.c"]), [["Pi", "clanker"], ["a", "me@b.c"]]);
  for (const odd of [[], ["Pi"], ["Pi=-oProxyCommand=x"], ["Pi=a b"], ["a=b", "c"]]) assert.throws(() => parseMachines(odd));
});
