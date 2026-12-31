import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { normalizeSettings } from "../../src/shared/settings";
import { SqlitePanelRepository } from "../storage/sqliteStore";
import { createCrx3VerifierForTesting } from "./crx3Verifier";
import { ExtensionAcquisitionError } from "./extensionAcquisitionService";
import { ExtensionAcquisitionSessionService } from "./extensionAcquisitionSessionService";
import type { ArtifactProvider } from "./extensionProviders/types";
import { createSyntheticStoreCrx3 } from "../testing/crx3Fixture";

test("acquisition session exposes only verified facts and is consumed exactly once", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3({
    name: "Verified Test Extension",
    permissions: ["storage"],
    hostPermissions: ["https://example.test/*"],
  });
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  let committedSessionId: string | undefined;
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({ extensionAcquisition: { artifactProviderId: "chrome-web-store" } }),
    verifyFile: verifier.verifyFile,
    commitPrepared: async (acquisition) => {
      committedSessionId = acquisition.sessionId;
      return repository.createExtension({
        name: acquisition.package.name,
        sourceKind: "local-crx",
        sourceUrl: acquisition.artifactPath,
        version: acquisition.package.version,
        manifestVersion: acquisition.package.manifestVersion,
        permissions: acquisition.package.permissions,
        hostPermissions: acquisition.package.hostPermissions,
        optionalPermissions: acquisition.package.optionalPermissions,
        optionalHostPermissions: acquisition.package.optionalHostPermissions,
        permissionRisks: acquisition.package.permissionRisks,
        installState: "installed",
        localPath: acquisition.stagedRoot,
      });
    },
  });
  await service.initialize();

  await assert.rejects(
    service.create({
      namespace: "chrome-web-store",
      storeId: fixture.storeId,
      artifactProviderId: "crxsoso",
      purpose: "install",
    }),
    (error: unknown) => error instanceof ExtensionAcquisitionError
      && error.code === "ARTIFACT_PROVIDER_DISABLED",
    "a session cannot bypass the selected global download channel",
  );

  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "install",
  });
  assert.ok(created.status === "created" || created.status === "downloading");
  const ready = await waitForStatus(service, created.sessionId, "ready");
  assert.equal(ready.report?.identity.matches, true);
  assert.equal(ready.report?.identity.proofDerivedStoreId, fixture.storeId);
  assert.equal(ready.report?.verification.developerKeySha256, fixture.developerSpkiSha256);
  assert.equal(ready.report?.package.name, "Verified Test Extension");
  assert.deepEqual(ready.report?.permissions, ["storage"]);
  assert.deepEqual(ready.report?.hostPermissions, ["https://example.test/*"]);
  assert.equal(JSON.stringify(ready).includes(directory), false);
  assert.equal(JSON.stringify(ready).includes("artifact.crx"), false);

  const confirmed = await service.confirm(created.sessionId, {
    disposition: "create",
    environmentIds: [],
  });
  assert.equal(confirmed.session.status, "consumed");
  assert.equal(committedSessionId, created.sessionId);
  await assert.rejects(
    service.confirm(created.sessionId, { disposition: "create" }),
    (error: unknown) => error instanceof ExtensionAcquisitionError && error.code === "ACQUISITION_SESSION_CONSUMED",
  );
  assert.equal(await exists(path.join(directory, "extension-acquisitions", created.sessionId)), false);
  repository.close();
});

