import fs from "node:fs/promises";

/** Recursive delete that rides out the short-lived handles scanners and indexers hold on Windows. */
export async function removeTree(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
