// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { ChevronRightIcon, MessageSquareIcon, PlayIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import ChatMarkdown from "../components/ChatMarkdown";
import { RelativeTime } from "../components/RelativeTime";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readComposerDraftPrompt, useComposerDraftStore } from "../composerDraftStore";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { environmentThreadShells } from "../state/threads";
import { terminalEnvironment } from "../state/terminal";
import { useKnownTerminalSessions } from "../state/terminalSessions";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { threadWork } from "./work";
import {
  type Branch,
  factsOf,
  freeFolders,
  isOld,
  knownThread,
  mentions,
  ownBranch,
  type Part,
  playtestState,
  type Project,
  samePlace,
  sortBranches,
  splitPart,
  statusOf,
} from "./workView.logic";

const PLAY_ACTION = "play-latest";
const PLAY_AGAIN_MS = 5_000;
const PLAY_TERMINAL = "play-latest";
const SEARCH_LIMIT = 25;
const SEARCH_AGAIN_MS = 20_000;
const SEARCH_MS = 10_000;
const KEEP_FOUND_MS = 10 * 60_000;
const PARTS_SHOWN = 6;

/** `guessed`: T3 doesn't tie the thread to the branch, but its messages name it. */
type Owner = { readonly thread: EnvironmentThreadShell; readonly guessed: boolean };

/** The threads whose messages name each of these branches, best first. Asked one at a time, while the list is open. */
const mentionsAtom = Atom.family((key: string) =>
  Atom.make<ReadonlyMap<string, ReadonlyArray<string>>>((get) => {
    const { environmentId, projectId, names } = JSON.parse(key) as {
      environmentId: EnvironmentProject["environmentId"];
      projectId: EnvironmentProject["id"];
      names: ReadonlyArray<string>;
    };
    const stop = new AbortController();
    let again: ReturnType<typeof setTimeout> | undefined;
    get.addFinalizer(() => {
      stop.abort();
      clearTimeout(again);
    });
    let found: ReadonlyMap<string, ReadonlyArray<string>> = new Map();
    const ask = async () => {
      for (const name of names) {
        if (found.has(name)) continue;
        const answer = await executeAtomQuery(
          appAtomRegistry,
          orchestrationEnvironment.threadSearch({
            environmentId,
            input: { query: name, limit: SEARCH_LIMIT, projectIds: [projectId] },
          }),
          {
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(SEARCH_MS)]),
            reportFailure: false,
            reportDefect: false,
          },
        );
        if (stop.signal.aborted) return;
        // No answer is not the same as no thread.
        if (answer._tag !== "Success") continue;
        const threads = answer.value.matches
          .filter((match) => match.projectId === projectId && mentions(match.snippet, name))
          .map((match) => match.threadId);
        found = new Map(found).set(name, threads);
        get.setSelf(found);
      }
      if (found.size < names.length) again = setTimeout(() => void ask(), SEARCH_AGAIN_MS);
    };
    void ask();
    return new Map();
  }).pipe(Atom.setIdleTTL(KEEP_FOUND_MS)),
);
const NO_MENTIONS = Atom.make<ReadonlyMap<string, ReadonlyArray<string>>>(new Map());

export default function WorkProjects({
  projects,
  onLeave,
}: {
  projects: ReadonlyArray<Project>;
  onLeave: () => void;
}) {
  return (
    <div className="flex flex-col gap-10">
      {projects.map((project) => (
        <WorkProject key={project.name} onLeave={onLeave} project={project} />
      ))}
    </div>
  );
}

