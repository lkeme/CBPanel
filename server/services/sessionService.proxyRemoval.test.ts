import assert from "node:assert/strict";
import test from "node:test";
import { type BrowserProfile, defaultProfile } from "../../src/shared/profile";
import { SessionService } from "./sessionService";

class RecordingSessionService extends SessionService {
  launches = 0;

  protected override async startRuntime(): Promise<{ close: () => Promise<void>; pageUrl: () => string; ready: Promise<{ warning?: string }> }> {
    this.launches += 1;
    return { close: async () => undefined, pageUrl: () => "about:blank", ready: Promise.resolve({}) };
  }
}

function profileWithRemovedProxy(mode: BrowserProfile["mode"]): BrowserProfile {
  return defaultProfile({
    id: `removed-${mode}`,
    mode,
    proxy: {
      ...defaultProfile().proxy,
      enabled: true,
      removed: { proxyName: "Node A", subscriptionName: "Provider", removedAt: "2026-12-01T00:00:00.000Z" },
    },
  });
}

test("an environment whose proxy was removed is refused before anything is checked or started", async () => {
  const calls: string[] = [];
  const service = new RecordingSessionService({
    browserDataDir: "data/browser-data-test",
    readBinaryInfo: async () => {
      calls.push("binary");
      return { installed: true, binaryPath: "/fake/chrome", version: "test" };
    },
    checkNetwork: async () => {
      calls.push("network");
      return { checkedAt: "2026-12-01T00:00:00.000Z", ok: true, source: "environment-check" };
    },
  });
  for (const mode of ["persistent", "ephemeral"] as const) {
    const profile = profileWithRemovedProxy(mode);
    // Twice: a retry of a failed launch takes the same path.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(service.launchProfile(profile), (error: unknown) => {
        const failure = error as { status?: number; code?: string; params?: unknown };
        assert.equal(failure.status, 409);
        assert.equal(failure.code, "PROXY_REMOVED");
        assert.deepEqual(failure.params, { proxy: "Node A", subscription: "Provider" });
        return true;
      });
    }
    const session = service.listSessions().find((item) => item.profileId === profile.id);
    assert.equal(session?.status, "error");
    assert.match(session?.lastError ?? "", /Node A.*Provider/);
  }
  assert.deepEqual(calls, []);
  assert.equal(service.launches, 0);

  const direct = defaultProfile({ id: "direct", proxy: { ...profileWithRemovedProxy("ephemeral").proxy, enabled: false }, mode: "ephemeral", runtime: { ...defaultProfile().runtime, geoip: false } });
  assert.equal((await service.launchProfile(direct)).status, "running");
  assert.equal(service.launches, 1);
});
