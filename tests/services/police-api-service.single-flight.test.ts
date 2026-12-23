/**
 * @fileoverview Single-flight coalescing for PoliceApiService: concurrent cold
 * reads share one upstream request across all ten in-scope methods, cancellation
 * and orphan abort release slots, per-waiter budgets and dynamic Retry-After
 * isolation, queryArea vs queryRangeMonth late handling, per-waiter area hints
 * and 503 probes, generation-guarded cache invalidation races, failure fan-out
 * with HTTP 400 ctx.log isolation, and dispose() cleanup.
 * @module tests/services/police-api-service.single-flight.test
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  boundaryBody,
  categoriesBody,
  emptyArrayOk,
  forceDetailBody,
  forcesBody,
  hang,
  htmlBadRequest,
  jsonOk,
  lastUpdatedBody,
  locateBody,
  neighbourhoodDetailBody,
  neighbourhoodsBody,
  plainNotFound,
  type Responder,
  rateLimited,
  sequence,
  sizedJsonBody,
  status,
  streamOfBytes,
  streetDatesBody,
  textOk,
} from '../fixtures/police-api-upstream.js';
import { crimeHistoryBody, delayed } from '../fixtures/police-api-upstream-w3.js';
import { HOUR, settle, untilReal, useServiceHarness } from '../fixtures/service-harness.js';

const MIB = 1024 * 1024;
const PERSISTENT_ID = 'b'.repeat(64);

const RATE_LIMITED_HINT = (seconds: number) =>
  `data.police.uk is rate-limiting this server; call again in ${seconds} s.`;

/** Deferred response gate for deterministic interleaving across concurrent callers. */
function deferredResponder() {
  const { promise: gate, resolve: resolveGate } = Promise.withResolvers<Responder>();
  let started = 0;
  let aborted = 0;
  const responder: Responder = (request) => {
    started += 1;
    const signal = request.signal;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        aborted += 1;
        reject(signal.reason);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      void gate.then((respond) => {
        if (signal.aborted) return;
        signal.removeEventListener('abort', onAbort);
        try {
          resolve(respond(request));
        } catch (error) {
          reject(error);
        }
      });
    });
  };
  return {
    responder,
    release: (respond: Responder) => resolveGate(respond),
    get started() {
      return started;
    },
    get aborted() {
      return aborted;
    },
  };
}

/** Captures either the resolved value or rejected error, plus virtual timestamp. */
const outcome = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ ok: true as const, value, at: Date.now() }),
    (error: unknown) => ({ ok: false as const, error, at: Date.now() }),
  );

