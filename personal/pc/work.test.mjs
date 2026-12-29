// node --test personal/pc/
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { look, parsePlaytest, parseProjects, remember } from "./work.mjs";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-work-"));
NodeTest.after(() => NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const written = () =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, "work.json"), "utf8")).projects;

const NOTES = `# Play this

Start: \`X:\\game\\play.cmd\`.

## New

### \`rain/all\`

It rains.

- **Try:** a storm

### Older things

From before.

## Known to be wrong

- Flashing

## Left out

- \`main\` stays out: clashes in a.c
`;

NodeTest.test("the playtest's list is read, whatever the line endings", () => {
  const read = parsePlaytest(NOTES);
  NodeAssert.deepEqual(read, {
    parts: [
      { branch: "rain/all", title: "`rain/all`", text: "It rains.\n\n- **Try:** a storm" },
      { branch: null, title: "Older things", text: "From before." },
    ],
    leftOut: [{ branch: "main", why: "clashes in a.c" }],
  });
  NodeAssert.deepEqual(parsePlaytest(NOTES.replaceAll("\n", "\r\n")), read);
  NodeAssert.deepEqual(parsePlaytest("# Something else\n"), { parts: [], leftOut: [] });
});

NodeTest.test(
  "branches are read every ten minutes, the playtest each round, and a failure keeps what was known",
  async () => {
    const game = NodePath.join(root, "game");
    NodeFS.mkdirSync(game);
    NodeFS.writeFileSync(NodePath.join(game, "PLAYTEST.md"), NOTES);
    const projects = parseProjects([`Game=${game}`]);
    let reads = 0;
    let broken = false;
    const read = async (folder) => {
      reads++;
      if (broken) throw new Error("no git");
      return {
        folder,
        playtest: game,
        branches: [{ name: "rain/all" }],
        finished: [],
        worktrees: 1,
        old: 0,
        notes: [],
      };
    };
    const at = Date.parse("2026-06-01T12:00:00Z");
    await look(projects, root, read, () => at);
    NodeFS.writeFileSync(NodePath.join(game, "PLAYTEST.md"), NOTES.replace("rain/all", "snow/all"));
    await look(projects, root, read, () => at + 30_000);
    NodeAssert.equal(reads, 1);
    NodeAssert.equal(written()[0].playtest.parts[0].branch, "snow/all");
    broken = true;
    await look(projects, root, read, () => at + 600_000);
    NodeAssert.equal(reads, 2);
    NodeAssert.equal(written()[0].seen, "2026-06-01T12:00:00.000Z");
    NodeAssert.equal(written()[0].branches[0].name, "rain/all");
    NodeAssert.equal(written()[0].failed, true);
    // The computer starts again, and the first try goes wrong.
    const again = parseProjects([`Game=${game}`]);
    remember(again, root);
    await look(again, root, read, () => at + 700_000);
    NodeAssert.equal(written()[0].seen, "2026-06-01T12:00:00.000Z");
    NodeAssert.equal(written()[0].playtest.parts[0].branch, "snow/all");
    // Nothing is written by a run that another one has replaced.
    NodeFS.rmSync(NodePath.join(root, "work.json"));
    await look(
      again,
      root,
      read,
      () => at,
      () => false,
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(root, "work.json")), false);
  },
);

NodeTest.test("a project that was never read says so", async () => {
  await look(
    parseProjects(["Gone=X:\\gone"]),
    root,
    async () => Promise.reject(new Error("no")),
    () => 0,
  );
  NodeAssert.deepEqual(
    [written()[0].name, written()[0].seen, written()[0].playtest],
    ["Gone", null, null],
  );
  NodeAssert.throws(() => parseProjects(["Gone"]));
  NodeAssert.throws(() => parseProjects([]));
});
