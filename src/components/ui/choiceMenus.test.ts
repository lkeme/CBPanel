import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { byTag, byText, click, find, findAll, focus, mount, press } from "../../testing/reactDom";
import { START_URL_PRESETS } from "../../shared/profile";
import { StartUrlCombobox } from "../profiles/StartUrlCombobox";
import { SelectMenu } from "./SelectMenu";

let value: string;

function Menu() {
  const [current, setCurrent] = useState("http");
  value = current;
  return React.createElement(
    "div",
    null,
    React.createElement(SelectMenu<string>, {
      onChange: setCurrent,
      options: [{ value: "http", label: "HTTP" }, { value: "socks5", label: "SOCKS5" }],
      placeholder: "scheme",
      value: current,
    }),
    React.createElement("p", null, "elsewhere"),
  );
}

function StartUrl() {
  const [current, setCurrent] = useState("");
  value = current;
  return React.createElement(StartUrlCombobox, {
    customLabel: "custom",
    onChange: setCurrent,
    placeholder: "url",
    presetLabel: "presets",
    value: current,
  });
}

const trigger = () => find((element) => element.className === "select-menu-trigger");
const listOpen = () => findAll((element) => element.getAttribute("role") === "listbox").length === 1;

for (const safari of [false, true]) {
  const engine = safari ? "Safari's engine" : "Chromium";

  test(`a select menu opened by mouse has its keys and closes on an outside click (${engine})`, async () => {
    const view = await mount(React.createElement(Menu));
    await click(trigger(), { safari });
    assert.ok(listOpen());
    assert.ok(document.activeElement === trigger());
    await click(find(byText("p", "elsewhere")), { safari });
    assert.ok(!listOpen());

    await click(trigger(), { safari });
    await click(trigger(), { safari });
    assert.ok(!listOpen(), "a second click on the trigger closes the menu");

    await click(trigger(), { safari });
    let reachedWindow = false;
    const listener = () => { reachedWindow = true; };
    window.addEventListener("keydown", listener);
    await press(document.activeElement!, "Escape");
    window.removeEventListener("keydown", listener);
    assert.ok(!listOpen());
    assert.equal(reachedWindow, false, "the drawer around the menu must not see the key");

    await click(trigger(), { safari });
    assert.ok(await click(find((element) => element.getAttribute("role") === "option" && element.textContent === "SOCKS5"), { safari }));
    assert.equal(value, "socks5");
    await view.unmount();
  });

  test(`a start-URL preset can be clicked while the input has focus (${engine})`, async () => {
    const view = await mount(React.createElement(StartUrl));
    await focus(find(byTag("input")));
    const preset = START_URL_PRESETS[1]!;
    const option = find((element) => element.getAttribute("role") === "option" && element.textContent.includes(preset.url));
    assert.ok(await click(option, { safari }), "the list must still be there when the click lands");
    assert.equal(value, preset.url);
    await view.unmount();
  });
}
