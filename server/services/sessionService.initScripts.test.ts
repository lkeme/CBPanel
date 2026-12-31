import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { type BrowserProfile, defaultProfile } from "../../src/shared/profile";
import { launchedIdentity } from "./profileIdentitySeed";
import {
  applyPlaywrightInitScripts,
  initScriptsForProfile,
} from "./sessionService";

// Both markers come from the scripts' own bodies: the watermark node id and the interface the voices
// script hooks. They are page-visible surface, so asserting on them also pins "the feature is off"
// to "the script is absent", not "the script is empty".
const WATERMARK_MARKER = "cbpanel-watermark";
const VOICES_MARKER = "SpeechSynthesis";
const IDENTITY = "42069";

function profileWith(
  runtime: Partial<BrowserProfile["runtime"]>,
  fingerprint: Partial<BrowserProfile["fingerprint"]> = {},
): BrowserProfile {
  const base = defaultProfile();
  return { ...base, runtime: { ...base.runtime, ...runtime }, fingerprint: { ...base.fingerprint, ...fingerprint } };
}

test("the injected scripts keep the watermark first and the voices shaping second", () => {
  const scripts = initScriptsForProfile(profileWith({ watermark: "banner", voiceSubset: true }), IDENTITY);

  assert.equal(scripts.length, 2);
  // Order matters: the generated launch snippet mirrors these calls one for one.
  assert.ok(scripts[0].includes(WATERMARK_MARKER), "the watermark must be the first script");
  assert.equal(scripts[0].includes(VOICES_MARKER), false);
  assert.ok(scripts[1].includes(VOICES_MARKER), "the voices shaping must be the second script");
  assert.equal(scripts[1].includes(WATERMARK_MARKER), false);
});

test("a disabled feature yields no script at all, and both disabled yields none", () => {
  const voicesOnly = initScriptsForProfile(profileWith({ watermark: "off", voiceSubset: true }), IDENTITY);
  assert.equal(voicesOnly.length, 1);
  assert.ok(voicesOnly[0].includes(VOICES_MARKER));
  assert.equal(voicesOnly[0].includes(WATERMARK_MARKER), false);

  const watermarkOnly = initScriptsForProfile(profileWith({ watermark: "enhanced", voiceSubset: false }), IDENTITY);
  assert.equal(watermarkOnly.length, 1);
  assert.ok(watermarkOnly[0].includes(WATERMARK_MARKER));
  assert.equal(watermarkOnly[0].includes(VOICES_MARKER), false);

  assert.deepEqual(initScriptsForProfile(profileWith({ watermark: "off", voiceSubset: false }), IDENTITY), []);
});

test("the launched identity reaches the voices script", () => {
  const profile = profileWith({ watermark: "off", voiceSubset: true });
  const first = initScriptsForProfile(profile, "seed-one");
  const second = initScriptsForProfile(profile, "seed-two");

  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.notEqual(first[0], second[0]);
});

test("a profile whose voices field is missing gets no voices script", () => {
  // Normalization is mergeProfile's job; if a missing value ever reaches the launcher, nothing is injected.
  assert.deepEqual(initScriptsForProfile(
    profileWith({ watermark: "off", voiceSubset: undefined as unknown as boolean }),
    IDENTITY,
  ), []);
});

// The context surface the extracted appliers use, taken from the applier itself so the fakes cannot
// drift from the production signature. Playwright resolves `addInitScript` to a disposal handle; the
// appliers drop it, and the fake still implements the full contract.
type PlaywrightInitScriptContext = Parameters<typeof applyPlaywrightInitScripts>[0];
type PlaywrightInitScriptDisposable = Awaited<ReturnType<PlaywrightInitScriptContext["addInitScript"]>>;

function disposable(): PlaywrightInitScriptDisposable {
  return {
    dispose: async () => undefined,
    [Symbol.asyncDispose]: async () => undefined,
  };
}

test("Playwright injection installs exactly the profile's scripts, in order", async () => {
  const profile = profileWith({ watermark: "banner", voiceSubset: true });
  const installed: string[] = [];
  const context: PlaywrightInitScriptContext = {
    addInitScript: async (script: string) => {
      installed.push(script);
      return disposable();
    },
  };

  await applyPlaywrightInitScripts(context, profile, IDENTITY);

  assert.deepEqual(installed, initScriptsForProfile(profile, IDENTITY));
  assert.equal(installed.length, 2);
});

test("Playwright injection leaves the API untouched when both features are off", async () => {
  let calls = 0;
  const context: PlaywrightInitScriptContext = {
    addInitScript: async () => {
      calls += 1;
      return disposable();
    },
  };

  await applyPlaywrightInitScripts(context, profileWith({ watermark: "off", voiceSubset: false }), IDENTITY);

  assert.equal(calls, 0);
});

test("the launched identity follows the seed file, an explicit seed, and nothing else", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbp-identity-"));
  const seedFile = path.join(root, ".cloakbrowser-seed");
  const persistent: BrowserProfile = { ...profileWith({}), mode: "persistent" };
  try {
    assert.equal(await launchedIdentity(persistent, root), "", "no file: only the profile id is left");
    await fs.writeFile(seedFile, "42069\n", "utf8");
    assert.equal(await launchedIdentity(persistent, root), "42069");
    // What Reset identity and the next launch do.
    await fs.writeFile(seedFile, "77001\n", "utf8");
    assert.equal(await launchedIdentity(persistent, root), "77001");
    await fs.writeFile(seedFile, "corrupt", "utf8");
    assert.equal(await launchedIdentity(persistent, root), "");

    await fs.writeFile(seedFile, "42069\n", "utf8");
    const stored = { ...persistent, fingerprint: { ...persistent.fingerprint, seed: "55555" } };
    assert.equal(await launchedIdentity(stored, root), "55555");
    const argument = { ...stored, runtime: { ...stored.runtime, extraArgs: ["--fingerprint=66666"] } };
    assert.equal(await launchedIdentity(argument, root), "66666");
    assert.equal(await launchedIdentity({ ...argument, mode: "ephemeral" }, root), "66666");

    const ephemeral: BrowserProfile = { ...persistent, mode: "ephemeral" };
    const first = await launchedIdentity(ephemeral, root);
    assert.notEqual(first, "42069", "an ephemeral launch has no part in the stored identity");
    assert.notEqual(await launchedIdentity(ephemeral, root), first);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
