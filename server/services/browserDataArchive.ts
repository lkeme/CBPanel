import fs from "node:fs/promises";
import path from "node:path";
import { type ArchiveEntry, directoryArchiveEntries, pathExists } from "./archiveUtils";

/** Shader caches Chromium keeps directly inside a user data directory. */
const USER_DATA_CACHES = new Set(["ShaderCache", "GrShaderCache", "GraphiteDawnCache"]);

/**
 * Caches Chromium keeps directly inside a profile directory and rebuilds when they are missing. Site
 * storage with a similar name (`Service Worker/CacheStorage`, `Application Cache`) is user data and is
 * deliberately not here.
 */
const PROFILE_CACHES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "Media Cache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
]);

/**
 * Archive entries for one environment's user data directory, without the caches a browser rebuilds. They
 * are matched only at the two levels Chromium puts them, so a same-named folder anywhere else is kept.
 */
export async function browserDataArchiveEntries(userDataDir: string, archiveRoot: string): Promise<ArchiveEntry[]> {
  const profiles = await profileDirectoryNames(userDataDir);
  return directoryArchiveEntries(userDataDir, archiveRoot, (relativePath) => {
    const segments = relativePath.split("/");
    if (segments.length === 1) return USER_DATA_CACHES.has(segments[0]!);
    return segments.length === 2 && profiles.has(segments[0]!) && PROFILE_CACHES.has(segments[1]!);
  });
}

async function profileDirectoryNames(userDataDir: string): Promise<Set<string>> {
  const names = new Set<string>();
  for (const dirent of await fs.readdir(userDataDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    // `--profile-directory` accepts any name, but every profile Chromium has opened holds Preferences.
    if (
      /^(?:Default|Profile \d+|Guest Profile|System Profile)$/.test(dirent.name)
      || await pathExists(path.join(userDataDir, dirent.name, "Preferences"))
    ) {
      names.add(dirent.name);
    }
  }
  return names;
}
