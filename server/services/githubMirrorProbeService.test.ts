import assert from "node:assert/strict";
import test from "node:test";
import { CLOAKBROWSER_GEOIP_DB_URL, XRAY_CORE_MIRROR_PROBE_URL, rewriteGithubDownloadUrl } from "../../src/shared/githubMirror";
import { normalizeSettings } from "../../src/shared/settings";
import { GithubMirrorProbeService, mirrorProbeTargets } from "./githubMirrorProbeService";

function settingsOff() {
  return normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "off",
      customGithubMirrorPrefix: "",
    },
  });
}

test("mirrorProbeTargets returns built-in mirrors and valid custom mirror for all checks", () => {
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "off",
      customGithubMirrorPrefix: "https://mirror.example.com/",
    },
  });

  const targets = mirrorProbeTargets(settings, { providerId: "all" });

  assert.equal(targets.length, 7);
  assert.equal(targets.at(-1)?.providerId, "custom");
  assert.equal(targets.at(-1)?.prefix, "https://mirror.example.com/");
});

test("GithubMirrorProbeService probes GeoIP and Xray assets without downloading either", async () => {
  const seenUrls: string[] = [];
  const service = new GithubMirrorProbeService({
    fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      assert.equal(init?.method, "HEAD");
      if (url.startsWith("https://ghproxy.net/")) {
        return new Response(null, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "70000000" } });
      }
      return new Response("missing", { status: 502 });
    }) as typeof fetch,
  });
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "off",
      customGithubMirrorPrefix: "",
    },
  });

  const response = await service.check(settings, { providerId: "all" });

  assert.equal(response.recommendedProviderId, "ghproxy-net");
  assert.equal(response.results.find((item) => item.providerId === "ghproxy-net")?.ok, true);
  assert.equal(response.targetUrl, CLOAKBROWSER_GEOIP_DB_URL);
  assert.ok(seenUrls.some((url) => url.endsWith(CLOAKBROWSER_GEOIP_DB_URL)));
  assert.ok(seenUrls.some((url) => url.endsWith(XRAY_CORE_MIRROR_PROBE_URL)));
});

test("a mirror that serves GeoIP but refuses release assets is not recommended", async () => {
  const service = new GithubMirrorProbeService({
    fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(CLOAKBROWSER_GEOIP_DB_URL)) {
        return new Response(null, { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "70000000" } });
      }
      return new Response("forbidden", { status: 403 });
    }) as typeof fetch,
  });

  const response = await service.check(settingsOff(), { providerId: "all" });

  const rejected = response.results.find((item) => item.providerId === "gh-proxy-com");
  assert.equal(rejected?.ok, false);
  assert.match(rejected?.error ?? "", /403/);
  assert.equal(response.recommendedProviderId, undefined);
});

test("auto-best probe target checks all built-in mirrors", () => {
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "auto-best",
      customGithubMirrorPrefix: "",
    },
  });

  const targets = mirrorProbeTargets(settings, { providerId: "auto-best" });

  assert.deepEqual(
    targets.map((target) => target.providerId),
    ["gh-proxy-com", "gh-qfmc0721", "g-z321-cc-cd", "github-tbap-top", "gh-proxy-org", "ghproxy-net"],
  );
});

test("GithubMirrorProbeService records failed mirrors without failing the whole check", async () => {
  const service = new GithubMirrorProbeService({
    fetchImpl: (async () => {
      throw new Error("network down");
    }) as typeof fetch,
  });
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "custom",
      customGithubMirrorPrefix: "https://mirror.example.com/",
    },
  });

  const response = await service.check(settings);

  assert.equal(response.results.length, 1);
  assert.equal(response.results[0]?.providerId, "custom");
  assert.equal(response.results[0]?.ok, false);
  assert.equal(response.results[0]?.error, "network down");
});

test("GithubMirrorProbeService reuses recent mirror probe results", async () => {
  let fetchCalls = 0;
  const service = new GithubMirrorProbeService({
    fetchImpl: (async () => {
      fetchCalls += 1;
      return new Response(null, { headers: { "content-type": "application/octet-stream" } });
    }) as typeof fetch,
  });
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "off",
      customGithubMirrorPrefix: "",
    },
  });

  const first = await service.check(settings, { providerId: "all" });
  const second = await service.check(settings, { providerId: "all" });

  assert.equal(fetchCalls, 12);
  assert.deepEqual(second, first);
});

test("GithubMirrorProbeService caches mirror probes by request shape", async () => {
  let fetchCalls = 0;
  const service = new GithubMirrorProbeService({
    fetchImpl: (async () => {
      fetchCalls += 1;
      return new Response(null, { headers: { "content-type": "application/octet-stream" } });
    }) as typeof fetch,
  });
  const settings = normalizeSettings({
    networkTrace: {
      providerId: "cloudflare-www",
      customProviderUrl: "",
      timeoutSeconds: 8,
      githubMirrorProviderId: "off",
      customGithubMirrorPrefix: "https://mirror-one.example.com/",
    },
  });

  await service.check(settings, { providerId: "custom" });
  await service.check(settings, { providerId: "custom" });
  await service.check(settings, {
    providerId: "custom",
    customGithubMirrorPrefix: "https://mirror-two.example.com/",
  });

  assert.equal(fetchCalls, 4);
});

