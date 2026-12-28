/**
 * @fileoverview PoliceApiService in-process caches: every cache's TTL, the
 * entry caps (45, 45, 64, 10,000), and the area-response cache's key, weight
 * (decoded bytes x 1.25) against its 128 MiB budget, 15-minute TTL from insert,
 * clearing on a new release, eviction order and the 32 MiB uncached rule. Time
 * is virtual; large bodies are generated here.
 * @module tests/services/police-api-service.cache.test
 */

import type { MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { type AreaTarget, crimesQuery } from '@/services/police-api/area.js';
import {
  boundaryBody,
  crimeRecord,
  forceDetailBody,
  jsonOk,
  locateBody,
  neighbourhoodsBody,
  plainNotFound,
  sizedJsonBody,
  streetDatesBody,
  textOk,
} from '../fixtures/police-api-upstream.js';
import { DAY, HOUR, MINUTE, settle, useServiceHarness } from '../fixtures/service-harness.js';

type Harness = ReturnType<typeof useServiceHarness>;

const normalize = (json: unknown) => json as readonly unknown[];

describe('PoliceApiService caches', () => {
  const h = useServiceHarness();

  /** One query on the shared area route; `params` distinguishes cache entries. */
  const area = (
    params: Record<string, string> = { date: '2026-08' },
    options: { method?: 'GET' | 'POST'; path?: string } = {},
  ) =>
    h.service.queryArea(
      {
        path: options.path ?? '/crimes-street/all-crime',
        ...(options.method ? { method: options.method } : {}),
        params,
        normalize,
      },
      h.ctx,
      h.budget(),
    );

  describe('TTL of every cache', () => {
    const cases: {
      name: string;
      path: string;
      ttl: number;
      register: (harness: Harness) => void;
      call: (harness: Harness) => Promise<unknown>;
    }[] = [
      {
        name: 'availability',
        path: '/crimes-street-dates',
        ttl: HOUR,
        register: () => undefined,
        call: (x) => x.service.getAvailability(x.ctx, x.budget()),
      },
      {
        name: 'forces',
        path: '/forces',
        ttl: DAY,
        register: () => undefined,
        call: (x) => x.service.getForces(x.ctx, x.budget()),
      },
      {
        name: 'categories',
        path: '/crime-categories',
        ttl: DAY,
        register: () => undefined,
        call: (x) => x.service.getCategories(x.ctx, x.budget()),
      },
      {
        name: 'force detail',
        path: '/forces/leicestershire',
        ttl: DAY,
        register: (x) =>
          x.upstream.route('GET', '/forces/leicestershire', jsonOk(forceDetailBody())),
        call: (x) => x.service.getForceDetail('leicestershire', x.ctx, x.budget()),
      },
      {
        name: 'neighbourhood list',
        path: '/leicestershire/neighbourhoods',
        ttl: DAY,
        register: (x) =>
          x.upstream.route('GET', '/leicestershire/neighbourhoods', jsonOk(neighbourhoodsBody())),
        call: (x) => x.service.getNeighbourhoods('leicestershire', x.ctx, x.budget()),
      },
      {
        name: 'boundary',
        path: '/leicestershire/NX01/boundary',
        ttl: DAY,
        register: (x) =>
          x.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody())),
        call: (x) => x.service.getBoundary('leicestershire', 'NX01', x.ctx, x.budget()),
      },
      {
        name: 'locate',
        path: '/locate-neighbourhood',
        ttl: DAY,
        register: (x) => x.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody())),
        call: (x) => x.service.locate(52.63, -1.13, x.ctx, x.budget()),
      },
      {
        name: 'crime-history miss',
        path: `/outcomes-for-crime/${'0'.repeat(64)}`,
        ttl: 15 * MINUTE,
        register: (x) =>
          x.upstream.route('GET', `/outcomes-for-crime/${'0'.repeat(64)}`, plainNotFound),
        call: (x) => x.service.getCrimeHistory('0'.repeat(64), x.ctx, x.budget()),
      },
    ];

    it.each(cases)(
      '$name is served from cache until $ttl ms from insert, then refetched',
      async (entry) => {
        entry.register(h);
        await settle(entry.call(h));
        await settle(entry.call(h));
        expect(h.upstream.count(entry.path)).toBe(1);
        await vi.advanceTimersByTimeAsync(entry.ttl - 1000 - 1);
        await settle(entry.call(h));
        expect(h.upstream.count(entry.path)).toBe(1);
        await vi.advanceTimersByTimeAsync(1001);
        await settle(entry.call(h));
        expect(h.upstream.count(entry.path)).toBe(2);
      },
    );

    it('does not extend an entry lifetime on a hit', async () => {
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      expect(h.upstream.count('/crimes-street-dates')).toBe(2);
    });

    it('expires a cached miss on the same schedule as a hit', async () => {
      h.upstream.route('GET', '/forces/btp', () => new Response('Not Found', { status: 404 }));
      await settle(h.service.getForceDetail('btp', h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(DAY + 1);
      await settle(h.service.getForceDetail('btp', h.ctx, h.budget()));
      expect(h.upstream.count('/forces/btp')).toBe(2);
    });

    it('serves the same object from cache each time', async () => {
      const first = await settle(h.service.getForces(h.ctx, h.budget()));
      const second = await settle(h.service.getForces(h.ctx, h.budget()));
      expect(second).toBe(first);
    });
  });

  describe('entry caps', () => {
    /** Fills a keyed cache past its cap and checks the least recently used entry is the one lost. */
    async function exerciseCap(options: {
      cap: number;
      pathOf: (i: number) => string;
      register: (i: number) => void;
      call: (i: number) => Promise<unknown>;
    }) {
      const { cap, pathOf, register, call } = options;
      for (let i = 0; i <= cap; i++) register(i);
      // Three requests start a second, so the fill goes in batches of 30: ten seconds of starts, inside the pacer's 20 s wait.
      for (let start = 0; start < cap; start += 30) {
        await settle(
          Promise.all(Array.from({ length: Math.min(30, cap - start) }, (_, k) => call(start + k))),
        );
      }
      for (let i = 0; i < cap; i++) expect(h.upstream.count(pathOf(i))).toBe(1);

      await settle(call(0)); // hit: entry 0 becomes the most recently used
      expect(h.upstream.count(pathOf(0))).toBe(1);

      await settle(call(cap)); // one past the cap evicts the least recently used, entry 1
      await settle(call(0));
      await settle(call(cap));
      expect(h.upstream.count(pathOf(0))).toBe(1);
      expect(h.upstream.count(pathOf(cap))).toBe(1);
      await settle(call(1));
      expect(h.upstream.count(pathOf(1))).toBe(2);
    }

    it('holds 45 force details', async () => {
      await exerciseCap({
        cap: 45,
        pathOf: (i) => `/forces/f${i}`,
        register: (i) =>
          h.upstream.route('GET', `/forces/f${i}`, jsonOk(forceDetailBody({ id: `f${i}` }))),
        call: (i) => h.service.getForceDetail(`f${i}`, h.ctx, h.budget()),
      });
    });

    it('holds 45 neighbourhood lists', async () => {
      await exerciseCap({
        cap: 45,
        pathOf: (i) => `/f${i}/neighbourhoods`,
        register: (i) =>
          h.upstream.route('GET', `/f${i}/neighbourhoods`, jsonOk(neighbourhoodsBody())),
        call: (i) => h.service.getNeighbourhoods(`f${i}`, h.ctx, h.budget()),
      });
    });

    it('holds 64 boundaries', async () => {
      await exerciseCap({
        cap: 64,
        pathOf: (i) => `/leicestershire/N${i}/boundary`,
        register: (i) =>
          h.upstream.route('GET', `/leicestershire/N${i}/boundary`, jsonOk(boundaryBody())),
        call: (i) => h.service.getBoundary('leicestershire', `N${i}`, h.ctx, h.budget()),
      });
    });

    it('counts a cached miss against the cap like any entry', async () => {
      await exerciseCap({
        cap: 45,
        pathOf: (i) => `/forces/m${i}`,
        register: (i) =>
          h.upstream.route(
            'GET',
            `/forces/m${i}`,
            () => new Response('Not Found', { status: 404 }),
          ),
        call: (i) => h.service.getForceDetail(`m${i}`, h.ctx, h.budget()),
      });
    });

    it('holds 10,000 located points, evicting the least recently used beyond that', async () => {
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const point = (i: number) => [50 + i * 1e-5, -1] as const;
      const locate = (i: number) => h.service.locate(...point(i), h.ctx, h.budget());

      // Three requests start a second, so batch in fifteens, each batch five seconds of starts, settled in 5 s steps.
      for (let start = 0; start < 10_001; start += 15) {
        const batch = Array.from({ length: Math.min(15, 10_001 - start) }, (_, k) =>
          locate(start + k),
        );
        await settle(Promise.all(batch), 5000);
      }
      expect(h.upstream.count('/locate-neighbourhood')).toBe(10_001);

      await settle(locate(10_000));
      await settle(locate(1));
      expect(h.upstream.count('/locate-neighbourhood')).toBe(10_001);

      await settle(locate(0));
      expect(h.upstream.count('/locate-neighbourhood')).toBe(10_002);
    }, 120_000);
  });

  describe('area cache: key', () => {
    it('shares one entry between requests whose params differ only in key order', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area({ date: '2026-08', lat: '52.630000', lng: '-1.130000' }));
      await settle(area({ lng: '-1.130000', lat: '52.630000', date: '2026-08' }));
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });

    it.each([
      ['another month', { date: '2026-07' }, undefined],
      ['another value for one param', { date: '2026-08', lat: '52.640000' }, undefined],
      ['an extra param', { date: '2026-08', lat: '52.630000', extra: '1' }, undefined],
      ['another route', { date: '2026-08', lat: '52.630000' }, '/outcomes-at-location'],
    ])('keeps a separate entry for %s', async (_name, params, path) => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      h.upstream.route('GET', '/outcomes-at-location', jsonOk([2]));
      await settle(area({ date: '2026-08', lat: '52.630000' }));
      await settle(area(params, path ? { path } : {}));
      const total =
        h.upstream.count('/crimes-street/all-crime') + h.upstream.count('/outcomes-at-location');
      expect(total).toBe(2);
    });

    it('keeps GET and POST of the same route and params apart', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area({ date: '2026-08' }));
      await settle(area({ date: '2026-08' }, { method: 'POST' }));
      await settle(area({ date: '2026-08' }, { method: 'POST' }));
      expect(h.upstream.calls.map((call) => call.method)).toEqual(['GET', 'POST']);
    });

    it('cannot confuse one param holding another param text with two params', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area({ date: '2026-08', a: '1&b=2' }));
      await settle(area({ date: '2026-08', a: '1', b: '2' }));
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(2);
    });

    it('serves the cached records themselves, shared, and normalizes once per fetch', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([{ n: 1 }]));
      let normalized = 0;
      const query = () =>
        h.service.queryArea(
          {
            path: '/crimes-street/all-crime',
            params: { date: '2026-08' },
            normalize: (json) => {
              normalized += 1;
              return json as readonly unknown[];
            },
          },
          h.ctx,
          h.budget(),
        );
      const first = await settle(query());
      const second = await settle(query());
      expect(
        first.kind === 'found' && second.kind === 'found' && second.value === first.value,
      ).toBe(true);
      expect(normalized).toBe(1);
    });
  });

  describe('crime category cache reuse', () => {
    const point = { kind: 'point', lat: 52.63, lng: -1.13 } as const;
    const run = (target: AreaTarget, category: string, month = '2026-08') =>
      settle(h.service.queryArea(crimesQuery(target, category, month), h.ctx, h.budget()));
    const rows = [
      crimeRecord({ id: 12, category: 'burglary' }),
      crimeRecord({ id: 14, category: 'shoplifting' }),
      crimeRecord({ id: 11, category: 'burglary' }),
    ];

    it('uses the narrow endpoint when cold and keeps exact hits separate by month and area', async () => {
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk([rows[0]]));
      await run(point, 'burglary');
      await run(point, 'burglary');
      await run(point, 'burglary', '2026-07');
      await run({ ...point, lng: -1.14 }, 'burglary');
      expect(h.upstream.count('/crimes-street/burglary')).toBe(3);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(0);
    });

    it.each([
      { target: point, method: 'GET', path: '/crimes-street/all-crime' },
      {
        target: {
          kind: 'polygon',
          vertices: [
            { latitude: 52, longitude: -1 },
            { latitude: 53, longitude: -1 },
            { latitude: 52, longitude: -2 },
          ],
        },
        method: 'POST',
        path: '/crimes-street/all-crime',
      },
      {
        target: { kind: 'force', force: 'leicestershire' },
        method: 'GET',
        path: '/crimes-no-location',
      },
    ] as const)(
      'reuses the full $target.kind response for single and range reads without mutating it',
      async ({ target, method, path }) => {
        h.upstream.route(method, path, jsonOk(rows));
        h.upstream.route(method, '/crimes-street/burglary', jsonOk([rows[0], rows[2]]));
        h.upstream.route(method, '/crimes-street/other-theft', jsonOk([]));
        const all = await run(target, 'all-crime');
        const filtered = await run(target, 'burglary');
        const ranged = await settle(
          h.service.queryRangeMonth(crimesQuery(target, 'burglary', '2026-08'), h.ctx, h.budget()),
        );
        const empty = await run(target, 'other-theft');
        expect(h.upstream.calls).toHaveLength(1);
        expect(all).toMatchObject({ value: [{ id: '11' }, { id: '12' }, { id: '14' }] });
        expect(filtered).toMatchObject({ kind: 'found', value: [{ id: '11' }, { id: '12' }] });
        expect(ranged).toEqual(filtered);
        expect(empty).toEqual({ kind: 'found', value: [], weight: 0 });
        expect(filtered.kind === 'found' && filtered.weight).toBeCloseTo(
          (new TextEncoder().encode(JSON.stringify(rows)).length * 1.25 * 2) / 3,
        );
      },
    );

    it('derives empty hits without extending their lifetime or storing the subset', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk([rows[0]]));
      await run(point, 'all-crime');
      await vi.advanceTimersByTimeAsync(14 * MINUTE);
      expect(await run(point, 'burglary')).toEqual({ kind: 'found', value: [], weight: 0 });
      await vi.advanceTimersByTimeAsync(MINUTE + 1);
      expect(await run(point, 'burglary')).toMatchObject({ value: [{ id: '12' }] });
      expect(h.upstream.count('/crimes-street/burglary')).toBe(1);
    });

    it('does not reuse another month or point, or an entry invalidated by a new release', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(rows));
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk([]));
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      await run(point, 'all-crime');
      expect(await run(point, 'burglary', '2026-07')).toMatchObject({ value: [] });
      expect(await run({ ...point, lat: 51 }, 'burglary')).toMatchObject({ value: [] });
      expect(await run(point, 'burglary')).toMatchObject({ value: [{ id: '11' }, { id: '12' }] });
      h.upstream.route('GET', '/crimes-street-dates', jsonOk(streetDatesBody({ to: '2026-09' })));
      await vi.advanceTimersByTimeAsync(10 * MINUTE + 1);
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      expect(await run(point, 'burglary')).toMatchObject({ value: [] });
      expect(h.upstream.count('/crimes-street/burglary')).toBe(3);
    });
  });

  describe('area cache: TTL', () => {
    it('serves a response for 15 minutes from insert', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area());
      await vi.advanceTimersByTimeAsync(15 * MINUTE - 1001);
      await settle(area());
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
      await vi.advanceTimersByTimeAsync(1001);
      await settle(area());
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(2);
    });

    it('counts the 15 minutes from insert: a hit does not extend it', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area());
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      await settle(area());
      await vi.advanceTimersByTimeAsync(5 * MINUTE + 1);
      await settle(area());
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(2);
    });
  });

  describe('area cache: a new release', () => {
    const availability = () => settle(h.service.getAvailability(h.ctx, h.budget()));
    const fetched = () => h.upstream.count('/crimes-street/all-crime');

    it('keeps the area cache over the first availability read and an hourly re-read with the same latest month', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(area());
      await availability();
      await settle(area());
      expect(fetched()).toBe(1);
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      await settle(area());
      expect(fetched()).toBe(2);
      await vi.advanceTimersByTimeAsync(10 * MINUTE + 1);
      expect((await availability()).latest).toBe('2026-08');
      expect(h.upstream.count('/crimes-street-dates')).toBe(2);
      await settle(area());
      expect(fetched()).toBe(2);
    });

    it('clears the area cache when an hourly re-read finds a new latest month', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await availability();
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      await settle(area());
      await settle(area());
      expect(fetched()).toBe(1);
      h.upstream.route('GET', '/crimes-street-dates', jsonOk(streetDatesBody({ to: '2026-09' })));
      await vi.advanceTimersByTimeAsync(10 * MINUTE + 1);
      expect((await availability()).latest).toBe('2026-09');
      await settle(area());
      expect(fetched()).toBe(2);
    });
  });

  describe('area cache: weight, eviction and the 32 MiB entry cap', () => {
    const body20 = sizedJsonBody(20_000_000);
    const entry = (n: number) => area({ date: '2026-08', n: String(n) });
    const entries = async (...ns: number[]) => {
      for (const n of ns) await settle(entry(n));
    };
    const fetched = () => h.upstream.count('/crimes-street/all-crime');

    it('weighs entries by decoded bytes x 1.25 against a 128 MiB budget: five 20 MB bodies fit, a sixth evicts the oldest', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(body20));
      await entries(1, 2, 3, 4, 5);
      await entries(1, 2, 3, 4, 5);
      expect(fetched()).toBe(5);
      await entries(6);
      await entries(2, 3, 4, 5, 6);
      expect(fetched()).toBe(6);
      await entries(1);
      expect(fetched()).toBe(7);
    });

    it('evicts the least recently used entry, not the oldest inserted', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(body20));
      await entries(1, 2, 3, 4, 5);
      await entries(1); // 1 is now the most recently used, 2 the least
      await entries(6); // evicts 2
      expect(fetched()).toBe(6);
      await entries(1, 3, 4, 5, 6);
      expect(fetched()).toBe(6);
      await entries(2);
      expect(fetched()).toBe(7);
    });

    it('drops expired entries before evicting live ones', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(body20));
      await entries(1);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await entries(2, 3, 4, 5);
      await entries(1); // 1 becomes the most recently used; 2 is now the least
      await vi.advanceTimersByTimeAsync(14 * MINUTE + 1001); // 1 expired, 2–5 still live
      await entries(6);
      await entries(2, 3, 4, 5);
      expect(fetched()).toBe(6);
    });

    it('caches a body at the 32 MiB entry cap (26,843,545 bytes weighs 33,554,431.25)', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(sizedJsonBody(26_843_545)));
      await settle(entry(1));
      await settle(entry(1));
      expect(fetched()).toBe(1);
    });

    it('serves a body one byte over the 32 MiB entry cap uncached, and says so in the log', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(sizedJsonBody(26_843_546)));
      const first = await settle(entry(1));
      expect(first.kind).toBe('found');
      await settle(entry(1));
      expect(fetched()).toBe(2);
      const log = h.ctx.log as MockContextLogger;
      expect(log.calls).toContainEqual(
        expect.objectContaining({
          level: 'info',
          msg: 'Area response too large to cache; served uncached',
          data: { path: '/crimes-street/all-crime', bytes: 26_843_546 },
        }),
      );
    });

    it('does not log the uncached notice for a body that was cached', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([1]));
      await settle(entry(1));
      const log = h.ctx.log as MockContextLogger;
      expect(log.calls.some((call) => call.msg.includes('too large to cache'))).toBe(false);
    });

    it('leaves other entries in place when it serves a response uncached', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(body20));
      h.upstream.route('GET', '/outcomes-at-location', textOk(sizedJsonBody(30_000_000)));
      await settle(entry(1));
      const big = await settle(area({ date: '2026-08' }, { path: '/outcomes-at-location' }));
      expect(big.kind).toBe('found');
      await settle(entry(1));
      expect(fetched()).toBe(1);
    });

    it('caches an empty list at the small weight of its body', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      await settle(entry(1));
      await settle(entry(1));
      expect(fetched()).toBe(1);
    });

    it('reports the weight of a month fetched, served from the cache, and served uncached alike', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', textOk(sizedJsonBody(1000)));
      h.upstream.route('GET', '/outcomes-at-location', textOk(sizedJsonBody(26_843_546)));
      expect(await settle(entry(1))).toMatchObject({ kind: 'found', weight: 1250 });
      expect(await settle(entry(1))).toMatchObject({ kind: 'found', weight: 1250 });
      expect(fetched()).toBe(1);
      const big = await settle(area({ date: '2026-08' }, { path: '/outcomes-at-location' }));
      expect(big).toMatchObject({ kind: 'found', weight: 26_843_546 * 1.25 });
    });
  });
});