function WorkProject({ project, onLeave }: { project: Project; onLeave: () => void }) {
  const navigate = useNavigate();
  // Made anew each time the list opens.
  const [now] = useState(() => Date.now());
  const home = useProjects().find((one) => samePlace(one.workspaceRoot, project.folder));
  const threads = useVisibleThreadShells().filter(
    (thread) =>
      home !== undefined &&
      thread.environmentId === home.environmentId &&
      thread.projectId === home.id &&
      thread.archivedAt === null,
  );
  // Every thread counts here, also in other projects and those a filter hides.
  const everyThread = useAtomValue(environmentThreadShells.threadShellsAtom).filter(
    (thread) => thread.archivedAt === null,
  );
  const parts = project.playtest?.parts ?? [];
  // Files that are the same in several folders can't get lost with one of them.
  const isCopy = (one: Project["unsaved"][number]) => one.common && one.commits === 0;
  const unsaved = project.unsaved.filter((one) => !isCopy(one));
  const { active, rest } = sortBranches(project.branches, (branch) => {
    const thread = knownThread(branch.name, branch.pull, threads);
    return thread !== null && threadWork(thread.source) !== null;
  });
  const unknown = Array.from(
    new Set([
      ...active
        .filter((branch) => !knownThread(branch.name, branch.pull, threads))
        .map(({ name }) => name),
      ...parts.flatMap(({ branch }) =>
        branch && !knownThread(ownBranch(branch), null, threads) ? [ownBranch(branch)] : [],
      ),
    ]),
  ).toSorted();
  const found = useAtomValue(
    home && unknown.length > 0
      ? mentionsAtom(
          JSON.stringify({ environmentId: home.environmentId, projectId: home.id, names: unknown }),
        )
      : NO_MENTIONS,
  );
  const ownerOf = (name: string, pull: Branch["pull"] = null): Owner | null => {
    const known = knownThread(name, pull, threads);
    if (known) return { thread: known, guessed: false };
    for (const id of found.get(name) ?? []) {
      const thread = threads.find((one) => one.id === id);
      if (thread) return { thread, guessed: true };
    }
    return null;
  };
  const openThread = (thread: EnvironmentThreadShell) => {
    onLeave();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };
  const giveFeedback = (thread: EnvironmentThreadShell, line: string) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // What the user already wrote there stays.
    if (!readComposerDraftPrompt(ref)) {
      useComposerDraftStore.getState().setPrompt(ref, `I played “${line}”: `);
    }
    openThread(thread);
  };

  const rows = active
    .map((branch) => {
      const owner = ownerOf(branch.name, branch.pull);
      const searched = home === undefined || found.has(branch.name);
      return { branch, owner, status: statusOf(branch, owner?.thread ?? null, searched, now) };
    })
    .toSorted((a, b) => a.status.rank - b.status.rank || b.branch.when - a.branch.when);
  const partRow = (part: Part) => (
    <PlaytestPart
      cwd={project.folder}
      key={part.title}
      onFeedback={giveFeedback}
      onOpen={openThread}
      part={part}
      owner={part.branch ? ownerOf(ownBranch(part.branch)) : null}
    />
  );

  return (
    <section aria-label={project.name} className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="font-semibold text-base" dir="auto">
          {project.name}
        </h2>
        <span className="text-muted-foreground text-xs">
          {project.seen === null ? (
            "The branches could not be read. It tries again by itself."
          ) : (
            <>
              Read <RelativeTime timestamp={project.seen} />
            </>
          )}
        </span>
        {project.seen !== null && (project.failed || isOld(project, now)) ? (
          <Badge variant="warning">Out of date</Badge>
        ) : null}
        {home ? <PlayButton home={home} threads={threads} /> : null}
      </header>
      {project.notes.map((note) => (
        <p className="text-muted-foreground text-sm" key={note}>
          {note}
        </p>
      ))}

      {project.playtest ? (
        <Group count={parts.length} title="New to play">
          {parts.slice(0, PARTS_SHOWN).map(partRow)}
          {parts.length > PARTS_SHOWN ? (
            <Collapsible render={<li />}>
              <FoldLine className="px-3 py-2.5">{parts.length - PARTS_SHOWN} older</FoldLine>
              <CollapsiblePanel>
                <ul className="divide-y border-t">{parts.slice(PARTS_SHOWN).map(partRow)}</ul>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
          {project.playtest.leftOut.map(({ branch, why }) => (
            <li className="px-3 py-2 text-muted-foreground text-sm" key={branch}>
              <span className="font-mono text-xs">{branch}</span> stays out: {why}
            </li>
          ))}
        </Group>
      ) : null}

      <Group count={active.length} title="Branches">
        {rows.map(({ branch, owner, status }) => (
          <BranchRow
            branch={branch}
            key={branch.name}
            onOpen={openThread}
            playtest={playtestState(branch, parts)}
            status={status}
            owner={owner}
          />
        ))}
      </Group>
      {unsaved.length > 0 ? (
        <Group count={unsaved.length} title="Folders with unsaved work and no branch above">
          {unsaved.map(({ folder, changed, commits }) => (
            <li className="flex flex-col gap-1 px-3 py-2.5 text-sm" key={folder}>
              <span className="truncate" dir="ltr">
                {folder}
              </span>
              <span className="text-warning-foreground text-xs">
                {factsOf({ clash: false, changed, common: false, notPushed: commits }).join(", ")}
              </span>
            </li>
          ))}
        </Group>
      ) : null}
      <Rest
        finished={freeFolders(project.finished, everyThread)}
        copies={project.unsaved.filter(isCopy)}
        old={project.old}
        rest={rest}
        sure={home !== undefined && !project.failed && !isOld(project, now)}
      />
    </section>
  );
}

function PlayButton({
  home,
  threads,
}: {
  home: EnvironmentProject;
  threads: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const write = useAtomCommand(terminalEnvironment.write, "terminal write");
  const settings = useEnvironmentSettings(home.environmentId);
  const allowed = useAtomValue(terminalEnvironment.write.permissionAtom(home.environmentId));
  const [starting, setStarting] = useState(false);
  const script = resolveProjectScripts(settings, home).find(({ id }) => id === PLAY_ACTION);
  // A terminal always belongs to a thread.
  const thread = threads.toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  // In any thread: the newest one changes, and the command must not be typed into a running program.
  const sessions = useKnownTerminalSessions({
    environmentId: home.environmentId,
    threadId: null,
  });
  const running = sessions?.some(
    ({ target, state }) =>
      target.terminalId === PLAY_TERMINAL &&
      state.hasRunningSubprocess &&
      threads.some(({ id }) => id === target.threadId),
  );
  if (!script || !thread) return null;
  const play = async () => {
    setStarting(true);
    const target = { threadId: thread.id, terminalId: PLAY_TERMINAL };
    const { environmentId } = home;
    const opened = await openTerminal({
      environmentId,
      input: {
        ...target,
        cwd: home.workspaceRoot,
        env: projectScriptRuntimeEnv({ project: { cwd: home.workspaceRoot }, worktreePath: null }),
      },
    });
    const written =
      opened._tag === "Success"
        ? await write({
            environmentId,
            input: { ...target, data: projectScriptTerminalInput(script.command) },
          })
        : opened;
    // The server takes a moment to notice what runs in a terminal.
    setTimeout(() => setStarting(false), PLAY_AGAIN_MS);
    toastManager.add(
      stackedThreadToast(
        written._tag === "Success"
          ? {
              type: "info",
              title: "Starting the playtest",
              description: `If no window opens, look in the terminal “${PLAY_TERMINAL}” of “${thread.title}”.`,
            }
          : { type: "error", title: "The playtest could not be started" },
      ),
    );
  };
  return (
    <Button
      className="ms-auto"
      disabled={starting || sessions === null || running === true || !allowed}
      onClick={() => void play()}
      size="sm"
    >
      <PlayIcon />
      {running ? "Still running" : "Play latest"}
    </Button>
  );
}

function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="font-medium text-muted-foreground text-xs">
        {title} ({count})
      </h3>
      {count === 0 ? <p className="text-muted-foreground text-sm">Nothing right now.</p> : null}
      <ul className="divide-y rounded-lg border empty:hidden">{children}</ul>
    </div>
  );
}

