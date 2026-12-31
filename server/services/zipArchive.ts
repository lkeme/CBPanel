import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw, createInflateRaw } from "node:zlib";

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR = 0x07064b50;
const ZIP64_EXTRA_FIELD = 0x0001;
const UTF8_FLAG = 1 << 11;
const ENCRYPTED_FLAGS = (1 << 0) | (1 << 6) | (1 << 13);
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const EOCD_BYTES = 22;
const ZIP64_EOCD_BYTES = 56;
const ZIP64_LOCATOR_BYTES = 20;
const MAX_COMMENT_BYTES = 0xffff;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const UINT32_RANGE = 0x1_0000_0000;
// Deflate can grow incompressible input slightly, so ZIP64 fields are reserved a little below 4 GiB.
const ZIP64_FILE_THRESHOLD = 0xff000000;
const IO_CHUNK_BYTES = 256 * 1024;
const DIRECTORY_CHUNK_BYTES = 1024 * 1024;

export type ZipEntrySource = { bytes: Uint8Array } | { filePath: string; size: number };

export type ZipEntry = {
  readonly name: string;
  readonly rawName: Buffer;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly expandedSize: number;
  readonly externalAttributes: number;
  /** Set while the directory is validated: an archive written by v1.0.24 stores it modulo 4 GiB. */
  localHeaderOffset: number;
  /** First byte that belongs to the next record. */
  boundary: number;
};

/**
 * Writes a ZIP one entry at a time into a seekable file. Sizes and checksum go into the local header
 * instead of a trailing data descriptor, so readers that stream the archive never have to guess where an
 * entry ends — a nested CRX or ZIP is indistinguishable from the next entry to one that does.
 */
export class ZipArchiveWriter {
  private offset = 0;

  private entryCount = 0;

  private directory: Buffer[] = [];

  private readonly stamp = dosTimestamp(new Date());

  constructor(
    private readonly output: FileHandle,
    private readonly options: { forceZip64ForTesting?: boolean } = {},
  ) {}

  get bytesWritten(): number {
    return this.offset;
  }