test("GitHub mirror probes use the current GeoIP asset independently of any installed core", () => {
  assert.equal(
    rewriteGithubDownloadUrl(
      CLOAKBROWSER_GEOIP_DB_URL,
      "https://gh-proxy.com/",
    )?.rewrittenUrl,
    `https://gh-proxy.com/${CLOAKBROWSER_GEOIP_DB_URL}`,
  );
});

test("mirror probes reject HTML landing pages, missing types, empty files and failed responses", async () => {
  const settings = normalizeSettings({ networkTrace: { githubMirrorProviderId: "custom", customGithubMirrorPrefix: "https://mirror.example.test/" } });
  for (const [status, headers] of [
    [200, { "content-type": "text/html" }],
    [200, {}],
    [200, { "content-type": "application/octet-stream", "content-length": "0" }],
    [200, { "content-type": "application/octet-stream", "content-length": "unknown" }],
    [403, { "content-type": "application/octet-stream" }],
  ] as Array<[number, Record<string, string>]>) {
    const service = new GithubMirrorProbeService({ fetchImpl: async () => new Response(null, { status, headers }) });
    const response = await service.check(settings);
    assert.equal(response.results[0]?.ok, false);
    assert.equal(response.recommendedProviderId, undefined);
  }
});

test("a server that sends a body to HEAD is cancelled without reading the database", async () => {
  let cancelled = false;
  const service = new GithubMirrorProbeService({ fetchImpl: async (_input, init) => {
    assert.equal(init?.method, "HEAD");
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    return new Response(body, { headers: { "content-type": "application/octet-stream", "content-length": "70000000" } });
  } });
  const response = await service.check(normalizeSettings({ networkTrace: { githubMirrorProviderId: "custom", customGithubMirrorPrefix: "https://mirror.example.test/" } }));
  assert.equal(response.results[0]?.ok, true);
  assert.equal(cancelled, true);
});

const binaryResponse = () => new Response(null, { headers: { "content-type": "application/octet-stream" } });

test("a check in which every mirror failed is repeated soon, a successful one is reused", async (t) => {
  let online = false;
  let fetchCalls = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const service = new GithubMirrorProbeService({ fetchImpl: async () => {
    fetchCalls += 1;
    if (!online) throw new Error("network down");
    return binaryResponse();
  } });
  const settings = normalizeSettings({ networkTrace: { githubMirrorProviderId: "auto-best" } });

  assert.equal(await service.resolvePrefix(settings), undefined);
  const offlineCalls = fetchCalls;
  now += 5_000;
  await service.check(settings, { providerId: "all" });
  assert.equal(fetchCalls, offlineCalls, "an offline panel does not probe on every render");

  online = true;
  now += 30_000;
  assert.ok((await service.check(settings, { providerId: "all" })).recommendedProviderId);
  assert.ok(await service.resolvePrefix(settings));
  const onlineCalls = fetchCalls;
  now += 60_000;
  await service.check(settings, { providerId: "all" });
  assert.equal(fetchCalls, onlineCalls);
});

test("auto-best never follows an unsaved or since replaced custom prefix, nor a single-mirror check", async () => {
  const service = new GithubMirrorProbeService({ fetchImpl: async (input) => {
    if (/^https:\/\/(?:draft|saved)\.example\//.test(String(input))) return binaryResponse();
    return new Response("bad", { status: 502 });
  } });
  const withPrefix = (customGithubMirrorPrefix: string) => normalizeSettings({ networkTrace: { githubMirrorProviderId: "auto-best", customGithubMirrorPrefix } });

  const draft = await service.check(withPrefix(""), { providerId: "all", customGithubMirrorPrefix: "https://draft.example/" });
  assert.equal(draft.recommendedProviderId, "custom");
  assert.equal(await service.resolvePrefix(withPrefix("")), undefined);
  await service.check(withPrefix("https://draft.example/"), { providerId: "custom" });
  assert.equal(await service.resolvePrefix(withPrefix("")), undefined);

  assert.equal((await service.resolvePrefix(withPrefix("https://saved.example/")))?.prefix, "https://saved.example/");
  assert.equal(await service.resolvePrefix(withPrefix("https://broken.example/")), undefined);
});

test("the range fallback applies the header check too and never reads past the first chunk", async () => {
  const settings = normalizeSettings({ networkTrace: { githubMirrorProviderId: "custom", customGithubMirrorPrefix: "https://mirror.example.test/" } });
  const probe = async (headStatus: number, status: number, contentType: string) => {
    let chunks = 0;
    let cancelled = 0;
    const service = new GithubMirrorProbeService({ fetchImpl: async (_input, init) => {
      if (init?.method === "HEAD") return new Response(null, { status: headStatus });
      const body = new ReadableStream({
        pull(controller) { chunks += 1; if (chunks > 20) controller.close(); else controller.enqueue(new Uint8Array(1024)); },
        cancel() { cancelled += 1; },
      }, { highWaterMark: 0 });
      return new Response(body, { status, headers: { "content-type": contentType } });
    } });
    const result = (await service.check(settings)).results[0];
    return { ok: result?.ok, chunks, cancelled };
  };
  for (const headStatus of [403, 405, 501]) assert.equal((await probe(headStatus, 200, "text/html")).ok, false);
  assert.deepEqual(await probe(405, 206, "application/octet-stream"), { ok: true, chunks: 2, cancelled: 2 });
  assert.deepEqual(await probe(405, 200, "application/octet-stream"), { ok: true, chunks: 2, cancelled: 2 }, "a host ignoring the range is cut off after one chunk per asset");
});
