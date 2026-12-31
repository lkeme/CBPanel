import assert from "node:assert/strict";
import test from "node:test";

import type { TextInputDialogState } from "../components/registry/RegistryDialogs";
import { defaultProfile } from "../shared/profile";
import { useProfileUtilityActions } from "./useProfileUtilityActions";

type UtilityOptions = Parameters<typeof useProfileUtilityActions>[0];

for (const failsAt of [undefined, 1]) {
  test(`a batch group edit reads the registry again once${failsAt === undefined ? "" : ", also when it stops halfway"}`, async (context) => {
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    context.after(() => {
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { __CBPANEL_API_BASE_URL__: "http://127.0.0.1:4173", __CBPANEL_API_TOKEN__: "test-token" },
    });

    const events: string[] = [];
    let updates = 0;
    globalThis.fetch = (async () => {
      const failed = updates++ === failsAt;
      events.push(failed ? "failed" : "updated");
      return failed
        ? new Response(JSON.stringify({ error: "refused" }), { status: 500 })
        : new Response(JSON.stringify(defaultProfile()), { status: 200 });
    }) as typeof fetch;

    let dialog: TextInputDialogState = null;
    const ignore = () => undefined;
    const options: UtilityOptions = {
      batchLaunch: async () => undefined,
      batchStop: async () => undefined,
      downloadTextFile: async () => true,
      draft: null,
      importInput: { current: null },
      loadState: async () => events.push("read"),
      locale: "zh-CN",
      selectedProfiles: [defaultProfile({ name: "A" }), defaultProfile({ name: "B" })],
      sessionsByProfileId: new Map(),
      setBusy: ignore,
      setConfirmDialog: ignore,
      setEnvironmentPackageOperation: ignore,
      setSelectedIds: ignore,
      setState: ignore,
      setTextInputDialog: (next) => {
        dialog = next as TextInputDialogState;
      },
      state: null,
      t: (key) => key,
      toast: ignore,
    };
    const actions = useProfileUtilityActions(options);

    await actions.batchGroupOrTag();
    await (dialog as TextInputDialogState)!.onConfirm("New #t2");

    assert.deepEqual(events, ["updated", failsAt === undefined ? "updated" : "failed", "read"]);
  });
}
