import assert from "node:assert/strict";
import test from "node:test";
import React, { useState } from "react";

import { blur, byTag, edit, find, findAll, mount, press, type } from "../../testing/reactDom";
import { DraftInput, DraftNumberInput } from "./DraftInput";
import { Field } from "./form-controls";

/** Stores what the settings do: a trimmed string, or nothing when it is not an address. */
function normalizeUrl(value: string): string {
  try {
    return new URL(value.trim()).toString();
  } catch {
    return "";
  }
}

function UrlSetting({ initial = "", saved }: { initial?: string; saved: string[] }) {
  const [stored, setStored] = useState(initial);
  return React.createElement(Field, {
    label: "Address",
    children: React.createElement(DraftInput, {
      onCommit: (value: string) => { saved.push(value); setStored(normalizeUrl(value)); },
      validate: (value: string) => (value.trim() && !normalizeUrl(value) ? "not an address" : undefined),
      value: stored,
    }),
  });
}

function NumberSetting({ saved }: { saved: number[] }) {
  const [stored, setStored] = useState(16);
  return React.createElement(DraftNumberInput, {
    max: 22,
    min: 12,
    onCommit: (value: number) => { saved.push(value); setStored(Math.min(22, Math.max(12, value))); },
    value: stored,
  });
}

const input = () => find(byTag("input"));

test("an address can be typed one key at a time and is stored once, on blur", async () => {
  const saved: string[] = [];
  const view = await mount(React.createElement(UrlSetting, { saved }));
  await type(input(), "https://example.com");
  assert.equal(input().value, "https://example.com");
  assert.deepEqual(saved, []);

  await blur(input());
  assert.deepEqual(saved, ["https://example.com"]);
  assert.equal(input().value, "https://example.com/");
  await view.unmount();
  assert.equal(saved.length, 1);
});

test("Enter commits, the blur after it does not commit again, and an IME's Enter does nothing", async () => {
  const saved: string[] = [];
  const view = await mount(React.createElement(UrlSetting, { saved }));
  await type(input(), "https://a.example");
  await press(input(), "Process");
  assert.deepEqual(saved, []);
  await press(input(), "Enter");
  await blur(input());
  assert.deepEqual(saved, ["https://a.example"]);
  await view.unmount();
});

test("text that cannot be stored stays in the field with the reason, and nothing is saved", async () => {
  const saved: string[] = [];
  const view = await mount(React.createElement(UrlSetting, { initial: "https://old.example/", saved }));
  await edit(input(), "example");
  await blur(input());
  assert.equal(input().value, "example");
  assert.equal(find((element) => element.getAttribute("role") === "alert").textContent, "not an address");

  await edit(input(), "https://new.example/");
  assert.equal(findAll((element) => element.getAttribute("role") === "alert").length, 0);
  await blur(input());
  assert.deepEqual(saved, ["https://new.example/"]);
  await view.unmount();
});

test("closing the drawer or tab around a field stores a pending value, but not an invalid or unchanged one", async () => {
  for (const [typed, expected] of [["https://b.example/", ["https://b.example/"]], ["nonsense", []], ["https://old.example/", []]] as const) {
    const saved: string[] = [];
    const view = await mount(React.createElement(UrlSetting, { initial: "https://old.example/", saved }));
    await edit(input(), typed);
    await view.unmount();
    assert.deepEqual(saved, expected);
  }
});

test("a number is stored when it is finished, not clamped digit by digit", async () => {
  const saved: number[] = [];
  const view = await mount(React.createElement(NumberSetting, { saved }));
  await edit(input(), "");
  await type(input(), "18");
  assert.deepEqual(saved, []);
  await blur(input());
  assert.deepEqual(saved, [18]);

  // Out of range: the store clamps and the field shows what was stored.
  await edit(input(), "99");
  await blur(input());
  assert.equal(input().value, "22");

  // Emptied: there is no number to store, so the old one comes back.
  await edit(input(), "");
  await blur(input());
  assert.equal(input().value, "22");
  assert.deepEqual(saved, [18, 99]);
  await view.unmount();
});

test("a spinner step applies at once, because every step is a finished value", async () => {
  const saved: number[] = [];
  const view = await mount(React.createElement(NumberSetting, { saved }));
  await edit(input(), "15", null);
  await edit(input(), "14", null);
  assert.deepEqual(saved, [15, 14]);
  assert.equal(input().value, "14");
  await view.unmount();
});

test("Field labels a draft input like a native one", async () => {
  const view = await mount(React.createElement(UrlSetting, { saved: [] }));
  const label = find(byTag("label"));
  assert.ok(label.getAttribute("for"));
  assert.equal(input().getAttribute("id"), label.getAttribute("for"));
  await view.unmount();
});