  async add(name: string, source: ZipEntrySource): Promise<{ expandedSize: number }> {
    const rawName = Buffer.from(name, "utf8");
    if (rawName.byteLength > MAX_UINT16) throw zipUnsupported(`Archive entry name is too long: ${name}`);
    const declaredSize = "bytes" in source ? source.bytes.byteLength : source.size;
    const zip64 = this.options.forceZip64ForTesting === true || declaredSize >= ZIP64_FILE_THRESHOLD;
    const headerOffset = this.offset;
    const headerBytes = LOCAL_HEADER_BYTES + rawName.byteLength + (zip64 ? 20 : 0);
    let position = headerOffset + headerBytes;
    let checksum = 0;
    let expandedSize = 0;
    let compressedSize = 0;
    const input = "bytes" in source
      ? bufferChunks(source.bytes)
      : createReadStream(source.filePath, { highWaterMark: IO_CHUNK_BYTES });
    await pipeline(
      input,
      async function* measure(chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          checksum = crc32(chunk, checksum);
          expandedSize += chunk.byteLength;
          yield chunk;
        }
      },
      createDeflateRaw({ level: 6 }),
      async (chunks: AsyncIterable<Buffer>) => {
        for await (const chunk of chunks) {
          await writeFully(this.output, chunk, position);
          position += chunk.byteLength;
          compressedSize += chunk.byteLength;
        }
      },
    );
    if (!zip64 && (expandedSize >= MAX_UINT32 || compressedSize >= MAX_UINT32)) {
      throw zipInvalid(`File changed while it was being archived: ${name}`);
    }
    await writeFully(
      this.output,
      this.localHeader(rawName, { checksum, compressedSize, expandedSize, zip64 }),
      headerOffset,
    );
    this.directory.push(this.centralHeader(rawName, { checksum, compressedSize, expandedSize, headerOffset, zip64 }));
    this.entryCount += 1;
    this.offset = position;
    return { expandedSize };
  }

  async finish(): Promise<void> {
    const directoryOffset = this.offset;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const flush = async (): Promise<void> => {
      if (pendingBytes === 0) return;
      await writeFully(this.output, Buffer.concat(pending, pendingBytes), this.offset);
      this.offset += pendingBytes;
      pending = [];
      pendingBytes = 0;
    };
    for (const header of this.directory) {
      pending.push(header);
      pendingBytes += header.byteLength;
      if (pendingBytes >= DIRECTORY_CHUNK_BYTES) await flush();
    }
    await flush();
    this.directory = [];
    const directorySize = this.offset - directoryOffset;
    const zip64 = this.options.forceZip64ForTesting === true
      || this.entryCount >= MAX_UINT16
      || directorySize >= MAX_UINT32
      || directoryOffset >= MAX_UINT32;
    const trailer = Buffer.alloc((zip64 ? ZIP64_EOCD_BYTES + ZIP64_LOCATOR_BYTES : 0) + EOCD_BYTES);
    let cursor = 0;
    if (zip64) {
      trailer.writeUInt32LE(ZIP64_END_OF_CENTRAL_DIRECTORY, 0);
      writeUInt64(trailer, ZIP64_EOCD_BYTES - 12, 4);
      trailer.writeUInt16LE(45, 12);
      trailer.writeUInt16LE(45, 14);
      writeUInt64(trailer, this.entryCount, 24);
      writeUInt64(trailer, this.entryCount, 32);
      writeUInt64(trailer, directorySize, 40);
      writeUInt64(trailer, directoryOffset, 48);
      trailer.writeUInt32LE(ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR, 56);
      writeUInt64(trailer, this.offset, 64);
      trailer.writeUInt32LE(1, 72);
      cursor = ZIP64_EOCD_BYTES + ZIP64_LOCATOR_BYTES;
    }
    trailer.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, cursor);
    trailer.writeUInt16LE(zip64 ? MAX_UINT16 : this.entryCount, cursor + 8);
    trailer.writeUInt16LE(zip64 ? MAX_UINT16 : this.entryCount, cursor + 10);
    trailer.writeUInt32LE(zip64 ? MAX_UINT32 : directorySize, cursor + 12);
    trailer.writeUInt32LE(zip64 ? MAX_UINT32 : directoryOffset, cursor + 16);
    await writeFully(this.output, trailer, this.offset);
    this.offset += trailer.byteLength;
  }

  private localHeader(
    rawName: Buffer,
    entry: { checksum: number; compressedSize: number; expandedSize: number; zip64: boolean },
  ): Buffer {
    const header = Buffer.alloc(LOCAL_HEADER_BYTES + rawName.byteLength + (entry.zip64 ? 20 : 0));
    header.writeUInt32LE(LOCAL_FILE_HEADER, 0);
    header.writeUInt16LE(entry.zip64 ? 45 : 20, 4);
    header.writeUInt16LE(UTF8_FLAG, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(this.stamp, 10);
    header.writeUInt32LE(entry.checksum, 14);
    header.writeUInt32LE(entry.zip64 ? MAX_UINT32 : entry.compressedSize, 18);
    header.writeUInt32LE(entry.zip64 ? MAX_UINT32 : entry.expandedSize, 22);
    header.writeUInt16LE(rawName.byteLength, 26);
    header.writeUInt16LE(entry.zip64 ? 20 : 0, 28);
    rawName.copy(header, LOCAL_HEADER_BYTES);
    if (entry.zip64) {
      const extra = LOCAL_HEADER_BYTES + rawName.byteLength;
      header.writeUInt16LE(ZIP64_EXTRA_FIELD, extra);
      header.writeUInt16LE(16, extra + 2);
      writeUInt64(header, entry.expandedSize, extra + 4);
      writeUInt64(header, entry.compressedSize, extra + 12);
    }
    return header;
  }

  private centralHeader(
    rawName: Buffer,
    entry: { checksum: number; compressedSize: number; expandedSize: number; headerOffset: number; zip64: boolean },
  ): Buffer {
    const wideOffset = entry.headerOffset >= MAX_UINT32 || this.options.forceZip64ForTesting === true;
    const wideFields = [
      ...(entry.zip64 ? [entry.expandedSize, entry.compressedSize] : []),
      ...(wideOffset ? [entry.headerOffset] : []),
    ];
    const extraBytes = wideFields.length > 0 ? 4 + (wideFields.length * 8) : 0;
    const header = Buffer.alloc(CENTRAL_HEADER_BYTES + rawName.byteLength + extraBytes);
    const version = extraBytes > 0 ? 45 : 20;
    header.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0);
    header.writeUInt16LE(version, 4);
    header.writeUInt16LE(version, 6);
    header.writeUInt16LE(UTF8_FLAG, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(this.stamp, 12);
    header.writeUInt32LE(entry.checksum, 16);
    header.writeUInt32LE(entry.zip64 ? MAX_UINT32 : entry.compressedSize, 20);
    header.writeUInt32LE(entry.zip64 ? MAX_UINT32 : entry.expandedSize, 24);
    header.writeUInt16LE(rawName.byteLength, 28);
    header.writeUInt16LE(extraBytes, 30);
    header.writeUInt32LE(wideOffset ? MAX_UINT32 : entry.headerOffset, 42);
    rawName.copy(header, CENTRAL_HEADER_BYTES);
    if (extraBytes > 0) {
      const extra = CENTRAL_HEADER_BYTES + rawName.byteLength;
      header.writeUInt16LE(ZIP64_EXTRA_FIELD, extra);
      header.writeUInt16LE(extraBytes - 4, extra + 2);
      wideFields.forEach((value, index) => writeUInt64(header, value, extra + 4 + (index * 8)));
    }
    return header;
  }
}

