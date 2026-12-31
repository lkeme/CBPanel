import assert from "node:assert/strict";
import test from "node:test";
import React from "react";

import { mount } from "../testing/reactDom";
import type { ExtensionAcquisitionClient } from "../lib/extensionAcquisitionClient";
import { DEFAULT_APP_SETTINGS } from "../shared/settings";
import type { ExtensionAcquisitionSessionView } from "../shared/extensionAcquisition";
import {
  createExtensionAcquisitionController,
  type ExtensionAcquisitionController,
  type ExtensionAcquisitionControllerOptions,
} from "./useExtensionAcquisition";
import { useExtensionAcquisitionOwner } from "./useExtensionAcquisitionOwner";

test("the first visit creates the controller, and an install outlives the view with the owner's current options", async () => {
  const view = { sessionId: "session_12345678901234567890123456789012", purpose: "install", status: "downloading" } as ExtensionAcquisitionSessionView;
  let ready: ((view: ExtensionAcquisitionSessionView) => void) | undefined;
  let polled: AbortSignal | undefined;
  const reloads: string[] = [];
  const handedOut: ExtensionAcquisitionController[] = [];
  const options = (name: string, settings = DEFAULT_APP_SETTINGS.extensionAcquisition): ExtensionAcquisitionControllerOptions => ({
    settings,
    client: {
      createSession: async () => view,
      getSession: (_id: string, signal: AbortSignal) => {
        polled = signal;
        return new Promise<ExtensionAcquisitionSessionView>((resolve) => { ready = resolve; });
      },
      confirmSession: async () => ({ session: { ...view, status: "consumed" }, extension: { id: "extension" } }),
    } as unknown as ExtensionAcquisitionClient,
    pollDelay: async () => undefined,
    reloadState: async () => { reloads.push(name); },
  });

  function View({ owner }: { owner: ReturnType<typeof useExtensionAcquisitionOwner> }) {
    handedOut.push(owner(createExtensionAcquisitionController));
    return null;
  }
  function Root({ current, visiting }: { current: ExtensionAcquisitionControllerOptions; visiting: boolean }) {
    const owner = useExtensionAcquisitionOwner(current);
    return visiting ? React.createElement(View, { owner }) : null;
  }
  // StrictMode as in the application: its extra unmount must not leave the controller suspended.
  const render = (current: ExtensionAcquisitionControllerOptions, visiting: boolean) =>
    React.createElement(React.StrictMode, null, React.createElement(Root, { current, visiting }));

  const root = await mount(render(options("before the visit"), false));
  await root.render(render(options("visit"), true));
  const controller = handedOut[0]!;
  await controller.startSession({
    namespace: "chrome-web-store", storeId: "a".repeat(32), artifactProviderId: "crxsoso", purpose: "install",
  });
  await until(() => Boolean(ready));

  const settings = { ...DEFAULT_APP_SETTINGS.extensionAcquisition, crxsosoDisclosureVersionAccepted: 1 };
  await root.render(render(options("after leaving", settings), false));
  assert.equal(polled!.aborted, false);
  assert.equal(controller.getState().settings.crxsosoDisclosureVersionAccepted, 1);
  ready!({
    ...view,
    status: "ready",
    report: {
      package: {}, permissions: [], hostPermissions: [], optionalPermissions: [], optionalHostPermissions: [],
      permissionRisks: [], discrepancies: [], conflicts: [],
    } as unknown as ExtensionAcquisitionSessionView["report"],
  });
  await until(() => reloads.length > 0);
  assert.deepEqual(reloads, ["after leaving"]);

  await root.render(render(options("return"), true));
  assert.ok(handedOut.every((item) => item === controller));

  ready = undefined;
  await controller.startSession({
    namespace: "chrome-web-store", storeId: "b".repeat(32), artifactProviderId: "crxsoso", purpose: "install",
  });
  await until(() => Boolean(ready));
  await root.unmount();
  assert.equal(polled!.aborted, true, "the owner takes the controller down with it");
});

async function until(condition: () => boolean) {
  for (let index = 0; index < 200 && !condition(); index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition());
}
