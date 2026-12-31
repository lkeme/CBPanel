import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { buildVoicesScript, selectStableVoices, voicesSeed, type VoiceLike } from "./voices";
import { defaultProfile, mergeProfile, normalizeProfile, type BrowserProfile } from "./profile";

type TestVoice = VoiceLike & { voiceURI: string; name: string; lang: string };

// A Windows host list with the shape the runtime probes recorded: 22 entries, one engine default,
// several zh-CN voices and no macOS/Linux-only entries.
const HOST_VOICES: TestVoice[] = (
  [
    ["Microsoft David - English (United States)", "en-US", true],
    ["Microsoft Mark - English (United States)", "en-US"],
    ["Microsoft Zira - English (United States)", "en-US"],
    ["Microsoft Hazel - English (Great Britain)", "en-GB"],
    ["Microsoft Heera - English (India)", "en-IN"],
    ["Microsoft Huihui - Chinese (Simplified, PRC)", "zh-CN"],
    ["Google 普通话（中国大陆）", "zh-CN"],
    ["Microsoft Yaoyao - Chinese (Simplified, PRC)", "zh-CN"],
    ["Microsoft Kangkang - Chinese (Simplified, PRC)", "zh-CN"],
    ["Microsoft Tracy - Chinese (Traditional, Hong Kong S.A.R.)", "zh-HK"],
    ["Microsoft Hanhan - Chinese (Traditional, Taiwan)", "zh-TW"],
    ["Microsoft Ayumi - Japanese (Japan)", "ja-JP"],
    ["Microsoft Haruka - Japanese (Japan)", "ja-JP"],
    ["Microsoft Ichiro - Japanese (Japan)", "ja-JP"],
    ["Microsoft Yuna - Korean (Korea)", "ko-KR"],
    ["Microsoft Julie - French (France)", "fr-FR"],
    ["Microsoft Hortense - French (France)", "fr-FR"],
    ["Microsoft Katja - German (Germany)", "de-DE"],
    ["Microsoft Hedda - German (Germany)", "de-DE"],
    ["Microsoft Sabina - Spanish (Mexico)", "es-MX"],
    ["Microsoft Helena - Spanish (Spain)", "es-ES"],
    ["Microsoft Maria - Portuguese (Brazil)", "pt-BR"],
  ] as Array<[string, string] | [string, string, boolean]>
).map(([name, lang, isDefault]) => ({
  voiceURI: `urn:moz-tts:${name}`,
  name,
  lang,
  ...(isDefault ? { default: true } : {}),
}));

// Array.from, not map: the in-page array belongs to the sandbox realm and mapping it would keep that
// realm's Array prototype, which deepStrictEqual then rejects as a different type.
function names(voices: readonly VoiceLike[]): string[] {
  return Array.from(voices, (voice) => voice.name ?? "");
}

test("shaping only ever removes voices, never invents one", () => {
  for (const seed of [0, 1, 42069, 4294967295]) {
    for (const language of ["", "zh-CN", "en-US", "de-DE"]) {
      const kept = selectStableVoices(HOST_VOICES, seed, language);
      const label = `seed=${seed} language=${language}`;

      assert.ok(kept.length <= HOST_VOICES.length, `${label} must not grow the list`);
      const host = new Set(HOST_VOICES);
      for (const voice of kept) {
        // Reference equality: a kept entry is one of the host's own objects, not a copy or a lookalike.
        assert.ok(host.has(voice), `${label} kept ${voice.name}, which the host does not report`);
      }
      assert.equal(new Set(kept).size, kept.length, `${label} must not repeat a voice`);
      assert.ok(kept.length >= 2, `${label} must stay usable`);
    }
  }
});

test("the same seed and language always shape the same list", () => {
  assert.deepEqual(
    names(selectStableVoices(HOST_VOICES, 4242, "zh-CN")),
    names(selectStableVoices(HOST_VOICES, 4242, "zh-CN")),
  );
});

test("different seeds shape different lists", () => {
  const shaped = (seed: number) => names(selectStableVoices(HOST_VOICES, seed, "")).join("|");

  assert.notEqual(shaped(7), shaped(99));
  const distinct = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(shaped));
  assert.ok(distinct.size >= 6, `expected several distinct lists, got ${distinct.size}`);
});

