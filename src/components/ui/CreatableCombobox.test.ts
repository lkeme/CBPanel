import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { blur, byTag, byText, click, edit, find, findAll, focus, mount, press, switchWindow, type } from "../../testing/reactDom";
import { CreatableCombobox, CreatableTagInput } from "./CreatableCombobox";

let value: string;
let tags: string[];

function Combo({ allowEmpty, createLabel, initial }: { allowEmpty?: boolean; createLabel?: string; initial: string }) {
  const [current, setCurrent] = useState(initial);
  value = current;
  return React.createElement(CreatableCombobox, {
    allowEmpty,
    createLabel,
    emptyLabel: "none",
    onChange: setCurrent,
    options: ["Default", "Work"],
    placeholder: "pick",
    value: current,
  });
}

function Tags() {
  const [current, setCurrent] = useState<string[]>(["old"]);
  tags = current;
  return React.createElement(CreatableTagInput, {
    createLabel: "Create {name}",
    emptyLabel: "none",
    onAdd: (tag: string) => setCurrent([...current, tag]),
    onRemove: (tag: string) => setCurrent(current.filter((item) => item !== tag)),
    options: ["old", "Shop"],
    placeholder: "tag",
    value: current,
  });
}

const input = () => find(byTag("input"));

test("text typed into a combobox is stored on leaving it, without Enter", async () => {
  const view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Default" }));
  await edit(input(), "");
  await type(input(), "New group ");
  assert.equal(value, "Default");
  await blur(input());
  assert.equal(value, "New group");
  assert.equal(input().value, "New group");
  await view.unmount();
});

test("focusing and leaving a combobox changes nothing", async () => {
  const view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Default" }));
  await focus(input());
  await blur(input());
  assert.equal(value, "Default");
  assert.equal(findAll((element) => element.getAttribute("role") === "listbox").length, 0);
  await view.unmount();
});

test("an existing entry typed in another case is that entry, not a second one", async () => {
  const view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Default" }));
  await edit(input(), "work");
  await blur(input());
  assert.equal(value, "Work");
  await view.unmount();
});

test("emptying a field stores the empty value only where that means the default", async () => {
  for (const confirm of [(): Promise<unknown> => blur(input()), () => press(input(), "Enter")]) {
    let view = await mount(React.createElement(Combo, { allowEmpty: true, initial: "https://duckduckgo.com" }));
    await edit(input(), "");
    await confirm();
    assert.equal(value, "");
    await view.unmount();

    view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Work" }));
    await edit(input(), "");
    await confirm();
    assert.equal(value, "Work");
    assert.equal(input().value, "Work", "a group cannot be empty, so the field must not claim it is");
    await view.unmount();
  }
});

test("picking an option while text is typed takes the option only", async () => {
  for (const safari of [false, true]) {
    const view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Default" }));
    await edit(input(), "Wo");
    assert.ok(await click(find(byText("button", "Work")), { safari }));
    assert.equal(value, "Work");
    await view.unmount();
  }
});

test("a tag typed without Enter is added on leaving, once and in the existing spelling", async () => {
  const view = await mount(React.createElement(Tags));
  await type(input(), "shop");
  await blur(input());
  assert.deepEqual(tags, ["old", "Shop"]);
  assert.equal(input().value, "");

  await type(input(), "OLD");
  await blur(input());
  assert.deepEqual(tags, ["old", "Shop"]);
  await view.unmount();
});

test("switching to another window half-way through a word commits nothing", async () => {
  let view = await mount(React.createElement(Tags));
  await type(input(), "wo");
  await switchWindow(input());
  assert.deepEqual(tags, ["old"]);
  await type(input(), "rk");
  await blur(input());
  assert.deepEqual(tags, ["old", "work"]);
  await view.unmount();

  view = await mount(React.createElement(Combo, { createLabel: "Create {name}", initial: "Default" }));
  await edit(input(), "work");
  await switchWindow(input());
  assert.equal(value, "Default");
  await type(input(), "shop");
  await blur(input());
  assert.equal(value, "workshop");
  await view.unmount();
});