function FoldLine({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <CollapsibleTrigger
      className={cn(
        "group flex w-full items-center gap-2 text-start text-muted-foreground text-sm",
        className,
      )}
    >
      <ChevronRightIcon className="size-4 shrink-0 group-data-panel-open:rotate-90" />
      {children}
    </CollapsibleTrigger>
  );
}

function PlaytestPart({
  part,
  owner,
  cwd,
  onOpen,
  onFeedback,
}: {
  part: Part;
  owner: Owner | null;
  cwd: string;
  onOpen: (thread: EnvironmentThreadShell) => void;
  onFeedback: (thread: EnvironmentThreadShell, line: string) => void;
}) {
  const { line, body } = splitPart(part);
  return (
    <Collapsible render={<li />}>
      <CollapsibleTrigger className="group flex w-full items-start gap-2 px-3 py-2.5 text-start text-sm">
        <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90" />
        <span
          className="line-clamp-2 min-w-0 flex-1 group-data-panel-open:line-clamp-none"
          dir="auto"
        >
          {line}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-3 ps-9 pe-3 pb-3">
          <ChatMarkdown cwd={cwd} text={body} />
          <div className="flex flex-wrap items-center gap-2">
            {owner ? (
              <>
                <Button onClick={() => onFeedback(owner.thread, line)} size="sm" variant="outline">
                  <MessageSquareIcon />
                  Give feedback
                </Button>
                <Button onClick={() => onOpen(owner.thread)} size="sm" variant="ghost">
                  Open thread
                </Button>
                <OwnerName owner={owner} />
              </>
            ) : null}
            {part.branch ? (
              <span className="truncate font-mono text-muted-foreground text-xs">
                {part.branch}
              </span>
            ) : null}
          </div>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function OwnerName({ owner: { thread, guessed } }: { owner: Owner }) {
  return (
    <span className="min-w-0 truncate text-sm">
      {guessed ? <span className="text-muted-foreground">Probably: </span> : null}
      <bdi>{thread.title}</bdi>
    </span>
  );
}

function BranchRow({
  branch,
  owner,
  playtest,
  status,
  onOpen,
}: {
  branch: Branch;
  owner: Owner | null;
  playtest: ReturnType<typeof playtestState>;
  status: ReturnType<typeof statusOf>;
  onOpen: (thread: EnvironmentThreadShell) => void;
}) {
  const facts = factsOf(branch);
  return (
    <li className="flex flex-col gap-1 px-3 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <span className="min-w-0 truncate font-mono text-xs">{branch.name}</span>
        <Badge className="ms-auto shrink-0" variant={status.tone}>
          {status.label}
        </Badge>
      </div>
      {owner ? (
        <button
          className="w-fit max-w-full truncate text-start hover:underline"
          dir={textDirection(owner.thread.title)}
          onClick={() => onOpen(owner.thread)}
          type="button"
        >
          <OwnerName owner={owner} />
        </button>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
        <span>
          <RelativeTime timestamp={new Date(branch.when * 1000).toISOString()} />
        </span>
        {branch.pull ? (
          <a className="hover:underline" href={branch.pull.url} rel="noreferrer" target="_blank">
            {branch.pull.draft ? "Draft " : ""}PR #{branch.pull.number}
          </a>
        ) : null}
        {playtest === "in" ? <span>In the playtest</span> : null}
        {playtest === "older" ? <span>Older version in the playtest</span> : null}
        {branch.common && branch.changed ? (
          <span>{branch.changed} files not committed, the same as in other folders</span>
        ) : null}
        {facts.length > 0 ? (
          <span className="text-warning-foreground">{facts.join(", ")}</span>
        ) : null}
      </div>
    </li>
  );
}

function Rest({
  finished,
  old,
  copies,
  rest,
  sure,
}: Pick<Project, "finished" | "old"> & {
  rest: ReadonlyArray<Branch>;
  copies: Project["unsaved"];
  /** Whether the list is new enough, and its threads known, to call a folder removable. */
  sure: boolean;
}) {
  const clean = sure
    ? finished.filter(({ changed, ignored }) => changed === 0 && ignored?.length === 0).length
    : 0;
  const said = [
    ...(clean > 0 ? [`${clean} finished, can be removed`] : []),
    ...(finished.length > clean ? [`${finished.length - clean} finished, look first`] : []),
    ...(copies.length > 0 ? [`${copies.length} in use or new`] : []),
    ...(rest.length > 0
      ? [`${rest.length} more ${rest.length === 1 ? "branch" : "branches"}`]
      : []),
    ...(old > 0 ? [`${old} untouched for two weeks`] : []),
  ].join(" · ");
  if (said === "") return null;
  return (
    <Collapsible>
      <FoldLine>{said}</FoldLine>
      <CollapsiblePanel>
        <ul className="flex flex-col gap-1 ps-6 pt-2 text-muted-foreground text-xs">
          {finished.map(({ folder, branch, changed, ignored }) => (
            <li className="wrap-anywhere" dir="ltr" key={folder}>
              <span className="font-mono">{branch || "no branch"}</span> finished, in {folder}
              {changed > 0 ? `. ${changed} files not committed, the same as in other folders` : ""}
              {ignored === null ? ". Ignored files could not be read" : ""}
              {ignored && ignored.length > 0 ? `. Git ignores: ${ignored.join(", ")}` : ""}
            </li>
          ))}
          {copies.map(({ folder, changed }) => (
            <li className="wrap-anywhere" dir="ltr" key={folder}>
              {folder}, {changed} files not committed, the same as in other folders
            </li>
          ))}
          {rest.map((branch) => (
            <li className="truncate" dir="ltr" key={branch.name}>
              <span className="font-mono">{branch.name}</span>{" "}
              {branch.combined
                ? "combined for the playtest"
                : branch.partOf
                  ? `is part of ${branch.partOf}`
                  : "only on GitHub"}
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}
