import fs from "node:fs/promises";
import path from "node:path";

const FILE_TYPE_MASK = 0o170000;
const SYMLINK_TYPE = 0o120000;
const EXECUTABLE_BITS = 0o111;
// "Version made by" hosts whose external attributes carry a Unix mode: Unix and Darwin.
const UNIX_CREATOR_SYSTEMS = new Set([3, 19]);
const MAX_LINK_HOPS = 40;

/**
 * The Unix mode of every ZIP entry in central-directory order, or 0 where the archive records none.
 * fflate walks the same directory but does not expose external attributes; it calls its filter in this
 * order, which is how a caller pairs a mode with the name fflate decoded.
 */
export function zipUnixModes(zipBytes: Uint8Array): number[] {
  const bytes = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const end = bytes.length < 22 ? -1 : bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]), bytes.length - 22);
  if (end < 0) return [];
  let count = bytes.readUInt16LE(end + 8);
  let cursor = bytes.readUInt32LE(end + 16);
  if (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064b50) {
    const zip64End = bytes.readUInt32LE(end - 12);
    if (zip64End + 56 <= bytes.length && bytes.readUInt32LE(zip64End) === 0x06064b50) {
      count = bytes.readUInt32LE(zip64End + 32);
      cursor = bytes.readUInt32LE(zip64End + 48);
    }
  }
  const modes: number[] = [];
  for (let index = 0; index < count && cursor + 46 <= bytes.length; index += 1) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) break;
    modes.push(UNIX_CREATOR_SYSTEMS.has(bytes[cursor + 5]) ? bytes.readUInt32LE(cursor + 38) >>> 16 : 0);
    cursor += 46 + bytes.readUInt16LE(cursor + 28) + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  return modes;
}

export function isSymlinkMode(mode: number): boolean {
  return (mode & FILE_TYPE_MASK) === SYMLINK_TYPE;
}

export function isExecutableMode(mode: number): boolean {
  return !isSymlinkMode(mode) && (mode & EXECUTABLE_BITS) !== 0;
}

/**
 * Rejects an extracted tree holding a symbolic link that leads out of it. Targets are resolved the way
 * the kernel does, one component at a time through other links, because `a/../..` means something else
 * once `a` is itself a link. A dangling link is judged by where it would lead.
 */
export async function assertLinksContained(root: string, unsafeMessage: string): Promise<void> {
  const visit = async (segments: string[]): Promise<void> => {
    for (const entry of await fs.readdir(path.join(root, ...segments), { withFileTypes: true })) {
      if (entry.isDirectory()) await visit([...segments, entry.name]);
      else if (entry.isSymbolicLink() && !(await linkStaysInside(root, segments, entry.name))) {
        throw Object.assign(new Error(unsafeMessage), { status: 400 });
      }
    }
  };
  await visit([]);
}

async function linkStaysInside(root: string, directory: string[], name: string): Promise<boolean> {
  const resolved = [...directory];
  const pending = [name];
  let hops = 0;
  while (pending.length) {
    const segment = pending.shift()!;
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!resolved.length) return false;
      resolved.pop();
      continue;
    }
    const target = await fs.readlink(path.join(root, ...resolved, segment)).catch(() => undefined);
    if (target === undefined) {
      resolved.push(segment);
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS || path.isAbsolute(target)) return false;
    pending.unshift(...target.split(process.platform === "win32" ? /[\\/]/ : "/"));
  }
  return true;
}
