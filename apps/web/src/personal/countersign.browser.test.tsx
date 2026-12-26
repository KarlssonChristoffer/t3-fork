import { RegistryContext } from "@effect/atom-react";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { APP_VERSION } from "../branding";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../components/ui/sidebar";

const NOW = Date.parse("2026-12-26T21:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const machine = (name: string, waiting: number | null, seen: string | null) => ({
  name,
  waiting,
  seen,
});

/** The sidebar's foot in a page from our own folder, where `answer` is the file with the numbers. */
async function footer(answer: () => Response) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: NOW });
  const mark = document.appendChild(document.createComment(` t3-build ${APP_VERSION} `));
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());
  const screen = await render(
    <RegistryContext value={AtomRegistry.make()}>
      <SidebarProvider>
        <SidebarChromeFooter isElectron />
      </SidebarProvider>
    </RegistryContext>,
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      mark.remove();
      fetched.mockRestore();
      vi.useRealTimers();
    },
  };
}
const file =
  (...machines: ReturnType<typeof machine>[]) =>
  () =>
    Response.json({ machines });
const notice = () => page.getByRole("status", { name: /^Countersign/ });

it("shows how many jobs wait, and where", async () => {
  await using _screen = await footer(
    file(machine("Pi", 0, ago(0)), machine("tincan", 2, ago(0)), machine("sputnik", 1, ago(0))),
  );
  await expect.element(notice()).toHaveTextContent("3");
  await expect
    .element(notice())
    .toHaveAccessibleName("Countersign: 2 jobs on tincan. 1 job on sputnik");
});

it("tells a machine out of reach from one with nothing waiting", async () => {
  await using _screen = await footer(
    file(machine("Pi", 0, ago(6)), machine("tincan", null, null), machine("sputnik", 0, ago(4))),
  );
  await expect.element(notice()).toHaveTextContent("?");
  await expect.element(notice()).toHaveAccessibleName("Countersign: No answer from Pi, tincan");
});

it.each([
  ["nothing waits", file(machine("Pi", 0, ago(0)))],
  ["the program is not installed", () => new Response(null, { status: 404 })],
  ["the file is something else", () => new Response("<!doctype html>")],
])("goes away when %s", async (_name, answer) => {
  let current = file(machine("Pi", 1, ago(0)));
  await using _screen = await footer(() => current());
  await expect.element(notice()).toHaveAccessibleName("Countersign: 1 job on Pi");
  current = answer;
  vi.advanceTimersByTime(15_000);
  await expect.element(notice()).not.toBeInTheDocument();
});
