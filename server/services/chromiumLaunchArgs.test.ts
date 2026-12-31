import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { getDefaultStealthArgs } from "cloakbrowser";

import { buildLaunchPreview, defaultProfile } from "../../src/shared/profile";
import { buildRegistrationPreflightArgs, explicitLaunchGeo, PLAYWRIGHT_CHROMIUM_SWITCHES } from "./chromiumLaunchArgs";

const USER_DATA_DIR = path.resolve("data/browser-data/preflight-args-test");

// Playwright exports no builder, so the list is evaluated from the installed bundle's own source.
test("the Playwright switch list matches the installed version", async () => {
  const packagePath = createRequire(import.meta.url).resolve("playwright-core/package.json");
  const bundle = await fs.readFile(path.join(path.dirname(packagePath), "lib", "coreBundle.js"), "utf8");
  const start = bundle.indexOf("disabledFeatures = [\n");
  const switches = bundle.indexOf("chromiumSwitches = (options) => [", start);
  const end = bundle.indexOf("].filter(Boolean);", switches);
  assert.ok(start > 0 && switches > start && end > switches, "Playwright's switch list has moved");
  const installed = new Function(
    "process",
    `let disabledFeatures, enabledFeatures, chromiumSwitches;\n${bundle.slice(start, end)}].filter(Boolean);\nreturn chromiumSwitches();`,
  )({ env: {} }) as string[];

  // Refused by the wrapper on every launch (IGNORE_DEFAULT_ARGS): it forces a telltale WebGL renderer.
  const expected = installed.filter((arg) => arg !== "--enable-unsafe-swiftshader");
  assert.deepEqual([...PLAYWRIGHT_CHROMIUM_SWITCHES], expected);
});

test("preflight arguments start from the same defaults as a normal launch", () => {
  const args = buildRegistrationPreflightArgs({
    userDataDir: USER_DATA_DIR,
    wrapperArgs: getDefaultStealthArgs(),
    storedSeed: "42069",
  });

  assert.ok(args.includes("--no-sandbox"));
  assert.ok(args.includes("--disable-background-networking"));
  assert.ok(args.includes("--password-store=basic"));
  assert.ok(args.includes("--use-mock-keychain"));
  assert.deepEqual(args.filter((arg) => arg.startsWith("--fingerprint=")), ["--fingerprint=42069"]);
  assert.ok(buildRegistrationPreflightArgs({ userDataDir: USER_DATA_DIR }).includes("--no-sandbox"));
});

test("profile flags and proxy reach the preflight, but none that would take over its process", () => {
  const base = defaultProfile({ id: "preflight-args-test" });
  const profile = defaultProfile({
    id: base.id,
    proxy: { ...base.proxy, enabled: true, scheme: "http", host: "192.0.2.10", port: "8080", username: "u", password: "p:1", bypass: "localhost" },
    fingerprint: { ...base.fingerprint, seed: "777", timezone: "Asia/Tokyo", locale: "ja-JP", webrtcIp: "auto" },
    runtime: {
      ...base.runtime,
      extraArgs: ["--disable-gpu", "--remote-debugging-port=9222", "--load-extension=/x", "--no-startup-window", "--headless=old", "https://example.com"],
    },
  });
  const args = buildRegistrationPreflightArgs({
    userDataDir: USER_DATA_DIR,
    launchOptions: buildLaunchPreview(profile, USER_DATA_DIR, { extensionPaths: ["/bound/extension"] }).options,
    wrapperArgs: getDefaultStealthArgs(),
    storedSeed: "42069",
  });

  for (const expected of [
    "--proxy-server=http://u:p%3A1@192.0.2.10:8080",
    "--proxy-bypass-list=localhost",
    "--license-route=proxy",
    "--fingerprint=777",
    "--fingerprint-timezone=Asia/Tokyo",
    "--lang=ja-JP",
    "--fingerprint-locale=ja-JP",
    "--disable-gpu",
    "--remote-debugging-port=0",
    "--headless=new",
  ]) assert.ok(args.includes(expected), `${expected} is missing from ${args.join(" ")}`);
  assert.equal(args.some((arg) => /load-extension|extensions-except|no-startup-window|webrtc-ip=auto|example\.com/.test(arg)), false);
  const names = args.map((arg) => arg.split("=", 1)[0]);
  assert.equal(new Set(names).size, names.length, "a repeated switch would leave the winner to Chromium");
});

test("a profile without a proxy adds no proxy switch", () => {
  const args = buildRegistrationPreflightArgs({
    userDataDir: USER_DATA_DIR,
    launchOptions: buildLaunchPreview(defaultProfile({ id: "direct" })).options,
  });
  assert.equal(args.some((arg) => arg.startsWith("--proxy")), false);
});

test("the preflight opens, restores and debugs nothing the profile's flags ask for", () => {
  const base = defaultProfile({ id: "preflight-pages-test" });
  const extraArgs = [
    "--app=https://site.example/",
    "--app-id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "--app-launch-url-for-shortcuts-menu-item=https://site.example/new",
    "--load-and-launch-app=/x",
    "--restore-last-session",
    "-restore-last-session",
    "--Restore-Last-Session",
    "--auto-open-devtools-for-tabs",
    "--remote-debugging-pipe",
    "--remote-debugging-address=0.0.0.0",
    "-remote-debugging-port=9222",
    "--profile-directory=Profile 1",
    "--proxy-bypass-list=*.example",
  ];
  const args = buildRegistrationPreflightArgs({
    userDataDir: USER_DATA_DIR,
    launchOptions: buildLaunchPreview({ ...base, runtime: { ...base.runtime, extraArgs } }, USER_DATA_DIR).options,
  });

  assert.deepEqual(args.filter((arg) => /^-+(app|load-and|restore|auto-open)/i.test(arg)), []);
  assert.deepEqual(args.filter((arg) => arg.includes("remote-debugging")), [
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
  ]);
  assert.ok(args.includes("--profile-directory=Profile 1"));
  assert.ok(args.includes("--proxy-bypass-list=*.example"));
  assert.equal(args.at(-1), "about:blank");
});

test("a custom user agent reaches the preflight and outranks a raw flag, as in the launch", () => {
  const base = defaultProfile({ id: "preflight-user-agent-test" });
  const argsFor = (userAgent: string) => buildRegistrationPreflightArgs({
    userDataDir: USER_DATA_DIR,
    launchOptions: buildLaunchPreview({
      ...base,
      viewport: { ...base.viewport, userAgent },
      runtime: { ...base.runtime, extraArgs: ["--user-agent=Raw/1"] },
    }, USER_DATA_DIR).options,
  }).filter((arg) => arg.startsWith("--user-agent"));

  assert.deepEqual(argsFor("MyUA/1 (X11; Linux)"), ["--user-agent=MyUA/1 (X11; Linux)"]);
  assert.deepEqual(argsFor(""), ["--user-agent=Raw/1"]);
});

test("a timezone or locale set as a raw flag counts as explicit", () => {
  assert.deepEqual(explicitLaunchGeo({ args: ["--disable-gpu"] }), {});
  assert.deepEqual(
    explicitLaunchGeo({ args: ["--lang=fr-FR", "--fingerprint-timezone=Europe/Paris"] }),
    { timezone: "Europe/Paris", locale: "fr-FR" },
  );
  assert.deepEqual(
    explicitLaunchGeo({ timezone: "Asia/Tokyo", locale: "ja-JP", args: ["--lang=fr-FR", "--fingerprint-timezone=Europe/Paris"] }),
    { timezone: "Asia/Tokyo", locale: "ja-JP" },
  );
});