test("voices matching the requested language are mandatory keeps, case-insensitively", () => {
  const zhVoices = HOST_VOICES.filter((voice) => voice.lang === "zh-CN");
  // A full seed scan with a mixed-case target, not a 4-seed sample: "Microsoft Huihui" is ranked high
  // enough to survive on score alone for most seeds, so only the whole range plus mixed case forces the
  // rule and both toLowerCase calls to be load-bearing.
  for (let seed = 0; seed < 200; seed += 1) {
    const kept = selectStableVoices(HOST_VOICES, seed, "ZH-cn");
    for (const voice of zhVoices) {
      assert.ok(kept.includes(voice), `seed=${seed} dropped ${voice.name} although its lang matches`);
    }
  }
});

test("every language of a comma-separated locale is a mandatory keep", () => {
  const declared = HOST_VOICES.filter((voice) => voice.lang === "zh-CN" || voice.lang === "en-US");
  for (let seed = 0; seed < 200; seed += 1) {
    const kept = selectStableVoices(HOST_VOICES, seed, "en-US, zh-CN");
    for (const voice of declared) assert.ok(kept.includes(voice), `seed=${seed} dropped ${voice.name}`);
  }
});

test("an empty language keeps no language preference", () => {
  const zhVoices = HOST_VOICES.filter((voice) => voice.lang === "zh-CN");
  const droppedSomewhere = Array.from({ length: 50 }, (_, seed) => seed).some((seed) => {
    const kept = selectStableVoices(HOST_VOICES, seed, "");
    return zhVoices.some((voice) => !kept.includes(voice));
  });
  assert.ok(droppedSomewhere, "with no locale the shaping must be free to drop foreign-language voices");

  // The empty target must not equal a voice's empty lang either: without the empty-entry filter
  // every lang-less voice would become a mandatory keep, which this fixture is the only one to expose.
  const languageLess = HOST_VOICES.map((voice) => ({ ...voice, lang: "" }));
  const anyDropped = Array.from({ length: 200 }, (_, seed) => seed).some(
    (seed) => selectStableVoices(languageLess, seed, "").length < languageLess.length,
  );
  assert.ok(anyDropped, "an empty language must not turn lang-less voices into mandatory keeps");
});

test("the engine default voice is always kept", () => {
  const engineDefault = HOST_VOICES[0];
  assert.equal(engineDefault.default, true, "the fixture must carry the engine default voice");
  // The whole 0..199 range, not a sample: ranking alone keeps the engine default for most seeds, so a
  // handful of seeds cannot distinguish the rule from a lucky score.
  for (let seed = 0; seed < 200; seed += 1) {
    assert.ok(
      selectStableVoices(HOST_VOICES, seed, "").includes(engineDefault),
      `seed=${seed} dropped the engine default ${engineDefault.name}`,
    );
  }
});

test("lists of three voices or fewer pass through unchanged", () => {
  for (let size = 0; size <= 3; size += 1) {
    const voices = HOST_VOICES.slice(0, size);
    assert.deepEqual(selectStableVoices(voices, 999, "zh-CN"), voices);
  }
});

test("retention floats with the seed inside the 70-85% band", () => {
  const counts = new Set<number>();
  for (let seed = 0; seed < 200; seed += 1) {
    const kept = selectStableVoices(HOST_VOICES, seed, "");
    counts.add(kept.length);
    assert.ok(
      kept.length >= Math.floor((HOST_VOICES.length * 70) / 100),
      `seed=${seed} kept only ${kept.length}`,
    );
    assert.ok(
      kept.length <= Math.ceil((HOST_VOICES.length * 85) / 100),
      `seed=${seed} kept ${kept.length} of ${HOST_VOICES.length}`,
    );
  }
  // A constant ratio (78% for every seed, say) satisfies the band yet does not float, so the band alone
  // cannot guard the seeded ratio. The counts have to differ between at least two seeds.
  assert.ok(counts.size >= 2, `the kept count never floated across seeds: ${[...counts].join(",")}`);
});

test("voicesSeed derives a stable instance seed, fingerprint seed first", () => {
  assert.equal(voicesSeed("", "profile-a"), voicesSeed("", "profile-a"));
  assert.notEqual(voicesSeed("", "profile-a"), voicesSeed("", "profile-b"));
  assert.equal(voicesSeed("42069", "profile-a"), voicesSeed("42069", "profile-b"));
  assert.equal(voicesSeed("  42069  ", "profile-a"), voicesSeed("42069", "profile-b"));
  assert.equal(voicesSeed("   ", "profile-a"), voicesSeed("", "profile-a"));
  // A profile whose id equals another profile's fingerprint seed must not share its list.
  assert.notEqual(voicesSeed("", "42069"), voicesSeed("42069", "profile-a"));
});