test("duplicate metadata-only records remain explicit eligible upgrade targets", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3({ name: "Duplicate metadata" });
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const listingUrl = `https://chromewebstore.google.com/detail/${fixture.storeId}`;
  for (const id of ["extension-metadata-a", "extension-metadata-b"]) {
    await repository.createExtension({
      id,
      name: `Metadata ${id.at(-1)}`,
      sourceKind: "chrome-web-store",
      sourceUrl: "",
      storeId: fixture.storeId,
      storeUrl: listingUrl,
      storeIdentity: {
        namespace: "chrome-web-store",
        storeId: fixture.storeId,
        listingUrl,
      },
      installState: "metadata-only",
      status: "disabled",
    });
  }
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  let selectedTarget: string | undefined;
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({ extensionAcquisition: { artifactProviderId: "chrome-web-store" } }),
    verifyFile: verifier.verifyFile,
    commitPrepared: async (_acquisition, request) => {
      selectedTarget = request.targetExtensionId;
      return (await repository.getExtension(request.targetExtensionId as string))!;
    },
  });
  await service.initialize();

  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "install",
  });
  const ready = await waitForStatus(service, created.sessionId, "ready");
  assert.deepEqual(
    ready.report?.conflicts.map((candidate) => ({
      extensionId: candidate.extensionId,
      matchBy: candidate.matchBy,
      eligible: candidate.eligible,
      blockingReason: candidate.blockingReason,
    })),
    [
      { extensionId: "extension-metadata-a", matchBy: "store-identity", eligible: true, blockingReason: undefined },
      { extensionId: "extension-metadata-b", matchBy: "store-identity", eligible: true, blockingReason: undefined },
    ],
  );
  await service.confirm(created.sessionId, {
    disposition: "upgrade",
    targetExtensionId: "extension-metadata-b",
  });
  assert.equal(selectedTarget, "extension-metadata-b");
  repository.close();
});

test("provider disablement cancels an active download and reclaims its reservation", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  let downloadStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    downloadStarted = resolve;
  });
  const provider: ArtifactProvider = {
    id: "crxsoso",
    offer: (storeId) => ({
      namespace: "chrome-web-store",
      storeId,
      artifactProviderId: "crxsoso",
      format: "crx3",
      providerLabel: "CRX搜搜",
    }),
    resolveCurrent: async (_input, signal) => {
      downloadStarted?.();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(provider),
    readSettings: async () => normalizeSettings({ extensionAcquisition: { artifactProviderId: "crxsoso" } }),
    maxGlobalTempBytes: 1024,
    perSessionTempBytes: 1024,
    commitPrepared: async () => {
      throw new Error("not used");
    },
  });
  await service.initialize();
  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "crxsoso",
    purpose: "install",
  });
  await started;
  service.settingsChanged(normalizeSettings({
    extensionAcquisition: { artifactProviderId: "chrome-web-store" },
  }));
  const cancelled = await waitForStatus(service, created.sessionId, "cancelled");
  assert.equal(cancelled.error?.code, "ARTIFACT_PROVIDER_DISABLED");
  await waitForCondition(async () => !await exists(path.join(directory, "extension-acquisitions", created.sessionId)));
  repository.close();
});

test("selected-channel changes also cancel verification work before it can become ready", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  let notifyVerifying: (() => void) | undefined;
  const verifying = new Promise<void>((resolve) => { notifyVerifying = resolve; });
  let releaseVerification: (() => void) | undefined;
  const verificationReleased = new Promise<void>((resolve) => { releaseVerification = resolve; });
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({
      extensionAcquisition: { artifactProviderId: "chrome-web-store" },
    }),
    verifyFile: async (...args) => {
      notifyVerifying?.();
      await verificationReleased;
      return verifier.verifyFile(...args);
    },
    commitPrepared: async () => {
      throw new Error("not used");
    },
  });
  await service.initialize();
  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "install",
  });
  await verifying;

  service.settingsChanged(normalizeSettings({
    extensionAcquisition: { artifactProviderId: "crxsoso" },
  }));
  releaseVerification?.();

  const cancelled = await waitForStatus(service, created.sessionId, "cancelled");
  assert.equal(cancelled.error?.code, "ARTIFACT_PROVIDER_DISABLED");
  await waitForCondition(async () => !await exists(path.join(directory, "extension-acquisitions", created.sessionId)));
  repository.close();
});

