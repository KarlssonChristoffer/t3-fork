import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { M } from "gt-react";

import { popOutThread } from "../threadPopoutActions";

interface Point {
  readonly x: number;
  readonly y: number;
}
interface ScreenArea {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  // Without the taskbar.
  readonly availLeft: number;
  readonly availTop: number;
  readonly availWidth: number;
  readonly availHeight: number;
}

// Reordering overshoots the window's edge. Below, it scrolls the list from as far as the taskbar.
const OVERSHOOT = { x: 24, y: 80 };
// The size apps/desktop/src/window/DesktopWindow.ts gives a pop-out.
const POPOUT = { width: 1080, height: 800 };
// Puts the pointer on the new window's title bar.
const GRAB = { x: 160, y: 16 };
const LABEL = { width: 312, height: 64 };

/** Whether a drag at this point of the page is clearly outside the app's window. */
export function isOutsideWindow({ x, y }: Point): boolean {
  return (
    x < -OVERSHOOT.x ||
    y < -OVERSHOOT.y ||
    x > window.innerWidth + OVERSHOOT.x ||
    y > window.innerHeight + OVERSHOOT.y
  );
}

/** The drag label, which stops at the window's edge because the page cannot draw past it. */
export function popoutDragLabel({ x, y }: Point, count: number) {
  return {
    point: {
      x: Math.max(0, Math.min(x, window.innerWidth - LABEL.width)),
      y: Math.max(0, Math.min(y, window.innerHeight - LABEL.height)),
    },
    // oxlint-disable-next-line t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
    title: count === 1 ? "Release to open in its own window" : "Only one thread fits in a window",
  };
}

/** Where the window goes so that all of it is on the screen the thread was dropped on. */
export function popoutPosition(drop: Point, screens: ReadonlyArray<ScreenArea>): Point {
  const wanted = { x: drop.x - GRAB.x, y: drop.y - GRAB.y };
  const area = screens.find(
    (screen) =>
      drop.x >= screen.left &&
      drop.x < screen.left + screen.width &&
      drop.y >= screen.top &&
      drop.y < screen.top + screen.height,
  );
  if (!area) return wanted;
  const right = area.availLeft + area.availWidth - POPOUT.width;
  const bottom = area.availTop + area.availHeight - POPOUT.height;
  return {
    x: Math.max(area.availLeft, Math.min(wanted.x, right)),
    y: Math.max(area.availTop, Math.min(wanted.y, bottom)),
  };
}

async function readScreens(): Promise<ReadonlyArray<ScreenArea>> {
  const view: Window & {
    getScreenDetails?: () => Promise<{ readonly screens: ReadonlyArray<ScreenArea> }>;
  } = window;
  try {
    return (await view.getScreenDetails?.())?.screens ?? [];
  } catch {
    return [];
  }
}

/** Opens a thread that was dropped outside the app's window in a window of its own, there. */
export async function popOutDroppedThread(
  threads: ReadonlyArray<ScopedThreadRef>,
  drop: Point,
  messages: M,
): Promise<void> {
  const [thread] = threads;
  if (!thread || threads.length > 1) return;
  popOutThread(thread, messages, popoutPosition(drop, await readScreens()));
}
