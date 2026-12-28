// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { WaypointsIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { servedFromOwnFolder } from "./buildReady";
import { playSignature, type Project, readProjects } from "./workView.logic";

const ASK_AGAIN_MS = 30_000;
const ANSWER_MS = 10_000;
const SEEN_KEY = "personal:work-seen:v1";
const Seen = Schema.Record(Schema.String, Schema.String);

const WorkProjects = lazy(() => import("./workProjects"));

/** `personal/pc/work.mjs` writes the file and nothing announces it, so it is read again and again. */
const projectsAtom = Atom.make<ReadonlyArray<Project>>((get) => {
  if (!servedFromOwnFolder()) return [];
  let stopped = false;
  let last = "";
  const ask = async () => {
    const answer = await fetch("/work.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_MS),
    }).catch(() => null);
    const text = answer?.ok ? await answer.text().catch(() => "") : "";
    if (stopped || text === last) return;
    last = text;
    get.setSelf(readProjects(text) ?? []);
  };
  const timer = setInterval(() => void ask(), ASK_AGAIN_MS);
  get.addFinalizer(() => {
    stopped = true;
    clearInterval(timer);
  });
  void ask();
  return [];
});

/** Opens the list of what is new to play and which branches are worked on. Absent without the program that writes it. */
export function WorkViewButton() {
  const projects = useAtomValue(projectsAtom);
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useLocalStorage(SEEN_KEY, {}, Seen);
  if (projects.length === 0) return null;
  const fresh = projects.some((one) => {
    const signature = playSignature(one);
    return signature !== "" && signature !== seen[one.name];
  });
  const change = (next: boolean) => {
    setOpen(next);
    // Also on closing: something new can arrive while it is open.
    setSeen(Object.fromEntries(projects.map((one) => [one.name, playSignature(one)])));
  };
  const label = fresh ? "Work: something new to play" : "Work";
  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        label={label}
        render={
          <SidebarMenuButton aria-label={label} onClick={() => change(true)} size="icon">
            <WaypointsIcon />
            {fresh ? (
              <span
                aria-hidden
                className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
              />
            ) : null}
          </SidebarMenuButton>
        }
      />
      <Dialog onOpenChange={change} open={open}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Work</DialogTitle>
            <DialogDescription>
              What is new to play, and the branches being worked on.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Suspense fallback={null}>
              <WorkProjects onLeave={() => change(false)} projects={projects} />
            </Suspense>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </SidebarMenuItem>
  );
}