test("selected-channel changes during conflict resolution cannot publish a ready session", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3();
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  let enteredConflictRead: (() => void) | undefined;
  const conflictReadStarted = new Promise<void>((resolve) => { enteredConflictRead = resolve; });
  let releaseConflictRead: (() => void) | undefined;
  const conflictReadReleased = new Promise<void>((resolve) => { releaseConflictRead = resolve; });
  const originalListExtensions = repository.listExtensions.bind(repository);
  (repository as unknown as { listExtensions: () => Promise<unknown> }).listExtensions = async () => {
    enteredConflictRead?.();
    await conflictReadReleased;
    return originalListExtensions();
  };
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({
      extensionAcquisition: { artifactProviderId: "chrome-web-store" },
    }),
    verifyFile: verifier.verifyFile,
    commitPrepared: async () => {
      throw new Error("must not commit an overtaken session");
    },
  });
  await service.initialize();
  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "install",
  });
  await conflictReadStarted;

  service.settingsChanged(normalizeSettings({
    extensionAcquisition: { artifactProviderId: "crxsoso" },
  }));
  releaseConflictRead?.();

  const cancelled = await waitForStatus(service, created.sessionId, "cancelled");
  assert.equal(cancelled.error?.code, "ARTIFACT_PROVIDER_DISABLED");
  assert.equal(cancelled.status, "cancelled");
  repository.close();
});

test("startup sweep treats disk sessions as non-authoritative derived work", async () => {
  const directory = await makeTempDir();
  const root = path.join(directory, "extension-acquisitions");
  await fs.mkdir(path.join(root, "stale-session"), { recursive: true });
  await fs.writeFile(path.join(root, "stale-session", "artifact.crx"), "stale", "utf8");
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const fixture = createSyntheticStoreCrx3();
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: root,
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({ extensionAcquisition: { artifactProviderId: "chrome-web-store" } }),
    commitPrepared: async () => {
      throw new Error("not used");
    },
  });
  await service.initialize();
  assert.deepEqual(await fs.readdir(root), []);
  assert.deepEqual(service.list(), []);

  // A file another process still holds costs disk space, not the start.
  await fs.mkdir(path.join(root, "locked-session"));
  const realRm = fs.rm;
  const realError = console.error;
  const reported: string[] = [];
  fs.rm = async () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); };
  console.error = (message: unknown) => { reported.push(String(message)); };
  try {
    await service.initialize();
  } finally {
    fs.rm = realRm;
    console.error = realError;
  }
  assert.equal(reported.length, 1);
  repository.close();
});