/**
 * Reads a ZIP through its central directory. Nothing inside entry data is ever interpreted as a record,
 * which is what makes the descriptor-style archives of v1.0.24 readable whatever they contain.
 */
export class ZipArchiveReader {
  private constructor(
    private readonly input: FileHandle,
    readonly entries: readonly ZipEntry[],
  ) {}

  /** `onEntry` runs for each entry as it is parsed, so a caller's budget stops a hostile directory early. */
  static async open(input: FileHandle, onEntry: (entry: ZipEntry) => void): Promise<ZipArchiveReader> {
    const { size } = await input.stat();
    const directory = await locateCentralDirectory(input, size);
    const entries: ZipEntry[] = [];
    let previousEnd = 0;
    for await (const entry of centralDirectoryEntries(input, directory.offset, directory.size)) {
      if (directory.wrapped) {
        // v1.0.24 wrote no ZIP64 records and simply dropped the high bits. It also wrote entries in
        // archive order, so the first matching position after the previous entry is the real one.
        while (entry.localHeaderOffset < previousEnd) entry.localHeaderOffset += UINT32_RANGE;
        previousEnd = entry.localHeaderOffset + minimumRecordBytes(entry);
      }
      onEntry(entry);
      entries.push(entry);
    }
    if (directory.zip64 ? entries.length !== directory.entryCount : entries.length % 0x10000 !== directory.entryCount) {
      throw zipInvalid("Archive central directory does not match its entry count.");
    }
    entries.sort((left, right) => left.localHeaderOffset - right.localHeaderOffset);
    for (const [index, entry] of entries.entries()) {
      entry.boundary = entries[index + 1]?.localHeaderOffset ?? directory.offset;
      if (entry.localHeaderOffset + minimumRecordBytes(entry) > entry.boundary) {
        throw zipInvalid("Archive contains overlapping or truncated entry data.");
      }
    }
    return new ZipArchiveReader(input, entries);
  }

  /** Streams one entry and proves its size and CRC-32. The caller must discard the output if this rejects. */
  async extract(entry: ZipEntry, write: (chunk: Buffer) => Promise<void>): Promise<void> {
    const header = await readFully(this.input, entry.localHeaderOffset, LOCAL_HEADER_BYTES + entry.rawName.byteLength);
    if (
      header.readUInt32LE(0) !== LOCAL_FILE_HEADER
      || header.readUInt16LE(8) !== entry.method
      || header.readUInt16LE(26) !== entry.rawName.byteLength
      || !header.subarray(LOCAL_HEADER_BYTES).equals(entry.rawName)
    ) {
      throw zipInvalid(`Archive entry header is damaged: ${entry.name}`);
    }
    const dataOffset = entry.localHeaderOffset + header.byteLength + header.readUInt16LE(28);
    if (dataOffset + entry.compressedSize > entry.boundary) {
      throw zipInvalid(`Archive entry data is truncated: ${entry.name}`);
    }
    let checksum = 0;
    let expandedSize = 0;
    const consume = async (chunks: AsyncIterable<Buffer>): Promise<void> => {
      for await (const chunk of chunks) {
        expandedSize += chunk.byteLength;
        if (expandedSize > entry.expandedSize) throw zipInvalid(`Archive entry expands beyond its declared size: ${entry.name}`);
        checksum = crc32(chunk, checksum);
        await write(chunk);
      }
    };
    const input = fileRange(this.input, dataOffset, entry.compressedSize);
    if (entry.method === 0) {
      await consume(input);
    } else {
      const inflater = createInflateRaw();
      try {
        await pipeline(input, inflater, consume);
      } catch (error) {
        if (String((error as NodeJS.ErrnoException).code).startsWith("Z_")) {
          throw zipInvalid(`Archive entry is damaged: ${entry.name}`);
        }
        throw error;
      }
      if (inflater.bytesWritten !== entry.compressedSize) throw zipInvalid(`Archive entry is damaged: ${entry.name}`);
    }
    if (expandedSize !== entry.expandedSize || checksum !== entry.crc32) {
      throw zipInvalid(`Archive entry failed its checksum and is damaged: ${entry.name}`);
    }
  }
}

