import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

type SecurityConfig = {
  csp: Record<string, string>;
  dangerousDisableAssetCspModification: unknown;
};

async function readSecurity(): Promise<SecurityConfig> {
  const raw = await fs.readFile(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8");
  return (JSON.parse(raw) as { app: { security: SecurityConfig } }).app.security;
}

const sources = (value: string | undefined) => (value ?? "").split(/\s+/).filter(Boolean);

test("the desktop CSP runs only bundled scripts", async () => {
  const security = await readSecurity();
  assert.deepEqual(sources(security.csp["script-src"]), ["'self'"]);
  assert.deepEqual(sources(security.csp["default-src"]), ["'self'"]);
  assert.deepEqual(sources(security.csp["object-src"]), ["'none'"]);
  assert.deepEqual(sources(security.csp["base-uri"]), ["'none'"]);
  // Tauri hashes the inline theme script of index.html at build time, unless told to leave script-src
  // alone. Styles are the opposite: a nonce it adds there would switch 'unsafe-inline' off.
  assert.deepEqual(security.dangerousDisableAssetCspModification, ["style-src"]);
});

test("the desktop CSP allows what the panel loads", async () => {
  const { csp } = await readSecurity();
  // The sidecar binds a random loopback port; the other two are Tauri's IPC on macOS/Linux and Windows.
  for (const source of ["http://127.0.0.1:*", "ipc:", "http://ipc.localhost"]) {
    assert.ok(sources(csp["connect-src"]).includes(source), source);
  }
  // Installed icons are data: URLs, catalogue icons and screenshots come from the store's image hosts.
  for (const source of ["'self'", "data:", "https:"]) assert.ok(sources(csp["img-src"]).includes(source), source);
  // Radix and sonner insert <style> elements at run time.
  assert.ok(sources(csp["style-src"]).includes("'unsafe-inline'"));
});

test("index.html keeps to what the CSP can cover", async () => {
  const html = await fs.readFile(path.join(ROOT, "index.html"), "utf8");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["'](?:https?:)?\/\//i);
});