test("update observation refreshes the commit CAS token after its own row write", async () => {
  const directory = await makeTempDir();
  const fixture = createSyntheticStoreCrx3({
    name: "Update Candidate",
    version: "2.0.0",
    permissions: ["storage", "cookies"],
    hostPermissions: ["https://example.test/*", "https://promoted.test/*"],
  });
  const repository = new SqlitePanelRepository({ dataDir: directory });
  const target = await repository.createExtension({
    id: "extension-update-target",
    name: "Update Candidate",
    sourceKind: "local-crx",
    sourceUrl: path.join(directory, "retained.crx"),
    version: "1.0.0",
    permissions: ["storage"],
    hostPermissions: ["https://example.test/*"],
    optionalPermissions: ["cookies"],
    optionalHostPermissions: ["https://promoted.test/*"],
    installState: "installed",
    storeId: fixture.storeId,
    storeUrl: `https://chromewebstore.google.com/detail/${fixture.storeId}`,
    storeIdentity: {
      namespace: "chrome-web-store",
      storeId: fixture.storeId,
      listingUrl: `https://chromewebstore.google.com/detail/${fixture.storeId}`,
    },
    updateProviderId: "chrome-web-store",
    artifactArchivePath: path.join(directory, "retained.crx"),
    sha256: "a".repeat(64),
    manifestSha256: "b".repeat(64),
    provenance: {
      schemaVersion: 1,
      artifact: {
        providerId: "chrome-web-store",
        format: "crx3",
        retained: true,
        sha256: "a".repeat(64),
        size: fixture.bytes.byteLength,
        finalByteHost: "clients2.googleusercontent.com",
        fetchedAt: "2026-08-27T00:00:00.000Z",
      },
      verification: {
        level: "cws-publisher-verified",
        verifiedAt: "2026-08-27T00:00:00.000Z",
        developerKeySha256: fixture.developerSpkiSha256,
        proofDerivedStoreId: fixture.storeId,
        publisherKeySha256: fixture.publisherSpkiSha256,
        publisherTrustRootId: "test-root",
        publisherTrustRootVersion: 1,
        manifestSha256: "b".repeat(64),
        treeSha256: "c".repeat(64),
      },
    },
  });
  const initialUpdatedAt = target.updatedAt;
  let observedUpdatedAt: string | undefined;
  let commitTargetUpdatedAt: string | undefined;
  let expectedObservationRevision = initialUpdatedAt;
  let returnInconsistentRevision = false;
  const verifier = createCrx3VerifierForTesting(fixture.publisherSpkiSha256);
  const service = new ExtensionAcquisitionSessionService({
    acquisitionRoot: path.join(directory, "extension-acquisitions"),
    repository,
    providerRegistry: registryFor(providerFor(fixture.bytes, "chrome-web-store")),
    readSettings: async () => normalizeSettings({ extensionAcquisition: { artifactProviderId: "chrome-web-store" } }),
    verifyFile: verifier.verifyFile,
    recordUpdateObservation: async (targetExtensionId, providerId, observation, expectedUpdatedAt) => {
      assert.equal(targetExtensionId, target.id);
      assert.equal(providerId, "chrome-web-store");
      assert.equal(expectedUpdatedAt, expectedObservationRevision);
      const updated = await repository.updateExtension(target.id, {
        updateState: { ...observation, checkedAt: new Date().toISOString() },
      });
      observedUpdatedAt = updated.updatedAt;
      return returnInconsistentRevision
        ? { ...updated, updatedAt: "2000-01-01T00:00:00.000Z" }
        : updated;
    },
    commitPrepared: async (acquisition) => {
      commitTargetUpdatedAt = acquisition.targetUpdatedAt;
      return target;
    },
  });
  await service.initialize();
  const created = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "update",
    targetExtensionId: target.id,
  });
  const ready = await waitForStatus(service, created.sessionId, "ready");
  assert.equal(ready.status, "ready");
  assert.ok(observedUpdatedAt);
  assert.deepEqual(ready.comparison, { kind: "newer", installedVersion: "1.0.0", packageVersion: "2.0.0" });
  assert.equal((await repository.getExtension(target.id))?.updateState?.availableVersion, "2.0.0");
  assert.equal(commitTargetUpdatedAt, undefined);
  assert.deepEqual(ready.report?.permissionApproval?.added, ["cookies", "https://promoted.test/*"]);
  const permissionApprovalToken = ready.report?.permissionApproval?.token;
  assert.ok(permissionApprovalToken);
  await service.confirm(created.sessionId, {
    disposition: "upgrade",
    targetExtensionId: target.id,
    permissionApprovalToken,
  });
  assert.equal(commitTargetUpdatedAt, observedUpdatedAt);

  const sha = createHash("sha256").update(fixture.bytes).digest("hex");
  for (const [kind, version, digest] of [
    ["current", "2.0", sha],
    ["older", "2.0.1", sha],
    ["repackaged", "2.0.0", "b".repeat(64)],
  ] as const) {
    const installed = await repository.updateExtension(target.id, {
      version, sha256: digest,
      provenance: { ...target.provenance!, artifact: { ...target.provenance!.artifact, sha256: digest } },
    });
    expectedObservationRevision = installed.updatedAt;
    commitTargetUpdatedAt = undefined;
    const check = await service.create({
      namespace: "chrome-web-store", storeId: fixture.storeId, artifactProviderId: "chrome-web-store",
      purpose: "update", targetExtensionId: target.id,
    });
    const result = await waitForStatus(service, check.sessionId, "ready");
    assert.deepEqual(result.comparison, { kind, installedVersion: version, packageVersion: "2.0.0" });
    const observed = await repository.getExtension(target.id);
    assert.equal(observed?.updateState?.status, "idle");
    assert.equal(observed?.updateState?.checkedVersion, "2.0.0");
    assert.equal(Boolean(observed?.updateState?.packageChanged), kind === "repackaged");
    assert.equal(observed?.version, version);
    assert.equal(observed?.lastInstalledAt, installed.lastInstalledAt);
    const request = { targetExtensionId: target.id, permissionApprovalToken: result.report?.permissionApproval?.token };
    await assert.rejects(service.confirm(check.sessionId, { ...request, disposition: "upgrade" }), { code: "ACQUISITION_CONFLICT_TARGET_INVALID" });
    assert.equal(commitTargetUpdatedAt, undefined);
    if (kind === "repackaged") {
      await assert.rejects(service.confirm(check.sessionId, { disposition: "reinstall", targetExtensionId: target.id }), { code: "ACQUISITION_PERMISSION_INCREASE" });
      await service.confirm(check.sessionId, { ...request, disposition: "reinstall" });
      assert.equal(commitTargetUpdatedAt, observedUpdatedAt);
    } else {
      await assert.rejects(service.confirm(check.sessionId, { ...request, disposition: "reinstall" }), { code: "ACQUISITION_CONFLICT_TARGET_INVALID" });
      await service.cancel(check.sessionId);
    }
  }

  expectedObservationRevision = (await repository.getExtension(target.id))!.updatedAt;
  returnInconsistentRevision = true;
  const raced = await service.create({
    namespace: "chrome-web-store",
    storeId: fixture.storeId,
    artifactProviderId: "chrome-web-store",
    purpose: "update",
    targetExtensionId: target.id,
  });
  const rejected = await waitForStatus(service, raced.sessionId, "rejected");
  assert.equal(rejected.error?.code, "ACQUISITION_CONFLICT_TARGET_INVALID");
  repository.close();
});

