import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { BrowserContext } from "playwright-core";

import { defaultProfile, type BrowserProfile } from "../../src/shared/profile";
import { SessionService, type CloakBrowserModule } from "./sessionService";

const GRACE_MS = 30;

class FakePage extends EventEmitter {
  constructor(private readonly context: FakeContext) {
    super();
  }

  url(): string {
    return "about:blank";
  }

  // Playwright removes the page from its context before it emits "close".
  closeByUser(): void {
    this.context.openPages.delete(this);
    this.emit("close");
  }
}

/**
 * The parts of Playwright's BrowserContext and Browser the launcher uses, with their close semantics: a
 * persistent context closes with its browser, an ephemeral one before the browser has exited.
 */
class FakeContext extends EventEmitter {
  readonly browserEvents = new EventEmitter();
  readonly openPages = new Set<FakePage>();
  readonly initScripts: string[] = [];
  targets: Array<{ type: string; url: string }> = [];
  targetQueries = 0;
  contextCloses = 0;
  browserCloses = 0;
  exitsOnClose = true;
  browserCallError?: Error;
  private closing = false;
  private closed = false;
  private confirmExit!: () => void;
  private readonly exited = new Promise<void>((resolve) => {
    this.confirmExit = resolve;
  });

  constructor(private readonly mode: BrowserProfile["mode"], private readonly initScriptError?: Error) {
    super();
  }

  openPage(): FakePage {
    const page = new FakePage(this);
    this.openPages.add(page);
    this.emit("page", page);
    return page;
  }

  pages(): FakePage[] {
    return [...this.openPages];
  }

  async newPage(): Promise<FakePage> {
    return this.openPage();
  }

  async addInitScript(script: string): Promise<void> {
    if (this.initScriptError) throw this.initScriptError;
    this.initScripts.push(script);
  }

  async close(): Promise<void> {
    this.contextCloses += 1;
    if (this.closing) return;
    this.closing = true;
    if (this.mode === "ephemeral") this.reportClosed();
    if (this.exitsOnClose) this.exit();
    await this.exited;
  }

  browser() {
    if (this.browserCallError) throw this.browserCallError;
    return Object.assign(this.browserEvents, {
      close: async () => {
        this.browserCloses += 1;
        await this.exited;
      },
      newBrowserCDPSession: async () => ({
        send: async () => {
          this.targetQueries += 1;
          return { targetInfos: this.targets };
        },
        detach: async () => undefined,
      }),
    });
  }

  exit(): void {
    this.confirmExit();
    this.reportClosed();
    this.browserEvents.emit("disconnected");
  }

  private reportClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

class FakeBrowserSessionService extends SessionService {
  readonly contexts: FakeContext[] = [];
  initScriptError?: Error;
  browserCallError?: Error;
  exitsOnClose = true;

  protected override closeTimeoutMs(): number {
    return 40;
  }

  protected override lastPageGraceMs(): number {
    return GRACE_MS;
  }

  protected override async loadBrowserModule(): Promise<CloakBrowserModule> {
    const launch = (mode: BrowserProfile["mode"]) => async () => {
      const context = new FakeContext(mode, this.initScriptError);
      context.exitsOnClose = this.exitsOnClose;
      context.browserCallError = this.browserCallError;
      this.contexts.push(context);
      return context as unknown as BrowserContext;
    };
    return {
      launch: async () => {
        throw new Error("unused");
      },
      launchContext: launch("ephemeral"),
      launchPersistentContext: launch("persistent"),
      getDefaultStealthArgs: () => [],
    };
  }

  statusOf(profile: BrowserProfile): string | undefined {
    return this.listSessions().find((session) => session.profileId === profile.id)?.status;
  }
}

async function prepared(context: TestContext, overrides: Partial<BrowserProfile> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cbp-lifecycle-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new FakeBrowserSessionService({
    browserDataDir: root,
    readBinaryInfo: async () => ({ installed: true, binaryPath: "C:/fake/chrome.exe", version: "test" }),
  });
  const profile = defaultProfile({ id: "lifecycle-test", mode: "ephemeral", ...overrides });
  return { service, profile, root };
}

async function launched(context: TestContext, overrides: Partial<BrowserProfile> = {}) {
  const { service, profile, root } = await prepared(context, overrides);
  await service.launchProfile(profile);
  return { service, profile, browser: service.contexts[0]!, root };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await wait(5);
  }
}

for (const mode of ["ephemeral", "persistent"] as const) {
  test(`a second Stop does not confirm the exit of a wedged ${mode} browser`, async (context) => {
    const { service, profile, browser } = await launched(context, { mode });
    browser.exitsOnClose = false;

    const first = await service.stopProfile(profile.id);
    assert.equal(first.status, "error");
    assert.equal(first.closeUnconfirmed, true);
    assert.deepEqual([...service.profileIdsHoldingRuntime()], [profile.id]);
    const second = await service.stopProfile(profile.id);

    assert.equal(second.status, "error");
    assert.equal(second.closeUnconfirmed, true);
    assert.equal(browser.browserCloses, 1);
    assert.deepEqual([...service.profileIdsHoldingRuntime()], [profile.id]);

    browser.exit();
    assert.equal(service.statusOf(profile), "stopped");
    assert.deepEqual([...service.profileIdsHoldingRuntime()], []);
  });

  test(`closing the last window ends the ${mode} session`, async (context) => {
    const { service, profile, browser } = await launched(context, { mode });

    browser.pages()[0]!.closeByUser();
    assert.equal(service.statusOf(profile), "running", "the grace period has to pass first");
    await waitFor(() => service.statusOf(profile) === "stopped");

    assert.equal(browser.contextCloses, 1);
    const session = service.listSessions()[0];
    assert.equal(session?.lastError, undefined);
    assert.ok(session?.events?.some((event) => event.message === "浏览器窗口已关闭"));
  });
}