test("two profiles without an explicit seed still end up with different lists", () => {
  const shaped = (profileId: string) =>
    names(selectStableVoices(HOST_VOICES, voicesSeed("", profileId), "")).join("|");

  assert.notEqual(shaped("profile-a"), shaped("profile-b"));
});

test("voices shaping is off only when the profile turns it off", () => {
  assert.equal(buildVoicesScript(42069, "zh-CN", false), "");
  assert.equal(buildVoicesScript(42069, "zh-CN", false).includes("getVoices"), false);
  assert.notEqual(buildVoicesScript(42069, "zh-CN", true), "");
});

// The script is a serialized copy of the module's own algorithm, so these run it inside a minimal
// page realm and compare it to what selectStableVoices computes; a drift between the two fails here.

type VoicesPage = {
  voices: () => TestVoice[];
  evaluate: <Value>(source: string) => Value;
};

function createVoicesPage(hostVoices: TestVoice[]): VoicesPage {
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(
    `function SpeechSynthesis() {}
     var HOST_VOICES = ${JSON.stringify(hostVoices)};
     Object.defineProperty(SpeechSynthesis.prototype, "getVoices", {
       value: function getVoices() { return HOST_VOICES; },
       writable: true,
       enumerable: false,
       configurable: true
     });
     window.SpeechSynthesis = SpeechSynthesis;`,
    sandbox,
  );
  return {
    voices: () => vm.runInContext("new SpeechSynthesis().getVoices()", sandbox) as TestVoice[],
    evaluate: <Value>(source: string) => vm.runInContext(source, sandbox) as Value,
  };
}

function runVoicesScript(script: string, hostVoices: TestVoice[] = HOST_VOICES): VoicesPage {
  const page = createVoicesPage(hostVoices);
  page.evaluate(script);
  return page;
}

test("the running script returns exactly the subset the module computes", () => {
  const seed = voicesSeed("42069", "profile-a");
  const page = runVoicesScript(buildVoicesScript(seed, "zh-CN"));

  assert.deepEqual(names(page.voices()), names(selectStableVoices(HOST_VOICES, seed, "zh-CN")));
  // The screenshot the panel shows and the page's own answer come from one implementation.
  assert.deepEqual(
    names(runVoicesScript(buildVoicesScript(7, "")).voices()),
    names(selectStableVoices(HOST_VOICES, 7, "")),
  );
});

test("the replaced method still reports itself as native", () => {
  const page = runVoicesScript(buildVoicesScript(7, ""));
  page.evaluate("function untouched(a) { return a; }");

  assert.equal(
    page.evaluate("Function.prototype.toString.call(new SpeechSynthesis().getVoices)"),
    "function getVoices() { [native code] }",
  );
  assert.equal(
    page.evaluate("new SpeechSynthesis().getVoices.toString()"),
    "function getVoices() { [native code] }",
  );
  // The proxy itself must report as native too, or the proxy's own fingerprint betrays the masking.
  assert.equal(
    page.evaluate("Function.prototype.toString.call(Function.prototype.toString)"),
    "function toString() { [native code] }",
  );
  assert.equal(page.evaluate("Function.prototype.toString.length"), 0);
  assert.equal(page.evaluate("Function.prototype.toString.name"), "toString");
  assert.equal(page.evaluate("new SpeechSynthesis().getVoices.length"), 0);
  assert.equal(page.evaluate("new SpeechSynthesis().getVoices.name"), "getVoices");
});

test("the replaced method is not constructible, like a native WebIDL operation", () => {
  const page = runVoicesScript(buildVoicesScript(7, ""));

  // A native operation has exactly length and name; a plain function expression also carries an own
  // "prototype" and can be invoked with new. Either tell is a single line for a page to probe, and it
  // would look the same in every environment because shaping defaults on.
  assert.equal(
    page.evaluate("Object.getOwnPropertyNames(new SpeechSynthesis().getVoices).join(',')"),
    "length,name",
  );
  assert.equal(
    page.evaluate("Object.prototype.hasOwnProperty.call(new SpeechSynthesis().getVoices, 'prototype')"),
    false,
  );
  assert.equal(
    page.evaluate(
      "var constructible = true; try { new (new SpeechSynthesis().getVoices)(); } catch (error) { constructible = false; } constructible",
    ),
    false,
  );
  // The thrown value is a TypeError, not some incidental failure.
  assert.equal(
    page.evaluate(
      "var wrongError = true; try { new (new SpeechSynthesis().getVoices)(); } catch (error) { wrongError = !(error instanceof TypeError); } wrongError",
    ),
    false,
  );
});