function providerFor(bytes: Uint8Array, id: "chrome-web-store" | "crxsoso"): ArtifactProvider {
  return {
    id,
    offer: (storeId) => ({
      namespace: "chrome-web-store",
      storeId,
      artifactProviderId: id,
      format: "crx3",
      providerLabel: id,
    }),
    resolveCurrent: async (input, signal) => {
      if (signal.aborted) throw signal.reason;
      await fs.mkdir(path.dirname(input.destinationPath), { recursive: true });
      await fs.writeFile(input.destinationPath, bytes);
      return {
        namespace: "chrome-web-store",
        storeId: input.storeId,
        artifactProviderId: id,
        format: "crx3",
        download: {
          path: input.destinationPath,
          size: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          finalHost: id === "chrome-web-store" ? "clients2.googleusercontent.com" : "c2.crxsoso.com",
          fetchedAt: new Date().toISOString(),
        },
      };
    },
  };
}

function registryFor(provider: ArtifactProvider): { artifact: (id: "chrome-web-store" | "crxsoso") => ArtifactProvider } {
  return {
    artifact: (id) => {
      assert.equal(id, provider.id);
      return provider;
    },
  };
}

async function waitForStatus(
  service: ExtensionAcquisitionSessionService,
  sessionId: string,
  status: "ready" | "cancelled" | "rejected",
): Promise<ReturnType<ExtensionAcquisitionSessionService["get"]>> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const session = service.get(sessionId);
    if (session.status === status) return session;
    if (session.status === "rejected" || session.status === "expired") {
      throw new Error(`Session ended as ${session.status}: ${session.error?.code}`);
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${status}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForCondition(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-acquisition-session-"));
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}