for (const mode of ["ephemeral", "persistent"] as const) {
  test(`a browser that exits on its own ends the ${mode} session`, async (context) => {
    const { service, profile, browser } = await launched(context, { mode });

    browser.exit();

    assert.equal(service.statusOf(profile), "stopped");
    assert.deepEqual([...service.profileIdsHoldingRuntime()], []);
  });

  test(`a failed init script closes the ${mode} browser and keeps its hold until it exits`, async (context) => {
    const base = defaultProfile();
    const { service, profile } = await prepared(context, { mode, runtime: { ...base.runtime, voiceSubset: true } });
    service.initScriptError = new Error("init script refused");
    service.exitsOnClose = false;

    await assert.rejects(service.launchProfile(profile), /init script refused/);

    const browser = service.contexts[0]!;
    assert.equal(browser.contextCloses, 1);
    assert.equal(service.statusOf(profile), "error");
    assert.deepEqual([...service.profileIdsHoldingRuntime()], [profile.id]);

    browser.exit();
    await waitFor(() => service.profileIdsHoldingRuntime().size === 0);
    assert.equal(service.listSessions()[0]?.lastError, "init script refused");
  });
}

test("a licence denial that blocks every context call still leaves a handle on the browser", async (context) => {
  const { service, profile } = await prepared(context);
  service.browserCallError = new Error("session limit reached");

  await service.launchProfile(profile);
  const browser = service.contexts[0]!;
  browser.exit();

  assert.equal(service.statusOf(profile), "stopped");
});

test("a tab that is replaced within the grace period keeps the session", async (context) => {
  const { service, profile, browser } = await launched(context);

  browser.pages()[0]!.closeByUser();
  await wait(GRACE_MS / 3);
  const replacement = browser.openPage();
  await wait(GRACE_MS * 3);
  assert.equal(service.statusOf(profile), "running");
  assert.equal(browser.targetQueries, 0);

  replacement.closeByUser();
  await waitFor(() => service.statusOf(profile) === "stopped");
});

test("closing one of several tabs keeps the session", async (context) => {
  const { service, profile, browser } = await launched(context);
  browser.openPage();

  browser.pages()[0]!.closeByUser();
  await wait(GRACE_MS * 3);

  assert.equal(service.statusOf(profile), "running");
});

test("a page only the browser knows about keeps the session until it is gone", async (context) => {
  const { service, profile, browser } = await launched(context);
  // A popup whose first response is still pending, or a page of another DevTools client.
  browser.targets = [{ type: "page", url: "https://slow.example/" }];

  browser.pages()[0]!.closeByUser();
  await waitFor(() => browser.targetQueries >= 2);
  assert.equal(service.statusOf(profile), "running");

  browser.targets = [
    { type: "service_worker", url: "chrome-extension://abc/sw.js" },
    { type: "page", url: "chrome://omnibox-popup.top-chrome/" },
  ];
  await waitFor(() => service.statusOf(profile) === "stopped");
});

test("an environment with a remote debugging port is never closed for having no page", async (context) => {
  const base = defaultProfile();
  const { service, profile, browser } = await launched(context, {
    runtime: { ...base.runtime, extraArgs: ["--remote-debugging-port=9222"] },
  });

  browser.pages()[0]!.closeByUser();
  await wait(GRACE_MS * 3);

  assert.equal(service.statusOf(profile), "running");
  assert.equal(browser.targetQueries, 0);
});

test("a window closed after a relaunch cannot end the newer session", async (context) => {
  // Persistent, because only its context stays open, and watched, while the browser fails to exit.
  const { service, profile, browser } = await launched(context, { mode: "persistent" });
  browser.exitsOnClose = false;
  await service.stopProfile(profile.id);
  await service.launchProfile(profile);

  browser.pages()[0]!.closeByUser();
  await waitFor(() => browser.targetQueries >= 1);
  await wait(GRACE_MS);

  assert.equal(service.statusOf(profile), "running");
  assert.equal(service.contexts[1]!.contextCloses, 0);
});

test("resetting the identity and every ephemeral launch give the page a new voice subset", async (context) => {
  const base = defaultProfile();
  const relaunchScripts = async (mode: BrowserProfile["mode"], between: (dataDir: string) => Promise<void>) => {
    const { service, profile, root } = await launched(context, { mode, runtime: { ...base.runtime, voiceSubset: true } });
    await service.stopProfile(profile.id);
    await between(path.join(root, profile.id));
    await service.launchProfile(profile);
    return service.contexts.map((browser) => browser.initScripts);
  };
  const writeSeed = (seed: string) => async (dataDir: string) => {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, ".cloakbrowser-seed"), `${seed}\n`, "utf8");
  };

  const [stable, relaunched] = await relaunchScripts("persistent", async () => undefined);
  assert.equal(stable?.length, 1);
  assert.deepEqual(relaunched, stable, "an unchanged identity keeps its list");

  const [before, after] = await relaunchScripts("persistent", writeSeed("42069"));
  assert.notDeepEqual(after, before);

  const [first, second] = await relaunchScripts("ephemeral", async () => undefined);
  assert.equal(second?.length, 1);
  assert.notDeepEqual(second, first);
});