async function locateCentralDirectory(input: FileHandle, size: number): Promise<{
  offset: number;
  size: number;
  entryCount: number;
  zip64: boolean;
  wrapped: boolean;
}> {
  if (size < EOCD_BYTES) throw zipInvalid("Archive is truncated or is not a ZIP file.");
  const tailBytes = Math.min(size, EOCD_BYTES + MAX_COMMENT_BYTES);
  const tail = await readFully(input, size - tailBytes, tailBytes);
  let index = tailBytes - EOCD_BYTES;
  while (index >= 0 && !(
    tail.readUInt32LE(index) === END_OF_CENTRAL_DIRECTORY
    && index + EOCD_BYTES + tail.readUInt16LE(index + 20) === tailBytes
  )) index -= 1;
  if (index < 0) throw zipInvalid("Archive is truncated or is not a ZIP file.");
  const eocdOffset = size - tailBytes + index;
  if (tail.readUInt16LE(index + 4) !== tail.readUInt16LE(index + 6)
    || tail.readUInt16LE(index + 8) !== tail.readUInt16LE(index + 10)) {
    throw zipUnsupported("Multi-part archives are not supported.");
  }

  if (eocdOffset >= ZIP64_LOCATOR_BYTES + ZIP64_EOCD_BYTES) {
    const locator = await readFully(input, eocdOffset - ZIP64_LOCATOR_BYTES, ZIP64_LOCATOR_BYTES);
    if (locator.readUInt32LE(0) === ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR) {
      const recordOffset = readUInt64(locator, 8);
      if (recordOffset > eocdOffset - ZIP64_LOCATOR_BYTES - ZIP64_EOCD_BYTES) {
        throw zipInvalid("Archive ZIP64 end record is out of range.");
      }
      const record = await readFully(input, recordOffset, ZIP64_EOCD_BYTES);
      const directorySize = readUInt64(record, 40);
      const offset = readUInt64(record, 48);
      if (record.readUInt32LE(0) !== ZIP64_END_OF_CENTRAL_DIRECTORY || offset + directorySize !== recordOffset) {
        throw zipInvalid("Archive central directory boundaries are invalid.");
      }
      return { offset, size: directorySize, entryCount: readUInt64(record, 32), zip64: true, wrapped: false };
    }
  }

  const directorySize = tail.readUInt32LE(index + 12);
  const offset = eocdOffset - directorySize;
  if (offset < 0 || offset % UINT32_RANGE !== tail.readUInt32LE(index + 16)) {
    throw zipInvalid("Archive central directory boundaries are invalid.");
  }
  return {
    offset,
    size: directorySize,
    entryCount: tail.readUInt16LE(index + 10),
    zip64: false,
    wrapped: offset >= UINT32_RANGE,
  };
}

async function* centralDirectoryEntries(input: FileHandle, offset: number, size: number): AsyncGenerator<ZipEntry> {
  let window: Buffer = Buffer.alloc(0);
  let cursor = 0;
  let consumed = 0;
  const require = async (bytes: number): Promise<void> => {
    if (window.byteLength - cursor >= bytes) return;
    const remaining = window.subarray(cursor);
    const nextOffset = consumed + remaining.byteLength;
    if (consumed + bytes > size) throw zipInvalid("Archive central directory is truncated.");
    const chunk = await readFully(
      input,
      offset + nextOffset,
      Math.min(size - nextOffset, Math.max(DIRECTORY_CHUNK_BYTES, bytes)),
    );
    window = Buffer.concat([remaining, chunk]);
    cursor = 0;
  };
  while (consumed < size) {
    await require(CENTRAL_HEADER_BYTES);
    if (window.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_HEADER) {
      throw zipInvalid("Archive central directory contains an invalid record.");
    }
    const nameBytes = window.readUInt16LE(cursor + 28);
    const extraBytes = window.readUInt16LE(cursor + 30);
    const recordBytes = CENTRAL_HEADER_BYTES + nameBytes + extraBytes + window.readUInt16LE(cursor + 32);
    await require(recordBytes);
    const record = window.subarray(cursor, cursor + recordBytes);
    cursor += recordBytes;
    consumed += recordBytes;
    yield parseCentralRecord(record, nameBytes, extraBytes);
  }
}

