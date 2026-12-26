import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { StampIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { SidebarMenuItem } from "../components/ui/sidebar";
import { servedFromOwnFolder } from "./buildReady";

const ASK_AGAIN_MS = 15_000;
const ANSWER_MS = 10_000;
// `personal/pc/countersign.mjs` asks every 30 seconds. A restart or a short break in the network is not worth a mark.
const TOO_OLD_MS = 5 * 60_000;

interface Machine {
  readonly name: string;
  readonly waiting: number;
  /** False when its number is too old to trust, or was never there. */
  readonly known: boolean;
}

/** What the program on this computer wrote, or null when it is no such file. */
export function readMachines(text: string, now: number): ReadonlyArray<Machine> | null {
  try {
    const { machines } = JSON.parse(text) as {
      machines: ReadonlyArray<{ name: string; waiting: number | null; seen: string | null }>;
    };
    return machines.map(({ name, waiting, seen }) => ({
      name: String(name),
      waiting: Number(waiting ?? 0),
      known: seen !== null && now - Date.parse(seen) < TOO_OLD_MS,
    }));
  } catch {
    return null;
  }
}

export function describe(machines: ReadonlyArray<Machine>): string {
  const jobs = (count: number) => (count === 1 ? "1 job" : `${count} jobs`);
  const waiting = machines.filter((machine) => machine.waiting > 0);
  const lost = machines.filter((machine) => !machine.known).map(({ name }) => name);
  return [
    ...waiting.map((machine) => `${jobs(machine.waiting)} on ${machine.name}`),
    ...(lost.length > 0 ? [`No answer from ${lost.join(", ")}`] : []),
  ].join(". ");
}

/** Another program writes the file and nothing announces it, so it is read again and again. */
const machinesAtom = Atom.make<ReadonlyArray<Machine>>((get) => {
  if (!servedFromOwnFolder()) return [];
  let stopped = false;
  const ask = async () => {
    const answer = await fetch("/countersign.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_MS),
    }).catch(() => null);
    // Without the program there is no file, and nothing to show.
    const machines = answer?.ok ? readMachines(await answer.text(), Date.now()) : null;
    if (!stopped) get.setSelf(machines ?? []);
  };
  const timer = setInterval(() => void ask(), ASK_AGAIN_MS);
  get.addFinalizer(() => {
    stopped = true;
    clearInterval(timer);
  });
  void ask();
  return [];
});

/** How many admin jobs wait for a yes or no in Countersign. Absent while there are none. */
export function CountersignNotice() {
  const machines = useAtomValue(machinesAtom);
  const count = machines.reduce((sum, machine) => sum + machine.waiting, 0);
  if (count === 0 && machines.every((machine) => machine.known)) return null;
  const label = `Countersign: ${describe(machines)}`;
  return (
    // Next to the warnings on the right, which would otherwise share the free space with it.
    <SidebarMenuItem className="ms-auto shrink-0 [&~li]:ms-0" data-countersign="">
      <SharedTooltipTrigger
        render={
          <Badge
            aria-label={label}
            role="status"
            size="control"
            tabIndex={0}
            variant={count > 0 ? "warning" : "outline"}
          />
        }
        label={label}
      >
        <StampIcon />
        {count > 0 ? count : "?"}
      </SharedTooltipTrigger>
    </SidebarMenuItem>
  );
}
