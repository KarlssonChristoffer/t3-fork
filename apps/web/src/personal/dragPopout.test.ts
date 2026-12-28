import { expect, it } from "vite-plus/test";

import { popoutPosition } from "./dragPopout";

const TASKBAR = 48;
const screen = (left: number, width: number, height: number) => ({
  left,
  top: 0,
  width,
  height,
  availLeft: left,
  availTop: 0,
  availWidth: width,
  availHeight: height - TASKBAR,
});
const left = screen(-1920, 1920, 1080);
const main = screen(0, 3440, 1440);
const small = screen(3440, 800, 600);
const screens = [left, main, small];

it.each([
  { name: "under the pointer", drop: { x: -1500, y: 100 }, at: { x: -1660, y: 84 } },
  {
    name: "not across the edge to the main screen",
    drop: { x: -40, y: 900 },
    at: { x: -1080, y: 232 },
  },
  { name: "not past the outer corner", drop: { x: -1915, y: 3 }, at: { x: -1920, y: 0 } },
  {
    name: "above the taskbar it was dropped on",
    drop: { x: -1500, y: 1070 },
    at: { x: -1660, y: 232 },
  },
  {
    name: "at the corner of a screen that is too small",
    drop: { x: 4000, y: 300 },
    at: { x: 3440, y: 0 },
  },
])("puts the window $name", ({ drop, at }) => {
  expect(popoutPosition(drop, screens)).toEqual(at);
});

it("follows the pointer when the screens are unknown", () => {
  expect(popoutPosition({ x: -500, y: 100 }, [])).toEqual({ x: -660, y: 84 });
});