function parseCentralRecord(record: Buffer, nameBytes: number, extraBytes: number): ZipEntry {
  const flags = record.readUInt16LE(8);
  const method = record.readUInt16LE(10);
  // Copied: a view would keep the whole directory window alive for as long as the entry.
  const rawName = Buffer.from(record.subarray(CENTRAL_HEADER_BYTES, CENTRAL_HEADER_BYTES + nameBytes));
  const name = decodeName(rawName, (flags & UTF8_FLAG) !== 0);
  if ((flags & ENCRYPTED_FLAGS) !== 0) throw zipUnsupported("Encrypted archives are not supported.");
  if (method !== 0 && method !== 8) throw zipUnsupported(`Archive entry uses an unsupported compression method: ${name}`);
  let compressedSize = record.readUInt32LE(20);
  let expandedSize = record.readUInt32LE(24);
  let localHeaderOffset = record.readUInt32LE(42);
  if (expandedSize === MAX_UINT32 || compressedSize === MAX_UINT32 || localHeaderOffset === MAX_UINT32) {
    const wide = zip64Values(record.subarray(CENTRAL_HEADER_BYTES + nameBytes, CENTRAL_HEADER_BYTES + nameBytes + extraBytes));
    if (expandedSize === MAX_UINT32) expandedSize = wide.shift() ?? expandedSize;
    if (compressedSize === MAX_UINT32) compressedSize = wide.shift() ?? compressedSize;
    if (localHeaderOffset === MAX_UINT32) localHeaderOffset = wide.shift() ?? localHeaderOffset;
  }
  if (method === 0 && compressedSize !== expandedSize) throw zipInvalid(`Archive entry has inconsistent sizes: ${name}`);
  return {
    name,
    rawName,
    method,
    crc32: record.readUInt32LE(16),
    compressedSize,
    expandedSize,
    externalAttributes: record.readUInt32LE(38),
    localHeaderOffset,
    boundary: 0,
  };
}

function zip64Values(extra: Buffer): number[] {
  for (let cursor = 0; cursor + 4 <= extra.byteLength;) {
    const end = cursor + 4 + extra.readUInt16LE(cursor + 2);
    if (end > extra.byteLength) break;
    if (extra.readUInt16LE(cursor) === ZIP64_EXTRA_FIELD) {
      const values: number[] = [];
      for (let field = cursor + 4; field + 8 <= end; field += 8) values.push(readUInt64(extra, field));
      return values;
    }
    cursor = end;
  }
  return [];
}

function decodeName(rawName: Buffer, declaredUtf8: boolean): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawName);
  } catch {
    if (declaredUtf8) throw zipInvalid("Archive entry name is not valid UTF-8.");
    return rawName.toString("latin1");
  }
}

function minimumRecordBytes(entry: ZipEntry): number {
  return LOCAL_HEADER_BYTES + entry.rawName.byteLength + entry.compressedSize;
}

function* bufferChunks(bytes: Uint8Array): Generator<Buffer> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset < buffer.byteLength; offset += IO_CHUNK_BYTES) {
    yield buffer.subarray(offset, offset + IO_CHUNK_BYTES);
  }
}

async function* fileRange(input: FileHandle, offset: number, length: number): AsyncGenerator<Buffer> {
  for (let consumed = 0; consumed < length;) {
    const chunk = await readFully(input, offset + consumed, Math.min(IO_CHUNK_BYTES, length - consumed));
    consumed += chunk.byteLength;
    yield chunk;
  }
}

async function readFully(input: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let consumed = 0;
  while (consumed < length) {
    const { bytesRead } = await input.read(buffer, consumed, length - consumed, offset + consumed);
    if (bytesRead <= 0) throw zipInvalid("Archive is truncated.");
    consumed += bytesRead;
  }
  return buffer;
}

async function writeFully(output: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await output.write(bytes, written, bytes.byteLength - written, position + written);
    if (bytesWritten <= 0) throw new Error("Archive could not be written.");
    written += bytesWritten;
  }
}

function readUInt64(buffer: Buffer, offset: number): number {
  const value = Number(buffer.readBigUInt64LE(offset));
  if (!Number.isSafeInteger(value)) throw zipInvalid("Archive contains an out-of-range ZIP64 value.");
  return value;
}

function writeUInt64(buffer: Buffer, value: number, offset: number): void {
  buffer.writeBigUInt64LE(BigInt(value), offset);
}

function dosTimestamp(date: Date): number {
  const year = Math.min(127, Math.max(0, date.getFullYear() - 1980));
  const day = (year << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return ((day << 16) | time) >>> 0;
}

function zipInvalid(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: "ARCHIVE_INVALID" });
}

function zipUnsupported(message: string): Error {
  return Object.assign(new Error(message), { status: 400, code: "ARCHIVE_UNSUPPORTED" });
}
