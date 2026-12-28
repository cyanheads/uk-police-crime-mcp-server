/**
 * @fileoverview Range, ZIP, CSV and release selection at the archive's HTTP boundary.
 * @module tests/services/police-archive.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PoliceApiServiceOptions } from '@/services/police-api/police-api-service.js';
import { PoliceArchive } from '@/services/police-api/police-archive.js';
import { archiveBytes, archiveFetch } from '../fixtures/archive.js';

const header =
  'Crime ID,Month,Reported by,Falls within,Longitude,Latitude,Location,LSOA code,LSOA name,Crime type,Last outcome category,Context';
const street = (month: string) => `${month}/${month}-kent-street.csv`;
const csv = (month: string) =>
  `${header}\r\n,${month},Kent,Kent,0.1,52.0,"On or near ""A,B""",E1,North East 003A,Burglary,,"Line 1\r\nLine 2"\r\n`;
const releases = { earliest: '2023-11', latest: '2026-10', months: [] };
const categories = [{ slug: 'burglary', name: 'Burglary' }];
const ctx = { signal: new AbortController().signal };
let archive: PoliceArchive;
let now = 0;
const budget = () => ({ deadlineAt: now + 50_000 });
const start = (fetch: PoliceApiServiceOptions['fetch']) => {
  now = 0;
  const call = vi.fn(fetch);
  archive = new PoliceArchive({ fetch: call, now: () => now });
  return call;
};
const read = (month: string) => archive.crimes('kent', month, releases, categories, ctx, budget());
afterEach(() => archive.dispose());

describe('police archive', () => {
  it.each([403, 404, 416])(
    'retains the directory after an unrelated member refusal (HTTP %i)',
    async (status) => {
      const calls = start(archiveFetch('2026-10', new Map([[street('2026-09'), csv('2026-09')]])));
      const original = await archive.latest('2026-10', ctx, budget());
      calls.mockResolvedValueOnce(new Response(null, { status }));
      await expect(read('2026-09')).rejects.toMatchObject({
        data: { reason: 'upstream_unavailable' },
      });
      expect((await read('2026-09')).index).toBe(original);
      expect(calls).toHaveBeenCalledTimes(4);
    },
  );

  it('keeps a replacement directory when an old member request fails late', async () => {
    const calls = start(archiveFetch('2026-10', new Map([[street('2026-09'), csv('2026-09')]])));
    const original = await archive.latest('2026-10', ctx, budget());
    const sent = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    calls.mockImplementationOnce(() => {
      sent.resolve();
      return pending.promise;
    });
    const old = read('2026-09');
    await sent.promise;
    now += 86_400_001;
    const refreshed = await archive.latest('2026-10', ctx, budget());
    expect(refreshed).not.toBe(original);
    pending.resolve(new Response(null, { status: 412 }));
    await expect(old).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
    expect((await read('2026-09')).index).toBe(refreshed);
    expect(calls).toHaveBeenCalledTimes(6);
  });

  it.each([
    ['2010-12', '2017-04', 'precondition'],
    ['2026-09', '2026-09', 'precondition'],
    ['2026-09', '2026-10', 'precondition'],
    ['2026-09', '2026-10', 'etag'],
    ['2026-09', '2026-10', 'total'],
  ])(
    'refreshes %s from %s on the next call after a member %s mismatch',
    async (month, release, fault) => {
      const source = archiveFetch(release, new Map([[street(month), csv(month)]]));
      let replaced = false;
      let directories = 0;
      start(async (url, init) => {
        const reply = await source(url, init);
        if (reply.status !== 206) return reply;
        const headers = new Headers(init?.headers);
        if (!headers.has('if-match')) directories++;
        if (headers.get('range')?.startsWith('bytes=0-')) {
          if (!replaced) {
            replaced = true;
            if (fault === 'total') {
              reply.headers.set(
                'Content-Range',
                (reply.headers.get('Content-Range') ?? '').replace(/\/\d+$/, '/9999'),
              );
              return reply;
            }
            if (fault === 'etag') {
              reply.headers.set('ETag', '"replacement"');
              return reply;
            }
          }
          if (headers.get('if-match') !== '"replacement"')
            return new Response(null, { status: 412 });
        }
        if (replaced) reply.headers.set('ETag', '"replacement"');
        return reply;
      });
      await expect(read(month)).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
      expect(directories).toBe(1);
      expect((await read(month)).value).toHaveLength(1);
      expect(directories).toBe(2);
    },
  );
  it('retains the 24 most recently used historical directories independent of the row cache', async () => {
    const files = new Map<string, string>();
    for (let i = 0; i < 25; i++) {
      const month = new Date(Date.UTC(2016, i, 1)).toISOString().slice(0, 7);
      files.set(`${month}/${month}-cumbria-street.csv`, header);
    }
    const calls = start((url, init) => archiveFetch(url.slice(-11, -4), files)(url, init));
    for (const name of [...files.keys()].slice(0, 24)) await read(name.slice(0, 7));
    await read('2016-01');
    await read('2018-01');
    await read('2016-01');
    expect(calls).toHaveBeenCalledTimes(50);
    await read('2016-02');
    expect(calls).toHaveBeenCalledTimes(52);
  });
  it('rejects oversized decoded members before requesting their data', async () => {
    const zip = archiveBytes(new Map([[street('2026-09'), csv('2026-09')]]));
    const pos = zip.indexOf('PK\x01\x02');
    zip.writeUInt32LE(33 * 1024 * 1024, pos + 24);
    const calls = start(archiveFetch('2026-10', zip));
    await expect(read('2026-09')).rejects.toMatchObject({
      data: { reason: 'upstream_unavailable' },
    });
    expect(calls).toHaveBeenCalledTimes(2);
  });
  it.each([429, 503])(
    'respects Retry-After on HTTP %i and isolated caller budgets',
    async (status) => {
      vi.useFakeTimers();
      try {
        const base = archiveFetch('2026-10', new Map([[street('2026-09'), csv('2026-09')]]));
        const calls = start(base);
        calls.mockResolvedValueOnce(
          new Response(null, { status, headers: { 'Retry-After': '2' } }),
        );
        const short = archive.latest('2026-10', ctx, { deadlineAt: 1500 });
        const longer = archive.latest('2026-10', ctx, budget());
        await expect(short).rejects.toMatchObject({ data: { retryAfter: 2 } });
        await vi.advanceTimersByTimeAsync(1999);
        expect(calls).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(longer).resolves.toMatchObject({ release: '2026-10' });
        expect(calls).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('cancels a hung request once its last waiter expires', async () => {
    vi.useFakeTimers();
    try {
      const started = Promise.withResolvers<AbortSignal>();
      start(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) throw new Error('Missing abort signal');
            started.resolve(signal);
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      );
      const pending = expect(
        archive.latest('2026-10', ctx, { deadlineAt: 4500 }),
      ).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(4500);
      await pending;
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    ['2010-12', '2017-04'],
    ['2014-05', '2017-04'],
    ['2014-06', '2017-05'],
    ['2023-10', '2026-09'],
    ['2023-11', '2026-10'],
  ])('chooses the revision for %s', async (month, release) => {
    const files = new Map([
      [street(month), csv(month)],
      [`${month}/${month}-kent-outcomes.csv`, 'outcomes'],
    ]);
    const calls = start(archiveFetch(release, archiveBytes(files, release === '2017-04')));
    const answer = await read(month);
    expect(answer.index.release).toBe(release);
    expect(answer.index.outcomes.size).toBe(month < '2023-11' ? 0 : 1);
    expect(answer.value).toEqual([
      {
        month,
        category: 'burglary',
        district: 'North East',
        location: { street_name: 'On or near "A,B"', map_point: { latitude: 52, longitude: 0.1 } },
        context: 'Line 1\r\nLine 2',
      },
    ]);
    expect(answer.weight).toBeGreaterThan(150);
    expect(calls).toHaveBeenCalledTimes(3);
    expect((await read(month)).value).toBe(answer.value);
    expect(calls).toHaveBeenCalledTimes(3);
    now += 86_400_001;
    await read(month);
    expect(calls).toHaveBeenCalledTimes(month < '2023-11' ? 4 : 6);
  });
  it('falls back on a 403, distinguishes a missing force from an unchecked month and coalesces readers', async () => {
    const calls = start(
      archiveFetch('2026-09', new Map([['2026-09/2026-09-cumbria-street.csv', '123']])),
    );
    const [a, b] = await Promise.all([archive.latest('2026-10', ctx, budget()), read('2026-09')]);
    expect(a.release).toBe('2026-09');
    expect(a.street.get('cumbria')?.get('2026-09')?.sizeBytes).toBe(3);
    expect(b.value).toEqual([]);
    await expect(read('2026-10')).rejects.toMatchObject({
      data: { reason: 'upstream_unavailable' },
    });
    expect(calls).toHaveBeenCalledTimes(3);
  });
  it.each([
    'wrong range',
    'short body',
    'large body',
    'ignored range',
    'changed ETag',
    'changed total',
  ])('rejects %s and never caches it', async (fault) => {
    const base = archiveFetch('2026-10', new Map([[street('2026-09'), csv('2026-09')]]));
    const calls = start(async (u, i) => {
      const reply = await base(u, i);
      if (!new Headers(i?.headers).has('if-match')) return reply;
      const data = await reply.bytes();
      const headers = reply.headers;
      if (fault === 'changed ETag') headers.set('ETag', '"other"');
      if (fault === 'wrong range') headers.set('Content-Range', 'bytes 1-4/20');
      if (fault === 'changed total')
        headers.set(
          'Content-Range',
          (headers.get('Content-Range') ?? '').replace(/\/\d+$/, '/9999'),
        );
      return new Response(
        fault === 'short body'
          ? data.subarray(1)
          : fault === 'large body'
            ? new Uint8Array(data.length + 1)
            : data,
        { status: fault === 'ignored range' ? 200 : 206, headers },
      );
    });
    for (let i = 0; i < 2; i++)
      await expect(read('2026-09')).rejects.toMatchObject({
        data: { reason: 'upstream_unavailable' },
      });
    expect(calls).toHaveBeenCalledTimes(4);
  });
  it.each([
    'bad offset',
    'wrong local name',
    'CRC mismatch',
    'unknown layout',
    'truncated',
    'wrong month',
    'bad CSV',
    'mismatched columns',
    'unknown category',
  ])('fails a read on %s', async (fault) => {
    const month = '2026-09';
    const content = csv(month);
    const body =
      new Map([
        ['wrong month', csv('2026-08')],
        ['bad CSV', `${content}"`],
        ['mismatched columns', content.replace('Month,', 'Month,Extra,')],
        ['unknown category', content.replace('Burglary', 'Invented')],
      ]).get(fault) ?? content;
    const file = fault === 'unknown layout' ? 'crime.csv' : street(month);
    const zip = archiveBytes(new Map([[file, body]]));
    const pos = zip.indexOf('PK\x01\x02');
    if (fault === 'bad offset') zip.writeUInt32LE(500000, pos + 42);
    if (fault === 'wrong local name') zip[30] = 0;
    if (fault === 'CRC mismatch') {
      zip.writeUInt32LE(0, 14);
      zip.writeUInt32LE(0, pos + 16);
    }
    start(archiveFetch('2026-10', fault === 'truncated' ? zip.subarray(0, -1) : zip));
    await expect(read(month)).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
  });
  it('propagates cancellation independently of a joined reader', async () => {
    const controller = new AbortController();
    const calls = start(archiveFetch('2026-10', new Map([[street('2026-09'), csv('2026-09')]])));
    const canceled = archive.latest('2026-10', controller, budget());
    const other = archive.latest('2026-10', ctx, budget());
    controller.abort();
    await expect(canceled).rejects.toBe(controller.signal.reason);
    await expect(other).resolves.toMatchObject({ release: '2026-10' });
    expect(calls).toHaveBeenCalledTimes(2);
    await expect(archive.latest('2026-10', controller, budget())).rejects.toBe(
      controller.signal.reason,
    );
  });
});
