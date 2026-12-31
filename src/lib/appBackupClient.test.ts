import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

import type { ConfirmDialogState } from "../components/ui/ConfirmDialog";
import { useProfileUtilityActions } from "../hooks/useProfileUtilityActions";
import { runAppBackupExport } from "./appBackupClient";

type UtilityOptions = Parameters<typeof useProfileUtilityActions>[0];

test("full backups and environment packages report more than their first warning, but not hundreds", async () => {
  const names = ["window", "isTauri", "fetch"] as const;
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  define("window", { crypto: globalThis.crypto, setTimeout: globalThis.setTimeout, __CBPANEL_API_BASE_URL__: "http://127.0.0.1:1", __CBPANEL_API_TOKEN__: "token" });
  define("isTauri", true);
  let warnings: string[] = [];
  define("fetch", async () => {
    const operation = { id: "operation", status: "succeeded", result: { warnings } };
    return new Response(JSON.stringify({ ...operation, operationId: operation.id, operation }), { status: 200 });
  });
  mockIPC(() => "/backup");
  const shown: string[] = [];
  const context = {
    t: (key: string, params?: Record<string, string | number>) => String(params?.message ?? key),
    toast: (kind: string, text: string) => {
      if (kind !== "success") shown.push(text);
    },
    setBusy: () => undefined,
  };
  let dialog: ConfirmDialogState = null;
  const actions = useProfileUtilityActions({
    ...context,
    loadState: async () => undefined,
    selectedProfiles: [],
    setConfirmDialog: (next: ConfirmDialogState) => {
      dialog = next ?? dialog;
    },
    setEnvironmentPackageOperation: () => undefined,
    setSelectedIds: () => undefined,
  } as unknown as UtilityOptions);
  try {
    for (const run of [
      () => runAppBackupExport({ ...context, setAppBackupOperation: () => undefined }),
      async () => {
        await actions.importEnvironmentPackage();
        await dialog!.onConfirm({});
      },
    ]) {
      for (const count of [2, 300]) {
        warnings = Array.from({ length: count }, (_, index) => `warning ${index}`);
        shown.length = 0;
        await run();
        assert.deepEqual(shown, warnings.slice(0, 5));
      }
    }
  } finally {
    clearMocks();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
