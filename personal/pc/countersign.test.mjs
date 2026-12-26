// node --test personal/pc/
// Runs the real remote command in a local bash, with a `review` that lists what the test put there.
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
const seal = (letter) => letter.repeat(64);
const job = (letter) => ({ name: letter, seal: seal(letter), title: "A job", ago: "just now", page: "x" });

function pretend(name, answerMs) {
  const home = join(root, name).replaceAll("\\", "/");
  fs.mkdirSync(join(home, "results"), { recursive: true });
  fs.writeFileSync(join(home, "review"), `#!/bin/sh\necho login >> '${home}/asked'\ncat '${home}/list'\n`, { mode: 0o755 });
  const command = `cd '${home}'; PATH="$PWD:$PATH"; echo login >> logins; ${remoteCommand(`${home}/results`)}`;
  const one = machine(name, [bash, ["-c", command]], answerMs);
  open.push(one);
  return Object.assign(one, {
    list: (value) => fs.writeFileSync(join(home, "list"), typeof value === "string" ? value : `${JSON.stringify(value)}\n`),
    answer: (letter) => fs.writeFileSync(join(home, "results", `${letter}.txt`), `job: ${letter}\nfingerprint: ${seal(letter).slice(0, 16)}\nexit: 0\n`),
    logins: () => fs.readFileSync(join(home, "logins"), "utf8").trim().split("\n").length,
  });
}

test("a job counts until its result is there, over one connection", async () => {
  const one = pretend("answered");
  one.list({ jobs: [job("a"), job("b")], refused: [], cut: [] });
  assert.equal(await one.ask(), 2);
  one.answer("a");
  assert.equal(await one.ask(), 1);
  one.answer("b");
  assert.equal(await one.ask(), 0);
  assert.equal(one.logins(), 1);
});

test("jobs that can't be shown count too", async () => {
  const one = pretend("refused");
  one.list({ jobs: [job("a")], refused: ["b: has no title"], later: ["c"] });
  assert.equal(await one.ask(), 3);
});

test("no list is not the same as no jobs, and a lost connection comes back", async () => {
  const one = pretend("broken");
  for (const odd of ["", "review: error\n", "[]\n", `${JSON.stringify({ jobs: [{ name: "a" }] })}\n`]) {
    one.list(odd);
    assert.equal(await one.ask(), null, JSON.stringify(odd));
  }
  one.close();
  one.list({ jobs: [job("a")] });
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
  one.list({ jobs: [job("a")] });
  other.list({ jobs: [] });
  await look([one, other, silent], folder, () => 0);
  const start = "1970-01-01T00:00:00.000Z";
  assert.deepEqual(read(), [
    { name: "one", waiting: 1, seen: start },
    { name: "other", waiting: 0, seen: start },
    { name: "silent", waiting: null, seen: null },
  ]);
  one.list("");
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