describe('PoliceApiService single-flight coalescing', () => {
  const h = useServiceHarness();

  const area = (
    params: Record<string, string> = { date: '2026-08', lat: '52.63', lng: '-1.13' },
    options: {
      ctx?: ReturnType<typeof createMockContext>;
      budget?: ReturnType<typeof h.budget>;
      deadlineHint?: string;
      tooLargeHint?: string;
      attemptToDeadline?: boolean;
      notFoundIsMiss?: boolean;
      path?: string;
    } = {},
  ) =>
    h.service.queryArea(
      {
        path: options.path ?? '/crimes-street/all-crime',
        params,
        normalize: (json) => json as readonly number[],
        ...(options.deadlineHint ? { deadlineHint: options.deadlineHint } : {}),
        ...(options.tooLargeHint ? { tooLargeHint: options.tooLargeHint } : {}),
        ...(options.attemptToDeadline ? { attemptToDeadline: true } : {}),
        ...(options.notFoundIsMiss ? { notFoundIsMiss: true } : {}),
      },
      options.ctx ?? h.ctx,
      options.budget ?? h.budget(),
    );

  describe('coalesces concurrent cold calls across all 10 in-scope methods', () => {
    it.each([
      {
        name: 'getAvailability',
        path: '/crimes-street-dates',
        register: () =>
          h.upstream.route('GET', '/crimes-street-dates', delayed(200, jsonOk(streetDatesBody()))),
        call: () => h.service.getAvailability(createMockContext(), h.budget()),
      },
      {
        name: 'getForces',
        path: '/forces',
        register: () => h.upstream.route('GET', '/forces', delayed(200, jsonOk(forcesBody()))),
        call: () => h.service.getForces(createMockContext(), h.budget()),
      },
      {
        name: 'getCategories',
        path: '/crime-categories',
        register: () =>
          h.upstream.route('GET', '/crime-categories', delayed(200, jsonOk(categoriesBody()))),
        call: () => h.service.getCategories(createMockContext(), h.budget()),
      },
      {
        name: 'getForceDetail',
        path: '/forces/leicestershire',
        register: () =>
          h.upstream.route(
            'GET',
            '/forces/leicestershire',
            delayed(200, jsonOk(forceDetailBody())),
          ),
        call: () => h.service.getForceDetail('leicestershire', createMockContext(), h.budget()),
      },
      {
        name: 'getNeighbourhoods',
        path: '/leicestershire/neighbourhoods',
        register: () =>
          h.upstream.route(
            'GET',
            '/leicestershire/neighbourhoods',
            delayed(200, jsonOk(neighbourhoodsBody())),
          ),
        call: () => h.service.getNeighbourhoods('leicestershire', createMockContext(), h.budget()),
      },
      {
        name: 'locate',
        path: '/locate-neighbourhood',
        register: () =>
          h.upstream.route('GET', '/locate-neighbourhood', delayed(200, jsonOk(locateBody()))),
        call: () => h.service.locate(52.63, -1.13, createMockContext(), h.budget()),
      },
      {
        name: 'getBoundary',
        path: '/leicestershire/NX01/boundary',
        register: () =>
          h.upstream.route(
            'GET',
            '/leicestershire/NX01/boundary',
            delayed(200, jsonOk(boundaryBody())),
          ),
        call: () =>
          h.service.getBoundary('leicestershire', 'NX01', createMockContext(), h.budget()),
      },
      {
        name: 'queryArea',
        path: '/crimes-street/all-crime',
        register: () =>
          h.upstream.route('GET', '/crimes-street/all-crime', delayed(200, jsonOk([1, 2, 3]))),
        call: () =>
          area({ date: '2026-08', lat: '52.63', lng: '-1.13' }, { ctx: createMockContext() }),
      },
      {
        name: 'getCrimeHistory',
        path: `/outcomes-for-crime/${PERSISTENT_ID}`,
        register: () =>
          h.upstream.route(
            'GET',
            `/outcomes-for-crime/${PERSISTENT_ID}`,
            delayed(200, jsonOk(crimeHistoryBody(PERSISTENT_ID))),
          ),
        call: () => h.service.getCrimeHistory(PERSISTENT_ID, createMockContext(), h.budget()),
      },
    ])(
      '$name sends exactly 1 upstream request for a 6-way concurrent burst (past 3/s and AREA_SLOTS=3)',
      async ({ path, register, call }) => {
        register();
        const start = Date.now();
        const results = await settle(Promise.all(Array.from({ length: 6 }, () => call())));
        expect(h.upstream.count(path)).toBe(1);
        for (const result of results) expect(result).toEqual(results[0]);
        // All 6 settle on the single 200 ms request without hitting the 1000 ms second pacer window.
        expect(Date.now() - start).toBeLessThan(1000);
      },
    );

    it('coalesces locate calls that round to the same 6 dp coordinate key', async () => {
      h.upstream.route('GET', '/locate-neighbourhood', delayed(200, jsonOk(locateBody())));
      const results = await settle(
        Promise.all([
          h.service.locate(52.6300001, -1.1300002, createMockContext(), h.budget()),
          h.service.locate(52.6300004, -1.1300004, createMockContext(), h.budget()),
        ]),
      );
      expect(h.upstream.count('/locate-neighbourhood')).toBe(1);
      expect(results[0]).toEqual(results[1]);
    });

    it('coalesces queryArea calls whose params differ only in key order', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', delayed(200, jsonOk([7, 8])));
      const [first, second] = await settle(
        Promise.all([
          area({ date: '2026-08', lat: '52.63', lng: '-1.13' }),
          area({ lng: '-1.13', date: '2026-08', lat: '52.63' }),
        ]),
      );
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
      expect(
        first.kind === 'found' && second.kind === 'found' && first.value === second.value,
      ).toBe(true);
    });

    it('keeps sequential getCrimeHistory hits uncached while coalescing concurrent ones and caching 404s', async () => {
      const path = `/outcomes-for-crime/${PERSISTENT_ID}`;
      h.upstream.route('GET', path, delayed(200, jsonOk(crimeHistoryBody(PERSISTENT_ID))));
      const [a, b] = await settle(
        Promise.all([
          h.service.getCrimeHistory(PERSISTENT_ID, createMockContext(), h.budget()),
          h.service.getCrimeHistory(PERSISTENT_ID, createMockContext(), h.budget()),
        ]),
      );
      expect(a).toEqual(b);
      expect(h.upstream.count(path)).toBe(1);

      // Sequential call after settlement still goes upstream (Design Decision 34).
      await settle(h.service.getCrimeHistory(PERSISTENT_ID, createMockContext(), h.budget()));
      expect(h.upstream.count(path)).toBe(2);

      // Concurrent 404s coalesce and cache the miss.
      const missingId = 'c'.repeat(64);
      const missingPath = `/outcomes-for-crime/${missingId}`;
      h.upstream.route('GET', missingPath, delayed(200, plainNotFound));
      const misses = await settle(
        Promise.all([
          h.service.getCrimeHistory(missingId, createMockContext(), h.budget()),
          h.service.getCrimeHistory(missingId, createMockContext(), h.budget()),
        ]),
      );
      expect(misses).toEqual([{ kind: 'miss' }, { kind: 'miss' }]);
      expect(h.upstream.count(missingPath)).toBe(1);
      await settle(h.service.getCrimeHistory(missingId, createMockContext(), h.budget()));
      expect(h.upstream.count(missingPath)).toBe(1);
    });

    it('coalesces concurrent recheckLatest calls to 1 /crime-last-updated and 1 availability refresh, logging on each active waiter', async () => {
      h.upstream.route(
        'GET',
        '/crimes-street-dates',
        sequence(
          jsonOk(streetDatesBody({ to: '2026-08' })),
          delayed(200, jsonOk(streetDatesBody({ to: '2026-09' }))),
        ),
      );
      h.upstream.route(
        'GET',
        '/crime-last-updated',
        delayed(200, jsonOk(lastUpdatedBody('2026-09-01'))),
      );
      // Warm availability with 2026-08 first.
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      expect(h.upstream.count('/crimes-street-dates')).toBe(1);

      const ctx1 = createMockContext();
      const ctx2 = createMockContext();
      const ctx3 = createMockContext();
      const results = await settle(
        Promise.all([
          h.service.resolveMonth('2026-09', ctx1, h.budget()),
          h.service.resolveMonth('2026-09', ctx2, h.budget()),
          h.service.resolveMonth('2026-09', ctx3, h.budget()),
        ]),
      );

      expect(h.upstream.count('/crime-last-updated')).toBe(1);
      expect(h.upstream.count('/crimes-street-dates')).toBe(2);
      for (const res of results) {
        expect(res).toMatchObject({ kind: 'ok', month: '2026-09' });
        expect(res.availability.latest).toBe('2026-09');
      }
      for (const ctx of [ctx1, ctx2, ctx3]) {
        expect((ctx.log as MockContextLogger).calls).toContainEqual(
          expect.objectContaining({
            level: 'info',
            msg: 'data.police.uk published a newer month; refreshing availability',
            data: { latest: '2026-09' },
          }),
        );
      }
    });

    it('does not coalesce out-of-scope uncached neighbourhood reads', async () => {
      h.upstream.route(
        'GET',
        '/leicestershire/NX01',
        delayed(200, jsonOk(neighbourhoodDetailBody())),
      );
      await settle(
        Promise.all([
          h.service.getNeighbourhood('leicestershire', 'NX01', createMockContext(), h.budget()),
          h.service.getNeighbourhood('leicestershire', 'NX01', createMockContext(), h.budget()),
        ]),
      );
      expect(h.upstream.count('/leicestershire/NX01')).toBe(2);
    });
  });

  describe('pre-flight fast paths, cancellation isolation, and orphan cleanup', () => {
    it('rejects a pre-aborted or budget-exhausted caller before joining an active flight without disturbing it', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', '/forces', gate.responder);

      const active = h.service.getForces(createMockContext(), h.budget());
      await untilReal(() => gate.started === 1);

      const preAborted = new AbortController();
      const abortReason = new Error('already gone');
      preAborted.abort(abortReason);
      await expect(h.service.getForces(h.ctxWith(preAborted.signal), h.budget())).rejects.toBe(
        abortReason,
      );

      const expired = await outcome(
        h.service.getForces(createMockContext(), { deadlineAt: Date.now() }),
      );
      expect(expired.ok).toBe(false);
      expect((expired as { error: McpError }).error.data).toMatchObject({
        reason: 'call_budget_exhausted',
      });

      expect(gate.aborted).toBe(0);
      gate.release(jsonOk(forcesBody()));
      expect(await settle(active)).toEqual(forcesBody());
      expect(h.upstream.count('/forces')).toBe(1);
    });

    it('isolates cancellation of 1 of 2 waiters: cancelled rejects immediately while the other succeeds and caches', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', '/forces', gate.responder);

      const c1 = new AbortController();
      const reason = new Error('waiter 1 left');
      const w1 = outcome(h.service.getForces(h.ctxWith(c1.signal), h.budget()));
      const w2 = outcome(h.service.getForces(createMockContext(), h.budget()));
      await untilReal(() => gate.started === 1);

      c1.abort(reason);
      const r1 = await w1;
      expect(r1.ok).toBe(false);
      expect((r1 as { error: unknown }).error).toBe(reason);
      expect(gate.aborted).toBe(0);

      gate.release(jsonOk(forcesBody()));
      const r2 = await settle(w2);
      expect(r2).toMatchObject({ ok: true, value: forcesBody() });
      expect(h.upstream.count('/forces')).toBe(1);

      // Cached for subsequent caller.
      expect(await settle(h.service.getForces(createMockContext(), h.budget()))).toEqual(
        forcesBody(),
      );
      expect(h.upstream.count('/forces')).toBe(1);
    });

    it('aborts the shared flight, frees slots, and caches nothing when the last waiter cancels', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', '/crimes-street/all-crime', gate.responder);

      const c1 = new AbortController();
      const c2 = new AbortController();
      const r1Reason = new Error('first gone');
      const r2Reason = new Error('second gone');
      const w1 = outcome(area({ date: '2026-08', n: '1' }, { ctx: h.ctxWith(c1.signal) }));
      const w2 = outcome(area({ date: '2026-08', n: '1' }, { ctx: h.ctxWith(c2.signal) }));
      await untilReal(() => gate.started === 1);

      c1.abort(r1Reason);
      expect((await w1).ok).toBe(false);
      expect(gate.aborted).toBe(0);

      c2.abort(r2Reason);
      const r2 = await w2;
      expect(r2.ok).toBe(false);
      expect((r2 as { error: unknown }).error).toBe(r2Reason);
      expect(gate.aborted).toBe(1);

      // Nothing was cached; the next call starts fresh immediately and succeeds.
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([42]));
      const fresh = await settle(area({ date: '2026-08', n: '1' }));
      expect(fresh).toEqual({ kind: 'found', value: [42], weight: 5 });
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(2);
    });

    const collectGarbage = (() => {
      const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;
      if (bun) return () => bun.gc(true);
      setFlagsFromString('--expose-gc');
      return runInNewContext('gc') as () => void;
    })();

    it('still aborts a hanging shared flight after garbage collection when its last waiter cancels', async () => {
      h.upstream.route('GET', '/forces', hang);
      const controller = new AbortController();
      const reason = new Error('gone after gc');
      const pending = outcome(h.service.getForces(h.ctxWith(controller.signal), h.budget()));
      await untilReal(() => h.upstream.count('/forces') === 1);

      for (let round = 0; round < 3; round++) {
        collectGarbage();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      controller.abort(reason);
      const res = await settle(pending);
      expect(res.ok).toBe(false);
      expect((res as { error: unknown }).error).toBe(reason);
    });
  });

  describe('caller budget isolation and dynamic Retry-After', () => {
    it('lets a full-budget joiner succeed when a 10 s narrow-budget starter times out', async () => {
      h.upstream.route('GET', '/locate-neighbourhood', delayed(15_000, jsonOk(locateBody())));
      const start = Date.now();
      const narrow = outcome(
        h.service.locate(
          52.63,
          -1.13,
          createMockContext(),
          h.service.narrowBudget(h.budget(), 10_000),
        ),
      );
      const full = outcome(h.service.locate(52.63, -1.13, createMockContext(), h.budget()));
      const [rNarrow, rFull] = await settle(Promise.all([narrow, full]));

      expect(rNarrow.ok).toBe(false);
      const narrowErr = (rNarrow as { error: McpError }).error;
      expect(narrowErr.code).toBe(JsonRpcErrorCode.Timeout);
      expect(narrowErr.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        retryable: true,
        retryAttempts: 1,
      });
      expect(rNarrow.at - start).toBeGreaterThanOrEqual(10_000);
      expect(rNarrow.at - start).toBeLessThan(10_200);

      expect(rFull.ok).toBe(true);
      expect((rFull as { value: unknown }).value).toMatchObject({ kind: 'found' });
      expect(rFull.at - start).toBeGreaterThanOrEqual(15_000);
      expect(h.upstream.count('/locate-neighbourhood')).toBe(1);
    });

    it('rejects a narrow waiter with pacer_shed when its deadline fires before the flight leaves the queue, while a full joiner still succeeds', async () => {
      // Fill all 4 pacer slots for 15 s.
      for (let i = 0; i < 4; i++) {
        h.upstream.route(
          'GET',
          `/leicestershire/B${i}/boundary`,
          delayed(15_000, jsonOk(boundaryBody())),
        );
      }
      h.upstream.route('GET', '/forces', jsonOk(forcesBody()));
      const blockers = Array.from({ length: 4 }, (_, i) =>
        h.service.getBoundary('leicestershire', `B${i}`, createMockContext(), h.budget()),
      );
      const start = Date.now();
      const narrow = outcome(
        h.service.getForces(createMockContext(), h.service.narrowBudget(h.budget(), 10_000)),
      );
      const full = outcome(h.service.getForces(createMockContext(), h.budget()));
      const [rNarrow, rFull] = await settle(Promise.all([narrow, full, Promise.all(blockers)]));

      expect(rNarrow.ok).toBe(false);
      const err = (rNarrow as { error: McpError }).error;
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toEqual({ reason: 'pacer_shed', retryable: true });
      expect(rNarrow.at - start).toBeGreaterThanOrEqual(10_000);
      expect(rNarrow.at - start).toBeLessThan(10_200);

      expect(rFull).toMatchObject({ ok: true, value: forcesBody() });
      expect(h.upstream.count('/forces')).toBe(1);
    });

    it('applies each waiter own deadlineHint when the flight hits its 45 s cap while a later joiner still has budget left', async () => {
      h.upstream.route('GET', '/outcomes-at-location', hang);
      const start = Date.now();
      const first = outcome(
        area(
          { date: '2026-08', lat: '52.63', lng: '-1.13' },
          {
            path: '/outcomes-at-location',
            attemptToDeadline: true,
            deadlineHint: 'Hint for starter.',
            ctx: createMockContext(),
          },
        ),
      );
      await untilReal(() => h.upstream.count('/outcomes-at-location') === 1);
      await vi.advanceTimersByTimeAsync(10_000);
      const later = outcome(
        area(
          { date: '2026-08', lat: '52.63', lng: '-1.13' },
          {
            path: '/outcomes-at-location',
            attemptToDeadline: true,
            deadlineHint: 'Hint for joiner.',
            ctx: createMockContext(),
            budget: h.budget(),
          },
        ),
      );
      const [r1, r2] = await settle(Promise.all([first, later]));
      expect(r1.ok).toBe(false);
      expect(r2.ok).toBe(false);
      expect((r1 as { error: McpError }).error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        recovery: { hint: 'Hint for starter.' },
      });
      expect((r2 as { error: McpError }).error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        recovery: { hint: 'Hint for joiner.' },
      });
      expect(r2.at - start).toBeGreaterThanOrEqual(45_000);
      expect(r2.at - start).toBeLessThan(45_500);
      expect(h.upstream.count('/outcomes-at-location')).toBe(1);
    });

    it('fails fast immediately on Retry-After when no active waiter can fit the wait', async () => {
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        sequence(rateLimited('20'), jsonOk(locateBody())),
      );
      const start = Date.now();
      const w1 = outcome(
        h.service.locate(
          52.63,
          -1.13,
          createMockContext(),
          h.service.narrowBudget(h.budget(), 10_000),
        ),
      );
      const w2 = outcome(
        h.service.locate(
          52.63,
          -1.13,
          createMockContext(),
          h.service.narrowBudget(h.budget(), 25_000),
        ),
      );
      const [r1, r2] = await settle(Promise.all([w1, w2]));

      for (const r of [r1, r2]) {
        expect(r.ok).toBe(false);
        expect((r as { error: McpError }).error.code).toBe(JsonRpcErrorCode.RateLimited);
        expect((r as { error: McpError }).error.data).toMatchObject({
          reason: 'rate_limited',
          retryable: true,
          recovery: { hint: RATE_LIMITED_HINT(20) },
        });
        expect(r.at - start).toBeLessThan(1000);
      }
      expect(h.upstream.count('/locate-neighbourhood')).toBe(1);
    });

    it('detaches and fails fast a non-fitting waiter on Retry-After while a fitting waiter retries and succeeds', async () => {
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        sequence(rateLimited('30'), jsonOk(locateBody())),
      );
      const start = Date.now();
      const narrow = outcome(
        h.service.locate(
          52.63,
          -1.13,
          createMockContext(),
          h.service.narrowBudget(h.budget(), 10_000),
        ),
      );
      const full = outcome(h.service.locate(52.63, -1.13, createMockContext(), h.budget()));
      const [rNarrow, rFull] = await settle(Promise.all([narrow, full]));

      // Narrow waiter fails fast at t=0 rather than stalling 10 s.
      expect(rNarrow.ok).toBe(false);
      expect((rNarrow as { error: McpError }).error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect((rNarrow as { error: McpError }).error.data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: RATE_LIMITED_HINT(30) },
      });
      expect(rNarrow.at - start).toBeLessThan(1000);

      // Full waiter waits out the 30 s Retry-After, retries, and succeeds.
      expect(rFull).toMatchObject({ ok: true, value: { kind: 'found' } });
      expect(rFull.at - start).toBeGreaterThanOrEqual(30_000);
      expect(h.upstream.count('/locate-neighbourhood')).toBe(2);
    });

    it('exhausts cleanly on the final attempt for all active waiters on persistent 429 Retry-After', async () => {
      h.upstream.route('GET', '/forces', rateLimited('2'));
      // 15 s fits attempt 1 (t=0, 2 s <= 5 s) and attempt 2 (t=2 s, 4 s <= 5 s),
      // then fails the 10 s margin on attempt 3 (t=4 s, 6 s > 5 s) — on the final attempt
      // both waiters must receive the enriched 3-attempt exhaustion error, not an early split.
      const w1 = outcome(
        h.service.getForces(createMockContext(), h.service.narrowBudget(h.budget(), 15_000)),
      );
      const w2 = outcome(h.service.getForces(createMockContext(), h.budget()));
      const [r1, r2] = await settle(Promise.all([w1, w2]));

      for (const r of [r1, r2]) {
        expect(r.ok).toBe(false);
        const err = (r as { error: McpError }).error;
        expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(err.message).toContain('failed after 3 attempts');
        expect(err.data).toMatchObject({
          reason: 'rate_limited',
          retryable: true,
          retryAttempts: 3,
        });
      }
      expect(h.upstream.count('/forces')).toBe(3);
    });

    it('exhausts cleanly on the final attempt for a solo narrow waiter on persistent 429 Retry-After', async () => {
      h.upstream.route('GET', '/forces', rateLimited('2'));
      const res = await settle(
        outcome(
          h.service.getForces(createMockContext(), h.service.narrowBudget(h.budget(), 15_000)),
        ),
      );

      expect(res.ok).toBe(false);
      const err = (res as { error: McpError }).error;
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.message).toContain('failed after 3 attempts');
      expect(err.data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        retryAttempts: 3,
      });
      expect(h.upstream.count('/forces')).toBe(3);
    });
  });

  describe('queryArea vs queryRangeMonth and per-waiter area outcomes', () => {
    const ROUTE = '/crimes-street/all-crime';
    const july = (opts: { tooLargeHint?: string } = {}) => ({
      path: ROUTE,
      params: { date: '2026-07' },
      normalize: (json: unknown) => json as readonly number[],
      ...opts,
    });

    const holdAreaSlots = async (ms = 25_000) => {
      let held = 0;
      h.upstream.route('GET', ROUTE, (request) => {
        if (new URL(request.url).searchParams.get('date') === '2026-07') {
          return emptyArrayOk(request);
        }
        held += 1;
        return delayed(ms, emptyArrayOk)(request);
      });
      const done = Promise.all(['A', 'B', 'C'].map((n) => area({ date: '2026-08', n })));
      await untilReal(() => held === 3);
      return { done };
    };

    it('resolves a late queryRangeMonth waiter without affecting a concurrent queryArea on the same key', async () => {
      const { done: holders } = await holdAreaSlots(25_000);
      await vi.advanceTimersByTimeAsync(6000);
      // Budget opened at t=0 -> after waiting until t=25 s, only 25 s remain (< 30 s fullAttempt).
      const rangeBudget = { deadlineAt: Date.now() + 44_000 };
      const singleBudget = h.budget();

      const rangeCall = h.service.queryRangeMonth(july(), createMockContext(), rangeBudget);
      const areaCall = h.service.queryArea(july(), createMockContext(), singleBudget);
      const [rangeResult, areaResult] = await settle(Promise.all([rangeCall, areaCall, holders]));

      expect(rangeResult).toEqual({ kind: 'late' });
      expect(areaResult).toEqual({ kind: 'found', value: [], weight: 2.5 });
      const julyCalls = h.upstream
        .callsTo(ROUTE)
        .filter((call) => call.query.get('date') === '2026-07');
      expect(julyCalls).toHaveLength(1);
    });

    it('sends 0 upstream requests when all concurrent queryRangeMonth waiters go late', async () => {
      const { done: holders } = await holdAreaSlots(25_000);
      await vi.advanceTimersByTimeAsync(6000);
      const shortBudget = { deadlineAt: Date.now() + 44_000 };

      const [r1, r2] = await settle(
        Promise.all([
          h.service.queryRangeMonth(july(), createMockContext(), shortBudget),
          h.service.queryRangeMonth(july(), createMockContext(), shortBudget),
          holders,
        ]),
      );
      expect(r1).toEqual({ kind: 'late' });
      expect(r2).toEqual({ kind: 'late' });
      const julyCalls = h.upstream
        .callsTo(ROUTE)
        .filter((call) => call.query.get('date') === '2026-07');
      expect(julyCalls).toHaveLength(0);
    });

    it('lets a queryRangeMonth joining an already-sent flight await the result instead of returning late', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', ROUTE, gate.responder);

      const starter = h.service.queryArea(july(), createMockContext(), h.budget());
      await untilReal(() => gate.started === 1);

      // Only 15 s left (< 30 s), but the upstream request is already in flight.
      const joiner = h.service.queryRangeMonth(
        july(),
        createMockContext(),
        h.service.narrowBudget(h.budget(), 15_000),
      );
      gate.release(jsonOk([1, 2]));
      const [r1, r2] = await settle(Promise.all([starter, joiner]));
      expect(r1).toEqual({ kind: 'found', value: [1, 2], weight: 6.25 });
      expect(r2).toEqual({ kind: 'found', value: [1, 2], weight: 6.25 });
      expect(h.upstream.count(ROUTE)).toBe(1);
    });

    it('applies each waiter own tooLargeHint on shared >32 MiB area responses', async () => {
      const { respond } = streamOfBytes(32 * MIB + 1, 1024 * 1024);
      h.upstream.route('GET', ROUTE, delayed(100, respond));

      const w1 = outcome(area({ date: '2026-08' }, { tooLargeHint: 'Shrink polygon.' }));
      const w2 = outcome(area({ date: '2026-08' }, { tooLargeHint: 'Use a smaller ring.' }));
      const [r1, r2] = await settle(Promise.all([w1, w2]));

      expect(r1.ok).toBe(false);
      expect(r2.ok).toBe(false);
      expect((r1 as { error: McpError }).error.data).toMatchObject({
        reason: 'area_too_large',
        recovery: { hint: 'Shrink polygon.' },
      });
      expect((r2 as { error: McpError }).error.data).toMatchObject({
        reason: 'area_too_large',
        recovery: { hint: 'Use a smaller ring.' },
      });
      expect(h.upstream.count(ROUTE)).toBe(1);
    });

    it('deduplicates area 503 while running refuseOverloaded under each waiter own ctx, budget, and tooLargeHint', async () => {
      h.upstream.route(
        'GET',
        ROUTE,
        delayed(100, () => {
          // Advance clock past waiter 2's 1 s budget without firing timers, matching boundary.test.ts:591.
          vi.setSystemTime(Date.now() + 2000);
          return new Response(null, { status: 503 });
        }),
      );
      h.upstream.route('GET', '/crime-last-updated', jsonOk(lastUpdatedBody()));

      const ctx1 = createMockContext();
      const ctx2 = createMockContext();
      const ctx3 = createMockContext();
      const w1 = outcome(
        area({ date: '2026-08' }, { ctx: ctx1, budget: h.budget(), tooLargeHint: 'Hint one.' }),
      );
      const w2 = outcome(
        area(
          { date: '2026-08' },
          { ctx: ctx2, budget: { deadlineAt: Date.now() + 1000 }, tooLargeHint: 'Hint two.' },
        ),
      );
      const w3 = outcome(
        area({ date: '2026-08' }, { ctx: ctx3, budget: h.budget(), tooLargeHint: 'Hint three.' }),
      );
      const [r1, r2, r3] = await settle(Promise.all([w1, w2, w3]));

      expect(h.upstream.count(ROUTE)).toBe(1);
      // Waiters 1 and 3 probe; waiter 2's budget is spent so it skips the probe and reports upstream_unavailable.
      expect(h.upstream.count('/crime-last-updated')).toBe(2);
      expect((r1 as { error: McpError }).error.data).toMatchObject({
        reason: 'area_too_large',
        recovery: { hint: 'Hint one.' },
      });
      expect((r2 as { error: McpError }).error.data).toMatchObject({
        reason: 'upstream_unavailable',
        retryable: true,
      });
      expect((r3 as { error: McpError }).error.data).toMatchObject({
        reason: 'area_too_large',
        recovery: { hint: 'Hint three.' },
      });
      expect((ctx1.log as MockContextLogger).calls).toContainEqual(
        expect.objectContaining({
          level: 'notice',
          data: { path: ROUTE, upstreamHealthy: true },
        }),
      );
      expect((ctx2.log as MockContextLogger).calls).toContainEqual(
        expect.objectContaining({
          level: 'notice',
          data: { path: ROUTE, upstreamHealthy: false },
        }),
      );
    });

    it('logs oversized uncached area (>32 MiB weight) on each active waiter and not on a cancelled waiter', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', ROUTE, gate.responder);

      const ctx1 = createMockContext();
      const ctx2 = createMockContext();
      const c3 = new AbortController();
      const ctx3 = h.ctxWith(c3.signal);

      const w1 = area({ date: '2026-08' }, { ctx: ctx1 });
      const w2 = area({ date: '2026-08' }, { ctx: ctx2 });
      const w3 = outcome(area({ date: '2026-08' }, { ctx: ctx3 }));
      await untilReal(() => gate.started === 1);

      c3.abort(new Error('left early'));
      await w3;

      gate.release(textOk(sizedJsonBody(26_843_546)));
      const [r1, r2] = await settle(Promise.all([w1, w2]));
      expect(r1.kind).toBe('found');
      expect(r2.kind).toBe('found');
      expect(h.upstream.count(ROUTE)).toBe(1);

      for (const ctx of [ctx1, ctx2]) {
        expect((ctx.log as MockContextLogger).calls).toContainEqual(
          expect.objectContaining({
            level: 'info',
            msg: 'Area response too large to cache; served uncached',
            data: { path: ROUTE, bytes: 26_843_546 },
          }),
        );
      }
      expect(
        (ctx3.log as MockContextLogger).calls.some((c) => c.msg.includes('too large to cache')),
      ).toBe(false);
    });
  });

  describe('generation-guarded cache invalidation races', () => {
    it('detaches pre-release area flights without aborting waiters and blocks stale areaCache writes', async () => {
      // Seed releaseSeen = '2026-08'.
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(HOUR + 1);

      const staleGate = deferredResponder();
      const freshGate = deferredResponder();
      let calls = 0;
      h.upstream.route('GET', '/crimes-street/all-crime', (request) => {
        calls += 1;
        return calls === 1 ? staleGate.responder(request) : freshGate.responder(request);
      });

      // Flight A starts under release '2026-08'.
      const staleCaller = area({ date: '2026-08' }, { ctx: createMockContext() });
      await untilReal(() => staleGate.started === 1);

      // Availability refreshes to '2026-09' -> clears areaCache, bumps areaGeneration, detaches Flight A.
      h.upstream.route('GET', '/crimes-street-dates', jsonOk(streetDatesBody({ to: '2026-09' })));
      expect((await settle(h.service.getAvailability(h.ctx, h.budget()))).latest).toBe('2026-09');
      expect(staleGate.aborted).toBe(0);

      // Caller B arrives for the same key -> starts a fresh Flight B (does NOT join stale Flight A).
      const freshCaller = area({ date: '2026-08' }, { ctx: createMockContext() });
      await untilReal(() => freshGate.started === 1);

      // Flight B finishes first and caches [2]; stale Flight A finishes later with [1] and must NOT overwrite cache.
      freshGate.release(jsonOk([2]));
      expect(await settle(freshCaller)).toEqual({ kind: 'found', value: [2], weight: 3.75 });

      staleGate.release(jsonOk([1]));
      expect(await settle(staleCaller)).toEqual({ kind: 'found', value: [1], weight: 3.75 });

      // Subsequent caller gets Flight B's cached [2], not stale [1].
      const cached = await settle(area({ date: '2026-08' }, { ctx: createMockContext() }));
      expect(cached).toEqual({ kind: 'found', value: [2], weight: 3.75 });
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(2);
    });

    it('leaves lastRecheckAt untouched when all recheckLatest waiters cancel mid-flight', async () => {
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      const gate = deferredResponder();
      h.upstream.route('GET', '/crime-last-updated', gate.responder);

      const c1 = new AbortController();
      const c2 = new AbortController();
      const r1 = outcome(h.service.resolveMonth('2026-09', h.ctxWith(c1.signal), h.budget()));
      const r2 = outcome(h.service.resolveMonth('2026-09', h.ctxWith(c2.signal), h.budget()));
      await untilReal(() => gate.started === 1);

      c1.abort(new Error('first cancelled'));
      c2.abort(new Error('second cancelled'));
      await Promise.all([r1, r2]);
      expect(gate.aborted).toBe(1);

      // Next call immediately re-checks without hitting the 60 s throttle.
      h.upstream.route('GET', '/crime-last-updated', jsonOk(lastUpdatedBody('2026-09-01')));
      h.upstream.route('GET', '/crimes-street-dates', jsonOk(streetDatesBody({ to: '2026-09' })));
      const res = await settle(h.service.resolveMonth('2026-09', createMockContext(), h.budget()));
      expect(res).toMatchObject({ kind: 'ok', month: '2026-09' });
      expect(h.upstream.count('/crime-last-updated')).toBe(2);
    });

    it('blocks stale getAvailability completion after recheckLatest refreshes during an expiry window', async () => {
      // Warm cache with 2026-08.
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(HOUR - 1000); // t = 59m59s, cache still warm for 1 s

      const lastUpdatedGate = deferredResponder();
      const staleAvailGate = deferredResponder();
      const freshAvailGate = deferredResponder();
      h.upstream.route('GET', '/crime-last-updated', lastUpdatedGate.responder);
      let datesCalls = 0;
      h.upstream.route('GET', '/crimes-street-dates', (request) => {
        datesCalls += 1;
        return datesCalls === 1
          ? staleAvailGate.responder(request)
          : freshAvailGate.responder(request);
      });

      // Caller R reads warm cache ('2026-08'), then enters recheckLatest and waits on /crime-last-updated.
      const recheckCaller = h.service.resolveMonth('2026-09', createMockContext(), h.budget());
      await untilReal(() => lastUpdatedGate.started === 1);

      // 2 s pass: availabilityCache expires; Caller A starts getAvailability Flight 1 (stale '2026-08').
      await vi.advanceTimersByTimeAsync(2000);
      const staleCaller = h.service.getAvailability(createMockContext(), h.budget());
      await untilReal(() => staleAvailGate.started === 1);

      // /crime-last-updated answers '2026-09-01' -> recheckLatest bumps availabilityGeneration,
      // detaches Flight 1 without aborting Caller A, and starts fresh Flight 2 ('2026-09').
      lastUpdatedGate.release(jsonOk(lastUpdatedBody('2026-09-01')));
      await untilReal(() => freshAvailGate.started === 1);
      expect(staleAvailGate.aborted).toBe(0);

      // Fresh Flight 2 completes with '2026-09'.
      freshAvailGate.release(jsonOk(streetDatesBody({ to: '2026-09' })));
      const recheckResult = await settle(recheckCaller);
      expect(recheckResult).toMatchObject({ kind: 'ok', month: '2026-09' });
      expect(recheckResult.availability.latest).toBe('2026-09');

      // Now seed an area entry under '2026-09'.
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([99]));
      await settle(area({ date: '2026-09' }));

      // Stale Flight 1 finally finishes with '2026-08': Caller A resolves cleanly,
      // but availabilityCache stays '2026-09', releaseSeen stays '2026-09', and areaCache stays intact!
      staleAvailGate.release(jsonOk(streetDatesBody({ to: '2026-08' })));
      expect((await settle(staleCaller)).latest).toBe('2026-08');

      expect(
        (await settle(h.service.getAvailability(createMockContext(), h.budget()))).latest,
      ).toBe('2026-09');
      expect(await settle(area({ date: '2026-09' }))).toEqual({
        kind: 'found',
        value: [99],
        weight: 5,
      });
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });
  });

  describe('failure cleanup, HTTP 400 ctx.log isolation, and dispose()', () => {
    it('fans out errors, deletes the failed flight, and lets the next caller retry fresh', async () => {
      h.upstream.route('GET', '/forces', status(502));
      const [r1, r2] = await settle(
        Promise.all([
          outcome(h.service.getForces(createMockContext(), h.budget())),
          outcome(h.service.getForces(createMockContext(), h.budget())),
        ]),
      );
      expect(r1.ok).toBe(false);
      expect(r2.ok).toBe(false);
      expect((r1 as { error: McpError }).error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((r2 as { error: McpError }).error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(h.upstream.count('/forces')).toBe(3);

      // Next call retries fresh and succeeds.
      h.upstream.route('GET', '/forces', jsonOk(forcesBody()));
      expect(await settle(h.service.getForces(createMockContext(), h.budget()))).toEqual(
        forcesBody(),
      );
      expect(h.upstream.count('/forces')).toBe(4);
    });

    it('logs HTTP 400 on every active waiter ctx.log and never on a cancelled waiter', async () => {
      const gate = deferredResponder();
      h.upstream.route('GET', '/forces', gate.responder);

      const ctx1 = createMockContext();
      const ctx2 = createMockContext();
      const c3 = new AbortController();
      const ctx3 = h.ctxWith(c3.signal);

      const w1 = outcome(h.service.getForces(ctx1, h.budget()));
      const w2 = outcome(h.service.getForces(ctx2, h.budget()));
      const w3 = outcome(h.service.getForces(ctx3, h.budget()));
      await untilReal(() => gate.started === 1);

      c3.abort(new Error('cancelled before 400'));
      await w3;

      gate.release(htmlBadRequest);
      const [r1, r2] = await settle(Promise.all([w1, w2]));
      expect((r1 as { error: McpError }).error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect((r2 as { error: McpError }).error.code).toBe(JsonRpcErrorCode.InvalidParams);

      for (const ctx of [ctx1, ctx2]) {
        const errorLogs = (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'error');
        expect(errorLogs).toHaveLength(1);
        expect(errorLogs[0]?.msg).toContain('HTTP 400');
      }
      expect((ctx3.log as MockContextLogger).calls.some((c) => c.level === 'error')).toBe(false);
      expect(h.upstream.count('/forces')).toBe(1);
    });

    it('dispose() aborts active and detached flights and clears all waiter deadline timers cleanly', async () => {
      // Seed releaseSeen = '2026-08' so we can also test a generation-detached flight during dispose().
      await settle(h.service.getAvailability(h.ctx, h.budget()));
      await vi.advanceTimersByTimeAsync(HOUR + 1);

      const forcesGate = deferredResponder();
      const areaGate = deferredResponder();
      h.upstream.route('GET', '/forces', forcesGate.responder);
      h.upstream.route('GET', '/crimes-street/all-crime', areaGate.responder);

      const f1 = outcome(h.service.getForces(createMockContext(), h.budget()));
      const f2 = outcome(h.service.getForces(createMockContext(), h.budget()));
      const detachedArea = outcome(area({ date: '2026-08' }, { ctx: createMockContext() }));
      await untilReal(() => forcesGate.started === 1 && areaGate.started === 1);

      // Trigger release bump so the area flight is detached from byKey while still active.
      h.upstream.route('GET', '/crimes-street-dates', jsonOk(streetDatesBody({ to: '2026-09' })));
      await settle(h.service.getAvailability(h.ctx, h.budget()));

      h.service.dispose();

      expect(forcesGate.aborted).toBe(1);
      expect(areaGate.aborted).toBe(1);

      const [rf1, rf2, rArea] = await Promise.all([f1, f2, detachedArea]);
      expect(rf1.ok).toBe(false);
      expect(rf2.ok).toBe(false);
      expect(rArea.ok).toBe(false);
      // Let aborted attempt/withRetry finally blocks clear their internal timers.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
