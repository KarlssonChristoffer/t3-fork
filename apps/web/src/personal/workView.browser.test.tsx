import { RegistryContext } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { APP_VERSION } from "../branding";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { SidebarProvider } from "../components/ui/sidebar";
import { appAtomRegistry } from "../rpc/atomRegistry";
// Loaded lazily by the button; its first transform would eat the test's timeout.
import "./workProjects";

const branch = {
  name: "feat/fog",
  when: Date.parse("2026-12-28T11:00:00Z") / 1000,
  clash: true,
  notPushed: 0,
  remoteOnly: false,
  changed: 0,
  combined: false,
  partOf: null,
  inPlaytest: true,
  pull: null,
};
const project = {
  name: "Game",
  folder: "E:/game",
  seen: "2026-12-28T12:00:00Z",
  notes: [],
  branches: [branch, { ...branch, name: "feat/part", partOf: "feat/fog" }],
  finished: [{ folder: "E:/game-old", branch: "feat/old" }],
  playtest: {
    parts: [
      {
        branch: "feat/fog-playtest",
        title: "`feat/fog-playtest`",
        text: "Thicker fog\n\n- **Try:** the bridge",
      },
    ],
    leftOut: [],
  },
};

async function footer(answer: () => Response) {
  localStorage.clear();
  const mark = document.appendChild(document.createComment(` t3-build ${APP_VERSION} `));
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answer());
  const screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <SidebarProvider>
        <div className="w-64">
          <SidebarChromeFooter isElectron />
        </div>
      </SidebarProvider>
    </RegistryContext>,
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      mark.remove();
      fetched.mockRestore();
    },
  };
}
const button = () => page.getByRole("button", { name: /^Work/ });

it("shows what is new to play and the branches, and forgets the dot once seen", async () => {
  await using _screen = await footer(() => Response.json({ projects: [project] }));
  await expect.element(button()).toHaveAccessibleName("Work: something new to play");
  await button().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Thicker fog" }).click();
  await expect.element(dialog.getByText("Try:")).toBeVisible();
  await expect.element(dialog.getByText("clashes with main")).toBeVisible();
  await expect.element(dialog.getByRole("heading", { name: "Branches (1)" })).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "1 finished, can be removed · 1 more branch" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(button()).toHaveAccessibleName("Work");
});

it("is absent without the program that writes the file", async () => {
  await using _screen = await footer(() => new Response("<!doctype html>"));
  await expect.element(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect.element(button()).not.toBeInTheDocument();
});
