import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { DEFAULT_APP_SETTINGS } from "../../src/shared/settings";
import {
  normalizeProxyCheckError,
  parseAliyunDnsDetectJsonp,
  parseCloudflareTrace,
  parseHeaderIpTraceResponse,
  parseTencentIp2CityJsonp,
  ProxyService,
} from "./proxyService";

test("the SOCKS probe deadline covers a stalled TLS handshake", async () => {
  let receivedTls = false;
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write(Buffer.from([5, 0]));
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        socket.once("data", () => { receivedTls = true; });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const started = Date.now();
    await assert.rejects(new ProxyService().check({
      enabled: true, raw: `socks5://127.0.0.1:${address.port}`,
    }, {
      traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "cloudflare-www", timeoutSeconds: 1 },
    }), /超时/);
    const elapsed = Date.now() - started;
    assert.ok(receivedTls);
    assert.ok(elapsed >= 900 && elapsed < 1800, `expected one timeout, observed ${elapsed}ms`);
  } finally {
    server.close();
  }
});

test("SOCKS checks authenticate and leave hostname resolution to the proxy", async () => {
  let credentials: Buffer | undefined;
  let destination: Buffer | undefined;
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write(Buffer.from([5, 2]));
      socket.once("data", (auth) => {
        credentials = Buffer.from(auth);
        socket.write(Buffer.from([1, 0]));
        socket.once("data", (request) => {
          destination = Buffer.from(request);
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
          socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nip=203.0.113.42\n"));
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const result = await new ProxyService().check({
      enabled: true, raw: `socks5://user:p%40ss@127.0.0.1:${address.port}`,
    }, {
      traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "custom", customProviderUrl: "http://probe.invalid/trace" },
    });
    assert.equal(result.ip, "203.0.113.42");
    assert.deepEqual(credentials, Buffer.from("\x01\x04user\x04p@ss"));
    assert.deepEqual(destination, Buffer.from("\x05\x01\x00\x03\x0dprobe.invalid\x00\x50"));
  } finally {
    server.close();
  }
});

test("format retries and optional geo lookup share the original network deadline", async () => {
  const signals: AbortSignal[] = [];
  const service = new ProxyService({
    checkTrace: async (_proxy, _url, _request, signal) => {
      signals.push(signal);
      return signals.length === 1 ? "invalid" : { headers: { "cdn-user-ip": "203.0.113.42" } };
    },
    geoLookup: async (_ip, signal) => {
      signals.push(signal);
      return undefined;
    },
  });
  const result = await service.check({ enabled: true, raw: "http://proxy.test:8080" }, {
    traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "netease-nosdn" },
  });
  assert.equal(result.ip, "203.0.113.42");
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal && signal === signals[0]));
});