test("every other function keeps its real source and behavior", () => {
  const page = runVoicesScript(buildVoicesScript(7, ""));

  assert.equal(
    page.evaluate("function untouched(a) { return a; } Function.prototype.toString.call(untouched)"),
    "function untouched(a) { return a; }",
  );
  assert.equal(
    page.evaluate("(function () {}).toString()"),
    "function () {}",
  );
  assert.equal(page.evaluate("Object.prototype.toString.call([])"), "[object Array]");
  assert.equal(page.evaluate("String(function untouched() {})"), "function untouched() {}");
});

test("the installed property keeps the original descriptor and arrays still come back", () => {
  const page = runVoicesScript(buildVoicesScript(7, ""));

  assert.equal(page.evaluate("Object.getOwnPropertyDescriptor(SpeechSynthesis.prototype, 'getVoices').enumerable"), false);
  assert.equal(page.evaluate("Object.getOwnPropertyDescriptor(SpeechSynthesis.prototype, 'getVoices').configurable"), true);
  assert.equal(page.evaluate("Object.getOwnPropertyDescriptor(SpeechSynthesis.prototype, 'getVoices').writable"), true);
  assert.equal(page.evaluate("Array.isArray(new SpeechSynthesis().getVoices())"), true);

  // The instance surface the page already had keeps working: getVoices is callable and the voices
  // changed handler is untouched.
  assert.equal(
    page.evaluate("var instance = new SpeechSynthesis(); instance.onvoiceschanged = function () {}; typeof instance.onvoiceschanged"),
    "function",
  );
  assert.ok(page.voices().length > 0);
});

test("a page without SpeechSynthesis is left completely alone", () => {
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext("function other() {}", sandbox);
  const before = vm.runInContext("Function.prototype.toString.call(other)", sandbox);

  vm.runInContext(buildVoicesScript(7, ""), sandbox);

  assert.equal(vm.runInContext("Function.prototype.toString.call(other)", sandbox), before);
  assert.equal(vm.runInContext("typeof window.SpeechSynthesis", sandbox), "undefined");
});

test("an interface without a getVoices method is left alone", () => {
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext("function SpeechSynthesis() {} window.SpeechSynthesis = SpeechSynthesis;", sandbox);

  vm.runInContext(buildVoicesScript(7, ""), sandbox);

  assert.equal(vm.runInContext("typeof SpeechSynthesis.prototype.getVoices", sandbox), "undefined");
});

test("a prototype patch that cannot be installed leaves the realm untouched", () => {
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  // A non-writable, non-configurable getVoices is what makes the install fail (stock Blink methods are
  // configurable, so the path is latent): Object.defineProperty cannot change its value.
  vm.runInContext(
    `function SpeechSynthesis() {}
     var HOST_VOICES = ${JSON.stringify(HOST_VOICES)};
     Object.defineProperty(SpeechSynthesis.prototype, "getVoices", {
       value: function getVoices() { return HOST_VOICES; },
       writable: false,
       enumerable: false,
       configurable: false
     });
     window.SpeechSynthesis = SpeechSynthesis;`,
    sandbox,
  );
  const beforeToString = vm.runInContext("Function.prototype.toString", sandbox);
  const beforeGetVoices = vm.runInContext("SpeechSynthesis.prototype.getVoices", sandbox);
  const beforeNames = vm.runInContext("Object.getOwnPropertyNames(Function.prototype).join(',')", sandbox);

  vm.runInContext(buildVoicesScript(7, ""), sandbox);

  // Same function objects, not merely equivalent ones: a failed install must leave neither the hook nor
  // the toString proxy behind, and a proxy left over is exactly the tell the masking exists to remove.
  assert.equal(vm.runInContext("Function.prototype.toString", sandbox), beforeToString);
  assert.equal(vm.runInContext("SpeechSynthesis.prototype.getVoices", sandbox), beforeGetVoices);
  assert.equal(vm.runInContext("Object.getOwnPropertyNames(Function.prototype).join(',')", sandbox), beforeNames);
  // No masking survived either: the untouched method still reports its real source.
  assert.notEqual(vm.runInContext("SpeechSynthesis.prototype.getVoices.toString()", sandbox), "function getVoices() { [native code] }");
  assert.deepEqual(names(vm.runInContext("new SpeechSynthesis().getVoices()", sandbox)), names(HOST_VOICES));
});

