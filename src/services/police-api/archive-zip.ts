/**
 * @fileoverview Read only the ZIP directory and requested street entry from a
 * data.police.uk release. Keep all offsets relative to the original object.
 * @module services/police-api/archive-zip
 */
import { crc32, inflateRawSync } from 'node:zlib';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/** The directory and each member must belong to the same S3 object. */
export interface ArchiveObject {
  readonly etag: string;
  readonly total: number;
}

/** The inclusive range returned by S3. */
export interface ArchiveRange extends ArchiveObject {
  readonly bytes: Buffer;
  readonly start: number;
}

interface Member {
  readonly checksum: number;
  readonly compressed: number;
  readonly method: number;
  readonly name: string;
  readonly offset: number;
  readonly sizeBytes: number;
}

type Listings = Map<string, Map<string, Member>>;

/** A validated central directory, keyed by force then month. */
export interface Directory extends ArchiveObject {
  readonly months: ReadonlySet<string>;
  readonly offset: number;
  readonly outcomes: ReadonlyMap<string, ReadonlyMap<string, Member>>;
  readonly release: string;
  readonly street: ReadonlyMap<string, ReadonlyMap<string, Member>>;
}

/** Corrupt metadata must never be interpreted as a missing force-month. */
export function checkArchive(valid: unknown): asserts valid {
  if (!valid)
    throw serviceUnavailable(
      'The police archive returned incomplete or inconsistent data. Try the search again later.',
      { reason: 'upstream_unavailable' },
    );
}

/** Police archives have no ZIP comment. ZIP64 trailers also occur on sub-4 GiB releases. */
export function directoryBounds(tail: ArchiveRange) {
  const b = tail.bytes;
  const end = b.length - 22;
  checkArchive(
    end >= 0 &&
      b.readUInt32LE(end) === 0x06054b50 &&
      b.readUInt32LE(end + 4) === 0 &&
      b.readUInt16LE(end + 20) === 0,
  );
  const entries = b.readUInt16LE(end + 10);
  const size = b.readUInt32LE(end + 12);
  const offset = b.readUInt32LE(end + 16);
  checkArchive(
    entries > 0 &&
      entries === b.readUInt16LE(end + 8) &&
      size >= entries * 46 &&
      size <= 2 * 1024 * 1024,
  );
  if (offset + size !== tail.total - 22) {
    const at = end - 76;
    checkArchive(
      at >= 0 &&
        offset + size === tail.total - 98 &&
        b.readUInt32LE(at) === 0x06064b50 &&
        b.readBigUInt64LE(at + 4) === 44n &&
        b.readBigUInt64LE(at + 16) === 0n &&
        b.readBigUInt64LE(at + 24) === BigInt(entries) &&
        b.readBigUInt64LE(at + 32) === BigInt(entries) &&
        b.readBigUInt64LE(at + 40) === BigInt(size) &&
        b.readBigUInt64LE(at + 48) === BigInt(offset) &&
        b.readUInt32LE(end - 20) === 0x07064b50 &&
        b.readUInt32LE(end - 16) === 0 &&
        b.readBigUInt64LE(end - 12) === BigInt(offset + size) &&
        b.readUInt32LE(end - 4) === 1,
    );
  }
  return { offset, size, entries };
}

const FILE =
  /^(\d{4}-(?:0[1-9]|1[0-2]))\/\1-([a-z]+(?:-[a-z]+)*)-(street|outcomes|stop-and-search)\.csv$/;

/** Fail closed if the publisher changes the filename convention or directory layout. */
export function parseDirectory(
  release: string,
  range: ArchiveRange,
  entries: number,
  historical: boolean,
): Directory {
  const street: Listings = new Map();
  const outcomes: Listings = new Map();
  const months = new Set<string>();
  const { bytes: b, start: offset, etag, total } = range;
  let i = 0;
  for (let count = 0; count < entries; count++) {
    checkArchive(
      i + 46 <= b.length && b.readUInt32LE(i) === 0x02014b50 && b.readUInt16LE(i + 34) === 0,
    );
    const length = b.readUInt16LE(i + 28);
    const extra = i + 46 + length;
    const extraLength = b.readUInt16LE(i + 30);
    const next = extra + extraLength + b.readUInt16LE(i + 32);
    checkArchive(next <= b.length);
    const name = b.toString('utf8', i + 46, extra);
    const match = FILE.exec(name);
    const month = match?.[1];
    const force = match?.[2];
    const kind = match?.[3];
    let localOffset = b.readUInt32LE(i + 42);
    if (localOffset === 0xffffffff) {
      // The April 2017 release stores offsets above 2 GiB in a ZIP64 extra field.
      checkArchive(
        extraLength >= 12 && b.readUInt16LE(extra) === 1 && b.readUInt16LE(extra + 2) === 8,
      );
      localOffset = Number(b.readBigUInt64LE(extra + 4));
    }
    const entry: Member = {
      name,
      offset: localOffset,
      compressed: b.readUInt32LE(i + 20),
      sizeBytes: b.readUInt32LE(i + 24),
      checksum: b.readUInt32LE(i + 16),
      method: b.readUInt16LE(i + 10),
    };
    checkArchive(
      month &&
        force &&
        month <= release &&
        entry.offset + 30 + length + entry.compressed <= offset &&
        (b.readUInt16LE(i + 8) & 1) === 0 &&
        (entry.method === 8 || entry.method === 0),
    );
    i = next;
    if (kind === 'stop-and-search') continue;
    months.add(month);
    if (kind === 'outcomes' && historical) continue;
    const listing = kind === 'street' ? street : outcomes;
    const files = listing.get(force) ?? new Map<string, Member>();
    checkArchive(!files.has(month));
    files.set(month, entry);
    listing.set(force, files);
  }
  checkArchive(i === b.length && street.size > 0);
  return { release, offset, etag, total, months, street, outcomes };
}

/** Bound both the compressed read and the inflated CSV. Local extras may differ from the directory's. */
export async function readStreetFile(
  entry: Member,
  directoryOffset: number,
  read: (start: number, end: number) => Promise<ArchiveRange>,
): Promise<string> {
  const { offset, compressed, name, sizeBytes, method, checksum } = entry;
  checkArchive(sizeBytes > 0 && sizeBytes <= 32 * 1024 * 1024 && compressed <= 8 * 1024 * 1024);
  const headerLength = 30 + name.length;
  const end = offset + headerLength + compressed;
  const { bytes: local } = await read(offset, end - 1);
  checkArchive(
    local.readUInt32LE(0) === 0x04034b50 &&
      !(local.readUInt16LE(6) & 1) &&
      local.readUInt16LE(8) === method &&
      local.readUInt16LE(26) === name.length &&
      local.toString('utf8', 30, headerLength) === name,
  );
  if (!(local.readUInt16LE(6) & 8))
    checkArchive(
      local.readUInt32LE(14) === checksum &&
        local.readUInt32LE(18) === compressed &&
        local.readUInt32LE(22) === sizeBytes,
    );
  const extra = local.readUInt16LE(28);
  checkArchive(end + extra <= directoryOffset);
  const member = extra ? Buffer.concat([local, (await read(end, end + extra - 1)).bytes]) : local;
  const payload = member.subarray(headerLength + extra);
  const raw = method === 8 ? inflateRawSync(payload, { maxOutputLength: sizeBytes }) : payload;
  checkArchive(raw.length === sizeBytes && crc32(raw) === checksum);
  return new TextDecoder('utf-8', { fatal: true }).decode(raw);
}
