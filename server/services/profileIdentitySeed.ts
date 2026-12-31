import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { identitySource, type BrowserProfile } from "../../src/shared/profile";

/**
 * The per-profile identity file the wrapper writes on the first launch of a persistent profile and
 * reuses on every later one (README: delete it and the next launch picks a new seed).
 */
export const PERSISTENT_SEED_FILE = ".cloakbrowser-seed";

/** The wrapper's own bounds: it discards a file outside them and picks a new seed. */
const SEED_MIN = 10_000;
const SEED_MAX = 99_999;

/** The seed stored for a persistent profile, or undefined when the next launch would create a new one. */
export async function readPersistentSeed(userDataDir: string): Promise<string | undefined> {
  const text = await fs.readFile(path.join(userDataDir, PERSISTENT_SEED_FILE), "latin1").then(
    (value) => value.trim(),
    () => "",
  );
  if (!/^[0-9]+$/.test(text) || Number(text) < SEED_MIN || Number(text) > SEED_MAX) return undefined;
  return String(Number(text));
}

/**
 * A stable text for the identity a started browser runs with, for what the panel derives from it. The
 * wrapper has written the seed file by then. An ephemeral identity is random and known only to the
 * wrapper, so it gets a random text of its own; empty means the profile has no identity to follow.
 */
export async function launchedIdentity(profile: BrowserProfile, userDataDir: string): Promise<string> {
  const source = identitySource(profile);
  if (source.kind === "arg" || source.kind === "stored") return source.value;
  if (profile.mode !== "persistent") return randomUUID();
  return source.kind === "persistent-file" ? await readPersistentSeed(userDataDir) ?? "" : "";
}
