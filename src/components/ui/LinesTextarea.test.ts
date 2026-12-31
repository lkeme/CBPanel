import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { blur, byTag, find, mount, type } from "../../testing/reactDom";
import { LinesTextarea } from "./LinesTextarea";

let setLines: (lines: string[]) => void;
let current: string[];

function Args() {
  const [lines, set] = useState<string[]>([]);
  setLines = set;
  current = lines;
  return React.createElement(LinesTextarea, { lines, onLinesChange: set });
}

const area = () => find(byTag("textarea"));

test("Enter and a space at the end of a line survive typing, and the list stays clean", async () => {
  const view = await mount(React.createElement(Args));
  await type(area(), "--a=1\n--b=x y\n");
  assert.equal(area().value, "--a=1\n--b=x y\n");
  assert.deepEqual(current, ["--a=1", "--b=x y"]);
  await blur(area());
  assert.equal(area().value, "--a=1\n--b=x y");
  await view.unmount();
});

test("a change of the list from elsewhere replaces the typed text", async () => {
  const view = await mount(React.createElement(Args));
  await type(area(), "--a=1\n");
  const { act } = await import("react");
  await act(async () => setLines([...current, "--quick"]));
  assert.equal(area().value, "--a=1\n--quick");
  await view.unmount();
});
