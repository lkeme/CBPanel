import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import { startPanelHarness, type PanelHarness } from "./testing/httpHarness";

/** Which callers the running server answers. `fetch` cannot send a foreign Host, so requests are raw. */

let panel: PanelHarness;

before(async () => {
  panel = await startPanelHarness({ env: { CBPANEL_ALLOWED_HOSTS: "panel.example" } });
});

after(async () => {
  await panel?.dispose();
});

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

function send(target: PanelHarness, method: string, route: string, headers: Record<string, string> = {}, body = ""): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(route, target.baseUrl), { method, headers, timeout: 30_000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("timeout", () => request.destroy(new Error(`${method} ${route} timed out`)));
    request.on("error", reject);
    request.end(body);
  });
}

function port(target: PanelHarness): string {
  return new URL(target.baseUrl).port;
}

test("a rebound hostname can neither read nor write", async () => {
  const headers = { host: `evil.example:${port(panel)}`, origin: `http://evil.example:${port(panel)}` };
  for (const [method, route] of [["GET", "/api/settings"], ["GET", "/API/settings"], ["GET", "/api/environments/export?secrets=full"], ["PUT", "/api/settings"], ["POST", "/api/proxies"]]) {
    const response = await send(panel, method, route, { ...headers, "content-type": "application/json" }, method === "GET" ? "" : "{}");
    assert.equal(response.status, 403, `${method} ${route}`);
    assert.equal(JSON.parse(response.body).code, "REQUEST_HOST_NOT_ALLOWED");
  }
});

test("a body-less cross-site POST changes nothing", async () => {
  const orphan = path.join(panel.dataDir, "browser-data", "orphan-cross-site");
  await fs.mkdir(orphan, { recursive: true });
  for (const route of ["/api/environments", "/api/storage/browser-data/prune", "/api/binary/clear-cache", "/api/browser-core/operation/cancel", "/api/browser-core/private/install"]) {
    for (const headers of [
      { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" },
      { origin: "null", "content-type": "text/plain" },
      { origin: "http://localhost:3000", "sec-fetch-site": "cross-site", "content-type": "text/plain" },
    ] as Record<string, string>[]) {
      const response = await send(panel, "POST", route, headers);
      assert.equal(response.status, 403, `${route} from ${headers.origin}`);
      assert.equal(JSON.parse(response.body).code, "REQUEST_ORIGIN_NOT_ALLOWED");
    }
  }
  assert.ok((await fs.stat(orphan)).isDirectory());
  assert.deepEqual(JSON.parse((await send(panel, "GET", "/api/environments")).body), []);
});

test("the panel's own page, configured hosts and scripts keep working", async () => {
  const own = port(panel);
  for (const headers of [
    {},
    { host: `localhost:${own}`, origin: `http://localhost:${own}`, "sec-fetch-site": "same-origin" },
    { host: `[::1]:${own}`, origin: `http://[::1]:${own}`, "sec-fetch-site": "same-origin" },
    { host: "panel.example", origin: "https://panel.example", "sec-fetch-site": "same-origin" },
    { origin: "http://127.0.0.1:5173", "sec-fetch-site": "same-origin" },
    { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" },
  ] as Record<string, string>[]) {
    assert.equal((await send(panel, "GET", "/api/environments/export", headers)).status, 200, JSON.stringify(headers));
    assert.equal((await send(panel, "POST", "/api/storage/browser-data/prune", headers)).status, 200, JSON.stringify(headers));
  }
});

test("the desktop sidecar still answers the Tauri webview and refuses a foreign Host", async () => {
  const desktop = await startPanelHarness({ env: { CBPANEL_SHELL: "desktop", CBPANEL_DESKTOP_TOKEN: "guard-token" } });
  try {
    for (const origin of ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://127.0.0.1:5173"]) {
      const preflight = await send(desktop, "OPTIONS", "/api/state", { origin, "access-control-request-method": "GET" });
      assert.equal(preflight.status, 204, origin);
      const response = await send(desktop, "GET", "/api/desktop/runtime", { origin, "sec-fetch-site": "cross-site", "x-cbpanel-token": "guard-token" });
      assert.equal(response.status, 200, origin);
      assert.equal(response.headers["access-control-allow-origin"], origin);
    }
    assert.equal((await send(desktop, "GET", "/api/state", { "x-cbpanel-token": "guard-token", host: "evil.example" })).status, 403);
    assert.equal((await send(desktop, "GET", "/api/state")).status, 401);
  } finally {
    await desktop.dispose();
  }
});
