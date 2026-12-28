/**
 * @fileoverview In-memory police ZIPs served through the real Range protocol.
 * @module tests/fixtures/archive
 */
import { crc32, deflateRawSync } from 'node:zlib';
import type { PoliceApiServiceOptions } from '@/services/police-api/police-api-service.js';

/** Build a ZIP with deflated members and optional ZIP64 end records. */
export function archiveBytes(files: ReadonlyMap<string, string>, zip64 = false): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content);
    const payload = deflateRawSync(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.write(name, 30);
    const header = Buffer.alloc(46 + name.length + (zip64 ? 12 : 0));
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(20, 4);
    local.copy(header, 6, 4, 30);
    header.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    header.write(name, 46);
    if (zip64) {
      header.writeUInt16LE(12, 30);
      header.writeUInt16LE(1, 46 + name.length);
      header.writeUInt16LE(8, 48 + name.length);
      header.writeBigUInt64LE(BigInt(offset), 50 + name.length);
    }
    locals.push(local, payload);
    central.push(header);
    offset += local.length + payload.length;
  }
  const directory = Buffer.concat(central);
  const trailer = Buffer.alloc(zip64 ? 76 : 0);
  if (zip64) {
    trailer.writeUInt32LE(0x06064b50);
    trailer.writeUInt32LE(44, 4);
    trailer.writeUInt32LE(files.size, 24);
    trailer.writeUInt32LE(files.size, 32);
    trailer.writeUInt32LE(directory.length, 40);
    trailer.writeUInt32LE(offset, 48);
    trailer.writeUInt32LE(0x07064b50, 56);
    trailer.writeUInt32LE(offset + directory.length, 64);
    trailer.writeUInt32LE(1, 72);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, trailer, end]);
}

/** Serve only this release. Every request must be a bounded range. */
export function archiveFetch(
  release: string,
  files: ReadonlyMap<string, string> | Buffer,
): PoliceApiServiceOptions['fetch'] {
  const zip = Buffer.isBuffer(files) ? files : archiveBytes(files);
  return async (input, init) => {
    if (input !== `https://policeuk-data.s3.amazonaws.com/archive/${release}.zip`)
      return new Response(null, { status: 403 });
    const range = new Headers(init?.headers).get('range');
    const match = range?.match(/^bytes=(\d*)-(\d+)$/);
    if (!match) throw new Error('Expected a byte range');
    const start = match[1] ? Number(match[1]) : Math.max(0, zip.length - Number(match[2]));
    const end = match[1] ? Number(match[2]) : zip.length - 1;
    return new Response(new Uint8Array(zip.subarray(start, end + 1)), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${zip.length}`,
        ETag: '"fixture"',
      },
    });
  };
}
