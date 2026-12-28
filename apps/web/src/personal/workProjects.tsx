// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import {
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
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
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { readEnvironmentScope } from "../state/session";
import { terminalEnvironment } from "../state/terminal";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  type Branch,
  factsOf,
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
const PLAY_TERMINAL = "play-latest";
const SEARCH_LIMIT = 25;
const SEARCH_MS = 10_000;
const KEEP_FOUND_MS = 10 * 60_000;
const PARTS_SHOWN = 6;

type ThreadOf = (branch: string, pull?: number | null) => EnvironmentThreadShell | null;

/** The threads whose messages name each of these branches, best first. Asked one at a time, while the list is open. */
const mentionsAtom = Atom.family((key: string) =>
  Atom.make<ReadonlyMap<string, ReadonlyArray<string>>>((get) => {
    const { environmentId, projectId, names } = JSON.parse(key) as {
      environmentId: EnvironmentProject["environmentId"];
      projectId: string;
      names: ReadonlyArray<string>;
    };
    const stop = new AbortController();
    get.addFinalizer(() => stop.abort());
    const ask = async () => {
      let found: ReadonlyMap<string, ReadonlyArray<string>> = new Map();
      for (const name of names) {
        const answer = await executeAtomQuery(
          appAtomRegistry,
          orchestrationEnvironment.threadSearch({
            environmentId,
            input: { query: name, limit: SEARCH_LIMIT },
          }),
          {
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(SEARCH_MS)]),
            reportFailure: false,
            reportDefect: false,
          },
        );
        if (stop.signal.aborted) return;
        const threads =
          answer._tag === "Success"
            ? answer.value.matches
                .filter((match) => match.projectId === projectId && mentions(match.snippet, name))
                .map((match) => match.threadId)
            : [];
        found = new Map(found).set(name, threads);
        get.setSelf(found);
      }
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
  const parts = project.playtest?.parts ?? [];
  const { active, rest } = sortBranches(project.branches);
  const unknown = Array.from(
    new Set([
      ...active
        .filter((branch) => !knownThread(branch.name, branch.pull?.number ?? null, threads))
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
  const threadOf: ThreadOf = (name, pull = null) => {
    const known = knownThread(name, pull, threads);
    if (known) return known;
    for (const id of found.get(name) ?? []) {
      const thread = threads.find((one) => one.id === id);
      if (thread) return thread;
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
      const thread = threadOf(branch.name, branch.pull?.number ?? null);
      const searched = home === undefined || found.has(branch.name);
      return { branch, thread, status: statusOf(branch, thread, searched, now) };
    })
    .toSorted((a, b) => a.status.rank - b.status.rank || b.branch.when - a.branch.when);
  const partRow = (part: Part) => (
    <PlaytestPart
      cwd={project.folder}
      key={part.title}
      onFeedback={giveFeedback}
      onOpen={openThread}
      part={part}
      thread={part.branch ? threadOf(ownBranch(part.branch)) : null}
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
            "Reading the branches…"
          ) : (
            <>
              Read <RelativeTime timestamp={project.seen} />
            </>
          )}
        </span>
        {project.seen !== null && isOld(project, now) ? (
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
        {rows.map(({ branch, thread, status }) => (
          <BranchRow
            branch={branch}
            key={branch.name}
            onOpen={openThread}
            playtest={playtestState(branch, parts)}
            status={status}
            thread={thread}
          />
        ))}
      </Group>
      <Rest finished={project.finished} rest={rest} />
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
  const [starting, setStarting] = useState(false);
  const script = home.scripts.find(({ id }) => id === PLAY_ACTION);
  // A terminal always belongs to a thread.
  const thread = threads.toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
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
    setStarting(false);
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
      disabled={starting || !readEnvironmentScope(home.environmentId, AuthTerminalOperateScope)}
      onClick={() => void play()}
      size="sm"
    >
      <PlayIcon />
      Play latest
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
  thread,
  cwd,
  onOpen,
  onFeedback,
}: {
  part: Part;
  thread: EnvironmentThreadShell | null;
  cwd: string;
  onOpen: (thread: EnvironmentThreadShell) => void;
  onFeedback: (thread: EnvironmentThreadShell, line: string) => void;
}) {
  const { line, body } = splitPart(part);
  return (
    <Collapsible render={<li />}>
      <CollapsibleTrigger className="group flex w-full items-start gap-2 px-3 py-2.5 text-start text-sm">
        <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90" />
        <span className="line-clamp-2 min-w-0 flex-1" dir="auto">
          {line}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-3 ps-9 pe-3 pb-3">
          <ChatMarkdown cwd={cwd} text={body} />
          <div className="flex flex-wrap items-center gap-2">
            {thread ? (
              <>
                <Button onClick={() => onFeedback(thread, line)} size="sm" variant="outline">
                  <MessageSquareIcon />
                  Give feedback
                </Button>
                <Button onClick={() => onOpen(thread)} size="sm" variant="ghost">
                  Open thread
                </Button>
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

function BranchRow({
  branch,
  thread,
  playtest,
  status,
  onOpen,
}: {
  branch: Branch;
  thread: EnvironmentThreadShell | null;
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
      {thread ? (
        <button
          className="w-fit max-w-full truncate text-start hover:underline"
          dir={textDirection(thread.title)}
          onClick={() => onOpen(thread)}
          type="button"
        >
          {thread.title}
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
        {facts.length > 0 ? (
          <span className="text-warning-foreground">{facts.join(", ")}</span>
        ) : null}
      </div>
    </li>
  );
}

function Rest({ finished, rest }: Pick<Project, "finished"> & { rest: ReadonlyArray<Branch> }) {
  if (finished.length === 0 && rest.length === 0) return null;
  const said = [
    ...(finished.length > 0 ? [`${finished.length} finished, can be removed`] : []),
    ...(rest.length > 0
      ? [`${rest.length} more ${rest.length === 1 ? "branch" : "branches"}`]
      : []),
  ].join(" · ");
  return (
    <Collapsible>
      <FoldLine>{said}</FoldLine>
      <CollapsiblePanel>
        <ul className="flex flex-col gap-1 ps-6 pt-2 text-muted-foreground text-xs">
          {finished.map(({ folder, branch }) => (
            <li className="truncate" dir="ltr" key={folder}>
              <span className="font-mono">{branch || "no branch"}</span> finished, in {folder}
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
