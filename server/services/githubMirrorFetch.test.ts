import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSettings } from "../../src/shared/settings";
import { applyGithubMirrorFetch, restoreGithubMirrorFetch } from "./githubMirrorFetch";
import { GithubMirrorProbeService } from "./githubMirrorProbeService";

test("applyGithubMirrorFetch rewrites only supported GitHub downloads", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response("ok");
  }) as typeof fetch;

  try {
    applyGithubMirrorFetch(normalizeSettings({
      networkTrace: {
        providerId: "cloudflare-www",
        customProviderUrl: "",
        timeoutSeconds: 8,
        githubMirrorProviderId: "gh-proxy-com",
        customGithubMirrorPrefix: "",
      },
    }));

    // The retired official archive path and the API stay untouched; the Pro checksum manifest does not.
    await fetch("https://cloakbrowser.dev/chromium-v146.0.7680.177.5/cloakbrowser-windows-x64.zip");
    await fetch("https://api.github.com/repos/CloakHQ/cloakbrowser/releases");
    await fetch("https://cloakbrowser.dev/releases/pro/chromium-v156.0.8078.47.1/SHA256SUMS");

    assert.deepEqual(seenUrls, [
      "https://cloakbrowser.dev/chromium-v146.0.7680.177.5/cloakbrowser-windows-x64.zip",
      "https://api.github.com/repos/CloakHQ/cloakbrowser/releases",
      "https://gh-proxy.com/https://github.com/CloakHQ/cloakbrowser/releases/download/chromium-v156.0.8078.47.1-pro/SHA256SUMS",
    ]);
  } finally {
    restoreGithubMirrorFetch();
    globalThis.fetch = originalFetch;
  }
});

test("auto-best mirror resolution rewrites downloads with the fastest successful mirror", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  const service = new GithubMirrorProbeService({
    fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://gh.qfmc0721.cc.cd/")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return new Response(null, { headers: { "content-type": "application/octet-stream" } });
      }
      return new Response("bad", { status: 502 });
    }) as typeof fetch,
  });
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response("ok");
  }) as typeof fetch;

  try {
    const settings = normalizeSettings({
      networkTrace: {
        providerId: "cloudflare-www",
        customProviderUrl: "",
        timeoutSeconds: 8,
        githubMirrorProviderId: "auto-best",
        customGithubMirrorPrefix: "",
      },
    });
    const resolution = await service.resolvePrefix(settings);
    applyGithubMirrorFetch(settings, resolution?.prefix);

    await fetch("https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb");

    assert.equal(resolution?.providerId, "gh-qfmc0721");
    assert.deepEqual(seenUrls, [
      "https://gh.qfmc0721.cc.cd/https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb",
    ]);
  } finally {
    restoreGithubMirrorFetch();
    globalThis.fetch = originalFetch;
  }
});

// An operation wraps fetch for its own lifetime, so the mirror can change while it is buried.
test("turning the mirror off reaches a wrapper another layer sits on top of", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => { seenUrls.push(String(input)); return new Response("ok"); }) as typeof fetch;
  const url = "https://github.com/P3TERX/GeoLite.mmdb/raw/download/GeoLite2-City.mmdb";
  try {
    applyGithubMirrorFetch(normalizeSettings({}), "https://old.example/");
    const buried = globalThis.fetch;
    globalThis.fetch = ((input, init) => buried(input, init)) as typeof fetch;
    applyGithubMirrorFetch(normalizeSettings({ networkTrace: { githubMirrorProviderId: "off" } }));
    globalThis.fetch = buried;
    await fetch(url);
    assert.deepEqual(seenUrls, [url]);
  } finally {
    restoreGithubMirrorFetch();
    globalThis.fetch = originalFetch;
  }
});

test("a checksum manifest a broken mirror cannot serve is fetched from its own address", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { restoreGithubMirrorFetch(); globalThis.fetch = originalFetch; });
  const direct = "https://cloakbrowser.dev/releases/pro/chromium-v156.0.8078.47.1/SHA256SUMS";
  const stalled = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const mirrors: Record<string, (signal: AbortSignal) => Promise<Response>> = {
    "refuses the asset": async () => new Response("forbidden", { status: 403 }),
    "answers with a page": async () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    "is unreachable": async () => { throw new TypeError("fetch failed"); },
    "never answers": stalled,
    "never finishes the body": async (signal) => new Response(new ReadableStream({ start: (controller) => { stalled(signal).catch((error) => controller.error(error)); } })),
  };
  for (const [name, mirror] of Object.entries(mirrors)) for (const asset of [direct, `${direct}.sig`]) {
    await t.test(`${name}: ${asset.slice(asset.lastIndexOf("/") + 1)}`, { timeout: 5_000 }, async (t) => {
      // The mirror's own time limit, without the wait.
      t.mock.method(AbortSignal, "timeout", () => { const controller = new AbortController(); setTimeout(() => controller.abort(new Error("timed out")), 20); return controller.signal; });
      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seenUrls.push(String(input));
        return String(input).startsWith("https://mirror.example/") ? mirror(init!.signal!) : new Response("signed");
      }) as typeof fetch;
      applyGithubMirrorFetch(normalizeSettings({}), "https://mirror.example/");

      const response = await fetch(asset, { signal: new AbortController().signal });

      assert.equal(await response.text(), "signed");
      assert.equal(seenUrls.length, 2);
      assert.equal(seenUrls[1], asset);
      restoreGithubMirrorFetch();
    });
  }
});

test("a mirror that serves the checksum manifest is asked only once, and a refusal at both ends is the direct one", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { restoreGithubMirrorFetch(); globalThis.fetch = originalFetch; });
  const statuses = [200, 403, 503];
  let requests = 0;
  globalThis.fetch = (async () => { requests += 1; return new Response("manifest", { status: statuses.shift() }); }) as typeof fetch;
  applyGithubMirrorFetch(normalizeSettings({}), "https://mirror.example/");
  const manifest = "https://cloakbrowser.dev/releases/pro/chromium-v156.0.8078.47.1/SHA256SUMS";
  assert.equal(await (await fetch(manifest)).text(), "manifest");
  assert.equal(requests, 1);
  assert.equal((await fetch(manifest)).status, 503);
});