test("ProxyService returns a unified network check result from Cloudflare trace", async () => {
  let checkedProxyUrl = "";
  let checkedProviderUrl = "";
  const service = new ProxyService({
    checkTrace: async (proxyUrl, providerUrl) => {
      checkedProxyUrl = proxyUrl;
      checkedProviderUrl = providerUrl;
      return [
        "fl=35f962",
        "h=www.cloudflare.com",
        "ip=203.0.113.42",
        "loc=US",
        "colo=LAX",
        "http=http/1.1",
        "tls=TLSv1.3",
        "warp=off",
      ].join("\n");
    },
  });

  const result = await service.check({
    enabled: true,
    raw: "http://alice:secret@proxy.example.test:8080",
  }, {
    traceSettings: {
      ...DEFAULT_APP_SETTINGS.networkTrace,
      providerId: "cloudflare-www",
    },
    source: "environment-check",
  });

  assert.equal(checkedProxyUrl, "http://alice:secret@proxy.example.test:8080");
  assert.equal(checkedProviderUrl, "https://ip.skk.moe/cdn-cgi/trace");
  assert.equal(result.ok, true);
  assert.equal(result.ip, "203.0.113.42");
  assert.equal(result.source, "environment-check");
  assert.equal(result.trace?.providerId, "cloudflare-www");
  assert.equal(result.trace?.loc, "US");
  assert.equal(result.trace?.colo, "LAX");
  assert.equal(result.trace?.tls, "TLSv1.3");
  assert.match(result.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("ProxyService accepts Cloudflare trace responses with only ip", async () => {
  const service = new ProxyService({
    checkTrace: async () => "ip=203.0.113.42\n",
  });

  const result = await service.check({
    enabled: true,
    raw: "http://proxy.example.test:8080",
  }, {
    traceSettings: {
      ...DEFAULT_APP_SETTINGS.networkTrace,
      providerId: "cloudflare-www",
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.ip, "203.0.113.42");
  assert.equal(result.trace?.providerId, "cloudflare-www");
  assert.equal(result.trace?.loc, undefined);
  assert.equal(result.trace?.colo, undefined);
});

test("ProxyService uses Tencent JSONP parser and geo enrichment", async () => {
  let checkedProviderUrl = "";
  const service = new ProxyService({
    checkTrace: async (_proxyUrl, providerUrl, request) => {
      checkedProviderUrl = providerUrl;
      assert.equal(request.providerId, "tencent-ip2city");
      assert.equal(request.method, "GET");
      assert.ok(request.callbackName);
      return `${request.callbackName}({"ip":"198.51.100.23","country":"United States","province":"California","city":"Los Angeles","district":"","isp":"ExampleNet"});`;
    },
    geoLookup: async (ip) => {
      assert.equal(ip, "198.51.100.23");
      return { countryCode: "US", countryName: "United States", cityName: "Los Angeles", timezone: "America/Los_Angeles" };
    },
  });

  const result = await service.check({
    enabled: true,
    raw: "http://proxy.example.test:8080",
  }, {
    traceSettings: {
      ...DEFAULT_APP_SETTINGS.networkTrace,
      providerId: "tencent-ip2city",
    },
  });

  assert.match(checkedProviderUrl, /^https:\/\/r\.inews\.qq\.com\/api\/ip2city\?/);
  assert.equal(result.ip, "198.51.100.23");
  assert.equal(result.trace?.providerId, "tencent-ip2city");
  assert.equal(result.trace?.raw?.isp, "ExampleNet");
  assert.equal(result.geo?.countryCode, "US");
  assert.equal(result.geo?.timezone, "America/Los_Angeles");
});

test("ProxyService uses header parser and keeps single selected provider", async () => {
  const service = new ProxyService({
    checkTrace: async (_proxyUrl, providerUrl, request) => {
      assert.equal(providerUrl, "https://necaptcha.nosdn.127.net/ab7f4275c1744aa28e0a8f3a1c58c532.png");
      assert.equal(request.providerId, "netease-nosdn");
      assert.equal(request.method, "HEAD");
      return {
        url: providerUrl,
        status: 200,
        text: "",
        headers: {
          "cdn-user-ip": "192.0.2.55",
        },
      };
    },
    geoLookup: async (ip) => {
      assert.equal(ip, "192.0.2.55");
      return { countryCode: "JP", countryName: "Japan", cityName: "Tokyo" };
    },
  });

  const result = await service.check({
    enabled: true,
    raw: "http://proxy.example.test:8080",
  }, {
    traceSettings: {
      ...DEFAULT_APP_SETTINGS.networkTrace,
      providerId: "netease-nosdn",
    },
  });

  assert.equal(result.ip, "192.0.2.55");
  assert.equal(result.trace?.providerId, "netease-nosdn");
  assert.equal(result.trace?.raw?.ipHeader, "cdn-user-ip");
  assert.equal(result.geo?.countryCode, "JP");
});

test("the geo lookup goes through the proxy under test and never directly", async () => {
  const connects: string[] = [];
  const proxy = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (data) => {
      connects.push(data.toString("latin1").split("\r\n")[0]);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const previous = getGlobalDispatcher();
  const direct = new MockAgent();
  direct.disableNetConnect();
  let directCalls = 0;
  direct.get("https://api.ip.sb").intercept({ path: () => { directCalls += 1; return true; } }).reply(200, { country_code: "US" }).persist();
  setGlobalDispatcher(direct);
  try {
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    const result = await new ProxyService({
      checkTrace: async () => ({ headers: { "cdn-user-ip": "203.0.113.9" } }),
    }).check({ enabled: true, raw: `http://127.0.0.1:${address.port}` }, {
      traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "netease-nosdn" },
    });
    assert.deepEqual(connects, ["CONNECT api.ip.sb:443 HTTP/1.1"]);
    assert.equal(directCalls, 0);
    // A lookup the proxy cannot make is skipped; the exit itself was measured.
    assert.equal(result.ip, "203.0.113.9");
    assert.equal(result.geo, undefined);
  } finally {
    setGlobalDispatcher(previous);
    await direct.close();
    proxy.close();
  }
});

test("parseCloudflareTrace reads key value trace responses", () => {
  assert.deepEqual(parseCloudflareTrace("ip=18.143.185.28\nloc=SG\ncolo=SIN\nuag=a=b\n"), {
    ip: "18.143.185.28",
    loc: "SG",
    colo: "SIN",
    uag: "a=b",
  });
});

test("JSONP parsers map Tencent and Alibaba responses", () => {
  const tencent = parseTencentIp2CityJsonp(
    "cb({\"ip\":\"203.0.113.10\",\"country\":\"Singapore\",\"province\":\"\",\"city\":\"Singapore\",\"district\":\"\",\"isp\":\"ISP\"});",
    "cb",
  );
  assert.equal(tencent.ip, "203.0.113.10");
  assert.equal(tencent.loc, "Singapore / Singapore");
  assert.equal(tencent.geo?.countryName, "Singapore");
  assert.equal(tencent.raw.isp, "ISP");

  const aliyun = parseAliyunDnsDetectJsonp(
    "jsonp123({\"content\":{\"localIp\":\"198.51.100.9\",\"ipCountry\":\"China\",\"ipProvince\":\"Shanghai\",\"ipCity\":\"Shanghai\"}});",
    "jsonp123",
  );
  assert.equal(aliyun.ip, "198.51.100.9");
  assert.equal(aliyun.loc, "China / Shanghai / Shanghai");
  assert.equal(aliyun.raw["content.localIp"], "198.51.100.9");
});

test("header parser extracts NetEase and static resource IP headers", () => {
  const netease = parseHeaderIpTraceResponse({
    url: "https://necaptcha.nosdn.127.net/asset.png",
    status: 200,
    text: "",
    headers: { "cdn-user-ip": "203.0.113.77" },
  });
  assert.equal(netease.ip, "203.0.113.77");
  assert.equal(netease.raw.ipHeader, "cdn-user-ip");

  const staticHeader = parseHeaderIpTraceResponse({
    url: "https://perfops.byte-test.com/500b-bench.jpg",
    status: 200,
    text: "",
    headers: { "x-response-cinfo": "edge=abc; client=198.51.100.88; region=us" },
  });
  assert.equal(staticHeader.ip, "198.51.100.88");
  assert.equal(staticHeader.raw.ipHeader, "x-response-cinfo");
});

test("header parser recognises IPv6 exits in the forms they are written in", () => {
  const read = (value: string) => parseHeaderIpTraceResponse({ url: "https://x.test/", text: "", headers: { "cdn-user-ip": value } }).ip;
  assert.equal(read("2606:4700:4700::1111"), "2606:4700:4700::1111");
  assert.equal(read("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2:3:4:5:6");
  assert.equal(read("edge=abc; client=[2001:db8:1:2::5]:443; region=us"), "2001:db8:1:2::5");
  assert.equal(read("2001:db8::1, 198.51.100.88"), "198.51.100.88", "an IPv4 address still wins");
  assert.equal(read("std::string at 12:30:45 ::"), undefined);
});

test("ProxyService rejects incomplete proxy settings", async () => {
  const service = new ProxyService();

  await assert.rejects(
    service.check({ enabled: true, host: "", port: "" }),
    (error) => {
      assert.equal((error as { status?: number }).status, 400);
      return true;
    },
  );
});

// The launch-geoip path answers a different question from check(): not "what does the trace provider
// see" but "what would a geoip: true launch inject". So the timezone and locale must come from the
// browser core's own GeoLite2 cache, and geoLookup — the third-party service check() enriches with —
// must not be consulted at all.
test("ProxyService resolves the timezone and locale a geoip launch would inject", async () => {
  let geoLookupCalls = 0;
  let requestedDbPath: string | undefined = "unset";
  const service = new ProxyService({
    checkTrace: async () => "ip=203.0.113.42\nloc=JP\ncolo=NRT\n",
    geoLookup: async () => {
      geoLookupCalls += 1;
      return { countryCode: "US", timezone: "America/New_York" };
    },
    readLaunchGeo: async (dbPath, ip) => {
      requestedDbPath = dbPath;
      assert.equal(ip, "203.0.113.42");
      return { timezone: "Asia/Tokyo", locale: "ja-JP", countryCode: "JP" };
    },
  });

  const result = await service.resolveLaunchGeo({
    enabled: true,
    raw: "http://proxy.example.test:8080",
  }, {
    traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "cloudflare-www" },
    geoipDbPath: "C:/cache/geoip/GeoLite2-City.mmdb",
  });

  assert.equal(result.ok, true);
  assert.equal(result.source, "launch-geoip");
  assert.equal(result.ip, "203.0.113.42");
  assert.equal(result.geo?.timezone, "Asia/Tokyo");
  assert.equal(result.geo?.locale, "ja-JP");
  assert.equal(result.geo?.countryCode, "JP");
  assert.equal(requestedDbPath, "C:/cache/geoip/GeoLite2-City.mmdb");
  assert.equal(geoLookupCalls, 0);
  // The provider that produced the exit IP stays on the result, so the panel can still say where the
  // IP came from even though the timezone/locale did not come from there.
  assert.equal(result.trace?.providerId, "cloudflare-www");
  assert.equal(result.trace?.loc, "JP");
});

test("ProxyService fails launch GeoIP when the database cannot resolve required values", async () => {
  const service = new ProxyService({
    checkTrace: async () => "ip=198.51.100.7\n",
    readLaunchGeo: async () => {
      throw Object.assign(new Error("GeoIP resolution failed: GeoIP database is unavailable"), {
        code: "GEOIP_RESOLUTION_FAILED",
        status: 502,
      });
    },
  });

  await assert.rejects(
    service.resolveLaunchGeo({ enabled: true, raw: "http://proxy.example.test:8080" }, {
      traceSettings: { ...DEFAULT_APP_SETTINGS.networkTrace, providerId: "cloudflare-www" },
    }),
    (error) => {
      assert.equal((error as { code?: string }).code, "GEOIP_RESOLUTION_FAILED");
      return true;
    },
  );
});

test("ProxyService normalizes an exit probe failure on the launch-geoip path too", async () => {
  const service = new ProxyService({
    checkTrace: async () => {
      throw new Error("Socket closed");
    },
  });

  await assert.rejects(
    service.resolveLaunchGeo({ enabled: true, raw: "http://proxy.example.test:8080" }),
    (error) => {
      assert.equal((error as { code?: string }).code, "PROXY_CHECK_FAILED");
      assert.match((error as Error).message, /代理连接已关闭/);
      return true;
    },
  );
});

test("ProxyService rejects incomplete proxy settings on the launch-geoip path", async () => {
  const service = new ProxyService();

  await assert.rejects(
    service.resolveLaunchGeo({ enabled: true, host: "", port: "" }),
    (error) => {
      assert.equal((error as { status?: number }).status, 400);
      return true;
    },
  );
});

test("normalizeProxyCheckError hides low-level socket failures", () => {
  const error = normalizeProxyCheckError(new Error("Socket closed"));

  assert.equal((error as { status?: number }).status, 502);
  assert.equal((error as { code?: string }).code, "PROXY_CHECK_FAILED");
  assert.match(error.message, /代理连接已关闭/);
  assert.match(normalizeProxyCheckError(new Error("other side closed")).message, /代理连接已关闭/);
  assert.match(normalizeProxyCheckError(new Error("No acceptable authentication method")).message, /代理拒绝了账号密码/);
});