test("a failed toString patch takes the already-installed hook back out", () => {
  const page = createVoicesPage(HOST_VOICES);
  // A frozen Function.prototype.toString makes the masking proxy impossible after the hook is in place.
  page.evaluate(
    `Object.defineProperty(Function.prototype, "toString", { value: Function.prototype.toString, writable: false, enumerable: false, configurable: false })`,
  );
  const beforeToString = page.evaluate("Function.prototype.toString");
  const beforeGetVoices = page.evaluate("SpeechSynthesis.prototype.getVoices");

  page.evaluate(buildVoicesScript(7, ""));

  assert.equal(page.evaluate("Function.prototype.toString"), beforeToString);
  // The hook must not survive without its masking: an unfaked toString on the replaced method is a
  // one-line probe.
  assert.equal(page.evaluate("SpeechSynthesis.prototype.getVoices"), beforeGetVoices);
  assert.deepEqual(names(page.voices()), names(HOST_VOICES));
});

test("a rolled-back hook leaves no own property on an interface that inherited getVoices", () => {
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  // The interface inherits getVoices rather than owning it, so the failed install is what creates the own
  // property. Rolling it back must delete that property, not merely reset its value: the interface has to
  // end up with the same own-property set it started with. Stock Blink owns the method on the interface
  // itself, so the path is latent.
  vm.runInContext(
    `function SpeechSynthesisBase() {}
     SpeechSynthesisBase.prototype.getVoices = function getVoices() { return []; };
     function SpeechSynthesis() {}
     SpeechSynthesis.prototype = Object.create(SpeechSynthesisBase.prototype);
     Object.defineProperty(Function.prototype, "toString", { value: Function.prototype.toString, writable: false, enumerable: false, configurable: false });
     window.SpeechSynthesis = SpeechSynthesis;`,
    sandbox,
  );
  const beforeNames = vm.runInContext("Object.getOwnPropertyNames(SpeechSynthesis.prototype).join(',')", sandbox);

  vm.runInContext(buildVoicesScript(7, ""), sandbox);

  assert.equal(
    vm.runInContext("Object.prototype.hasOwnProperty.call(SpeechSynthesis.prototype, 'getVoices')", sandbox),
    false,
  );
  assert.equal(vm.runInContext("Object.getOwnPropertyNames(SpeechSynthesis.prototype).join(',')", sandbox), beforeNames);
  assert.equal(vm.runInContext("SpeechSynthesis.prototype.getVoices === SpeechSynthesisBase.prototype.getVoices", sandbox), true);
});

test("another realm can read the hook, so profiles leave voices shaping off by default", () => {
  // The masking only exists in the realm that installed it. If this ever reports native code, the
  // default and the help text of the toggle can be reconsidered.
  const page = createVoicesPage(HOST_VOICES);
  page.evaluate(buildVoicesScript(7, ""));
  const getVoices = page.evaluate("SpeechSynthesis.prototype.getVoices");
  const otherRealm = vm.runInContext("Function.prototype.toString", vm.createContext({})) as () => string;
  assert.match(Reflect.apply(otherRealm, getVoices, []), /originalGetVoices/);

  assert.equal(defaultProfile().runtime.voiceSubset, false);
});

test("the voices toggle is kept once chosen, and a value saved while it defaulted to on is not", () => {
  const on = defaultProfile({ runtime: { ...defaultProfile().runtime, voiceSubset: true } });
  assert.equal(normalizeProfile(on).runtime.voiceSubset, true);
  assert.equal(mergeProfile(on, { name: "Renamed" }).runtime.voiceSubset, true);

  // 1.0.24 wrote `voices: true` into every profile, chosen or not.
  for (const voices of [true, false]) {
    const { voiceSubset: _absent, ...runtime } = defaultProfile().runtime;
    const legacy = normalizeProfile({ ...defaultProfile(), runtime: { ...runtime, voices } } as unknown as BrowserProfile);
    assert.equal(legacy.runtime.voiceSubset, false);
    assert.equal(Object.hasOwn(legacy.runtime, "voices"), false);
  }

  const tampered = defaultProfile();
  (tampered.runtime as { voiceSubset: unknown }).voiceSubset = "on";
  assert.equal(normalizeProfile(tampered).runtime.voiceSubset, false);
});
