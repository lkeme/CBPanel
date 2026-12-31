import fs from "node:fs/promises";

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600];

/**
 * Windows antivirus and indexers briefly hold freshly written files open, and renaming them (or the
 * directory they are in) then fails with EPERM, EACCES or EBUSY. Those are retried for about three
 * seconds. Elsewhere the same codes are permanent, so they and every other error are final at once.
 */
export async function renameWithRetry(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (process.platform !== "win32" || delay === undefined || !code || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
