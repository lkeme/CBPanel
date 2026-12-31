import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { byTag, edit, find, findAll, focus, mount, press, settle } from "../../testing/reactDom";
import { DialogShell } from "./DialogShell";
import { DraftInput } from "./DraftInput";
import { Drawer } from "./form-controls";

const t = (key: string) => key;

function dialog(id: string, close: () => void, closeDisabled = false) {
  return React.createElement(DialogShell, {
    children: React.createElement("button", { type: "button" }, `${id}-button`),
    close,
    closeDisabled,
    key: id,
    labelledBy: id,
    t,
    title: id,
  });
}

function drawer(close: () => void, children?: React.ReactNode) {
  return React.createElement(Drawer, { children, close, key: "drawer", t, title: "drawer" });
}

test("Escape closes the dialog over a drawer first and the drawer only after it", async () => {
  const closed: string[] = [];
  function Stack() {
    const [open, setOpen] = useState(["drawer", "one", "two"]);
    const close = (id: string) => () => { closed.push(id); setOpen(open.filter((item) => item !== id)); };
    return open.map((id) => (id === "drawer" ? drawer(close(id)) : dialog(id, close(id))));
  }
  const view = await mount(React.createElement(Stack));
  for (let index = 0; index < 4; index += 1) await press(document.body, "Escape");
  assert.deepEqual(closed, ["two", "one", "drawer"]);
  await view.unmount();
});

test("a drawer opened while a dialog is up is still underneath it", async () => {
  const closed: string[] = [];
  const top = dialog("dialog", () => closed.push("dialog"));
  const view = await mount([top]);
  await view.render([drawer(() => closed.push("drawer")), top]);
  await press(document.body, "Escape");
  assert.deepEqual(closed, ["dialog"]);
  await view.unmount();
});

test("a dialog that cannot be closed keeps Escape from the drawer as well", async () => {
  const closed: string[] = [];
  const view = await mount([drawer(() => closed.push("drawer")), dialog("busy", () => closed.push("busy"), true)]);
  await press(document.body, "Escape");
  await settle();
  await press(document.activeElement!, "Escape");
  assert.deepEqual(closed, []);
  await view.unmount();
});

test("Escape used by a popover or an IME does not reach the layers", async () => {
  const closed: string[] = [];
  const view = await mount([drawer(() => closed.push("drawer"))]);
  const consume = (event: Event) => event.preventDefault();
  document.addEventListener("keydown", consume, true);
  await press(document.body, "Escape");
  document.removeEventListener("keydown", consume, true);
  await press(document.body, "Process");
  assert.deepEqual(closed, []);
  await view.unmount();
});

test("a dialog takes the focus when it opens and gives it back when it closes", async () => {
  const field = React.createElement("input", { key: "field" });
  const view = await mount([field]);
  const input = find(byTag("input"));
  await focus(input);
  await view.render([field, dialog("dialog", () => undefined)]);
  await settle();
  assert.ok((document.activeElement as HTMLElement).className.includes("modal-panel"));
  await view.render([field]);
  assert.ok(document.activeElement === input);
  await view.unmount();
});

test("every way of closing a drawer first stores the field being edited, and close sees the result", async () => {
  const ways: Array<() => Promise<unknown>> = [
    () => press(find(byTag("input")), "Escape"),
    // No focus change here on purpose: that is what a click on a button does in Safari's engine.
    ...["drawer-scrim", "icon-button"].map((name) => async () => {
      const { act } = await import("react");
      const button = find((element) => element.className === name);
      await act(async () => (Reflect.get(button, reactPropsKey(button)) as { onClick: () => void }).onClick());
    }),
  ];
  for (const close of ways) {
    const seen: string[] = [];
    function Editor() {
      const [value, setValue] = useState("old");
      return drawer(() => seen.push(value), React.createElement(DraftInput, { onCommit: setValue, value }));
    }
    const view = await mount(React.createElement(Editor));
    await edit(find(byTag("input")), "new");
    await close();
    assert.deepEqual(seen, ["new"]);
    await view.unmount();
  }
  assert.equal(findAll(byTag("input")).length, 0);
});

function reactPropsKey(element: object): string {
  return Object.keys(element).find((key) => key.startsWith("__reactProps$"))!;
}
