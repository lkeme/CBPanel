import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startPanelHarness } from "./testing/httpHarness";

/** How the entry point starts beside another server, and how it ends with the shell that started it. */

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Server = { child: ChildProcess; output: () => string; exited: Promise<number | null> };

function startServer(env: Record<string, string>): Server {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CBPANEL_")));
  const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT_DIR, "server", "index.ts")], {
    cwd: ROOT_DIR,
    env: { ...inherited, CBPANEL_API_ONLY: "1", ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => { output += String(chunk); });
  return { child, output: () => output, exited: once(child, "exit").then(([code]) => code as number | null) };
}

async function printed(server: Server, text: string): Promise<void> {
  while (!server.output().includes(text)) {
    assert.equal(server.child.exitCode, null, server.output());
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function within<T>(promise: Promise<T>, milliseconds: number, message: () => string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message())), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a second server on the same data directory exits before it cleans anything up", async () => {
  const first = await startPanelHarness();
  try {
    const staged = path.join(first.dataDir, "extension-acquisitions", "staged", "package.crx");
    await fs.mkdir(path.dirname(staged), { recursive: true });
    await fs.writeFile(staged, "staged");

    // A different port, so only the lock can stop it.
    const second = startServer({ CBPANEL_DATA_DIR: first.dataDir, PORT: "0" });
    try {
      assert.equal(await within(second.exited, 30_000, second.output), 1);
    } finally {
      second.child.kill("SIGKILL");
    }

    assert.match(second.output(), /Another CBPanel server \(process \d+, http:\/\/127\.0\.0\.1:\d+\) is already using the data directory/);
    assert.doesNotMatch(second.output(), /\n\s+at /);
    assert.equal(await fs.readFile(staged, "utf8"), "staged");
    assert.equal((await first.request("GET", "/api/environments")).status, 200);
  } finally {
    await first.dispose();
  }
});

test("a start beside a server that is finishing a backup after its shell died does not ask to stop it", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-startup-"));
  const release = path.join(dataDir, "release");
  // Holds the export at its last step until the file appears.
  const hold = `
    import fs from "node:fs/promises";
    const { rename } = fs;
    fs.rename = async (source, target) => {
      while (String(target).endsWith(".cbpb") && !(await fs.stat(${JSON.stringify(release)}).catch(() => undefined))) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return rename(source, target);
    };
  `;
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, "close");
  const servers: Server[] = [];
  try {
    const first = startServer({
      CBPANEL_DATA_DIR: dataDir,
      CBPANEL_EXIT_WITH_STDIN: "1",
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hold)}`,
      PORT: String(port),
    });
    servers.push(first);
    await within(printed(first, "CBPanel running at"), 60_000, first.output);
    const outputPath = path.join(dataDir, "held.cbpb");
    const started = await fetch(`http://127.0.0.1:${port}/api/app-backups/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outputPath }),
    });
    assert.equal(started.status, 202);
    await started.arrayBuffer();
    first.child.stdin?.end();
    await within(printed(first, "Waiting for a running data operation"), 30_000, first.output);

    const second = startServer({ CBPANEL_DATA_DIR: dataDir, PORT: "0" });
    servers.push(second);
    assert.equal(await within(second.exited, 30_000, second.output), 1);
    assert.match(second.output(), new RegExp(`process ${first.child.pid}\\) is still finishing a full backup or restore.*Do not stop it`));
    assert.doesNotMatch(second.output(), /Stop it first/);

    await fs.writeFile(release, "");
    assert.equal(await within(first.exited, 30_000, first.output), 0);
    assert.ok((await fs.stat(outputPath)).size > 0);
  } finally {
    for (const server of servers) {
      server.child.kill("SIGKILL");
      await server.exited;
    }
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a busy port is reported in one line", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-startup-"));
  const blocker = net.createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  const { port } = blocker.address() as net.AddressInfo;
  const server = startServer({ CBPANEL_DATA_DIR: dataDir, PORT: String(port) });
  try {
    assert.equal(await within(server.exited, 30_000, server.output), 1);
    assert.match(server.output(), new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is already in use`));
    assert.doesNotMatch(server.output(), /\n\s+at /);
  } finally {
    server.child.kill("SIGKILL");
    blocker.close();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the sidecar stops when the shell's end of stdin closes, and only when asked to watch it", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cbpanel-startup-"));
  const servers: Server[] = [];
  try {
    const web = startServer({ CBPANEL_DATA_DIR: path.join(dataDir, "web"), PORT: "0" });
    servers.push(web);
    web.child.stdin?.end();
    const shell = startServer({
      CBPANEL_DATA_DIR: path.join(dataDir, "desktop"),
      CBPANEL_SHELL: "desktop",
      CBPANEL_DESKTOP_TOKEN: "token",
      CBPANEL_EXIT_WITH_STDIN: "1",
      PORT: "0",
    });
    servers.push(shell);
    await within(Promise.all([printed(web, "CBPanel running at"), printed(shell, "CBPanel running at")]), 60_000, () => `${web.output()}\n${shell.output()}`);
    assert.equal(shell.child.exitCode, null);

    shell.child.stdin?.end();

    assert.equal(await within(shell.exited, 30_000, shell.output), 0);
    assert.equal(web.child.exitCode, null);
  } finally {
    for (const server of servers) {
      server.child.kill("SIGKILL");
      await server.exited;
    }
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
