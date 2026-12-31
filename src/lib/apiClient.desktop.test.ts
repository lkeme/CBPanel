import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

import { translate, type TranslationKey } from "../i18n";
import { initializeDesktopBridge, workspaceLoadErrorMessage } from "./apiClient";

const t = (key: TranslationKey, params?: Record<string, string | number>): string => translate("zh-CN", key, params);

// The first status is read while the sidecar process still exists. Without looking again, a start that
// failed is reported as an unreachable API, and the reason the shell collected is never shown.
test("a sidecar that exits during startup ends the wait and shows the shell's reason", async () => {
  const names = ["window", "isTauri", "fetch"] as const;
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  define("window", { crypto: globalThis.crypto, setTimeout: globalThis.setTimeout });
  define("isTauri", true);
  define("fetch", async () => { throw new TypeError("fetch failed"); });
  let reads = 0;
  mockIPC((command) => {
    assert.equal(command, "cbpanel_runtime_config");
    reads += 1;
    return {
      shell: "desktop", platform: "linux", chrome: "native", portable: false, dataDir: "/data",
      apiBaseUrl: "http://127.0.0.1:1", apiToken: "token",
      sidecar: reads < 3 ? { status: "ready", detail: "" } : { status: "error", detail: "exited: file is not a database" },
    };
  });
  try {
    const started = Date.now();
    assert.deepEqual(await initializeDesktopBridge(t, () => {}), {
      title: t("error.desktopRuntimeTitle"),
      detail: "exited: file is not a database",
    });
    assert.ok(Date.now() - started < 5_000);
  } finally {
    clearMocks();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("a refused address is explained instead of blaming a stopped service", () => {
  const refused = Object.assign(new Error("server text"), { code: "REQUEST_HOST_NOT_ALLOWED", params: { host: "panel.example" } });
  assert.equal(workspaceLoadErrorMessage(refused, t), t("error.requestHostNotAllowed", { host: "panel.example" }));
  assert.equal(workspaceLoadErrorMessage(Object.assign(new Error("x"), { code: "REQUEST_ORIGIN_NOT_ALLOWED" }), t), t("error.requestOriginNotAllowed"));
  assert.equal(workspaceLoadErrorMessage(new Error("down"), t), t("error.workspaceLoadFailedDetail", { message: "down" }));
});
