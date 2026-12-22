import assert from "node:assert/strict";
import test from "node:test";

import { checkRequiredFonts, effectiveFontPersona, readHostDiagnostics } from "./hostDiagnostics";

test("Windows font checks distinguish missing system and Office fonts from an unavailable probe", async () => {
  const options = { platform: "win32" as const, listFonts: async () => "Segoe UI\nSegoe UI Light\nCalibri\nMarlett\nMS UI Gothic\nFranklin Gothic\nConsolas\nCourier New\nMT Extra" };
  const check = await checkRequiredFonts("windows", options);
  assert.ok(check?.missing.includes("Century Gothic"));
  assert.equal(check?.missing.includes("Segoe UI"), false);
  assert.equal(check?.missing.includes("Noto Sans CJK"), false);
  assert.deepEqual(await checkRequiredFonts("windows", { ...options, listFonts: async () => undefined }), { missing: [], unavailable: true });
});

test("selecting Mac on Windows checks Mac families without requiring Windows or Office fonts", async () => {
  const platform = "win32";
  const mac = effectiveFontPersona("macos", platform);
  const listFonts = async () => "Helvetica Neue\r\nMenlo\r\nSF Pro\r\nSF Pro Text";
  assert.deepEqual(await checkRequiredFonts(mac, { platform, listFonts }), { missing: [] });
  assert.deepEqual(await checkRequiredFonts(mac, { platform, listFonts: async () => "Segoe UI\nMenlo" }), {
    missing: ["Helvetica Neue", "SF Pro", "SF Pro Text"],
  });
  const auto = await checkRequiredFonts(effectiveFontPersona("auto", platform), { platform, listFonts });
  assert.ok(auto?.missing.includes("Segoe UI"));
  assert.ok(auto?.missing.includes("MT Extra"));
});

test("Linux keeps its emoji and CJK checks alongside the selected platform's fonts", async () => {
  const options = { platform: "linux" as const, listFonts: async () => "Helvetica Neue\nMenlo\nSF Pro\nSF Pro Text" };
  assert.deepEqual(await checkRequiredFonts("macos", options), { missing: ["Noto Color Emoji", "Noto Sans CJK"] });
  const windows = await checkRequiredFonts("windows", options);
  assert.ok(windows?.missing.includes("Segoe UI"));
  assert.equal(windows?.missing.includes("MT Extra"), false);
});

// The host block has to answer on whatever machine CI runs on: no probe may throw, and the three
// fields the payload always carried must survive so an older consumer keeps working.
test("host diagnostics always report the kernel family, architecture and Node version", async () => {
  const host = await readHostDiagnostics();

  assert.equal(typeof host.os, "string");
  assert.ok(host.os.length > 0);
  assert.equal(host.arch, process.arch);
  assert.equal(host.node, process.version);
  // The optional fields are strings when present, never empty placeholders.
  for (const value of [host.osName, host.osVersion]) {
    assert.ok(value === undefined || value.trim().length > 0, `expected a non-empty value, got ${JSON.stringify(value)}`);
  }
});
