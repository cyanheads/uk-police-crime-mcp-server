/**
 * @fileoverview Every tool's envelope for the upstream failures that outlast the
 * request boundary's retries, through `runToolContract` (the production error
 * envelope, declared recovery fill included): an upstream 429 as `rate_limited`
 * naming its wait (delta-seconds and HTTP-date) or the declared hint, failing at
 * once when the wait would leave the next attempt under 10 s, exhausted 5xx and
 * network failures as `upstream_unavailable` (naming a 503's `Retry-After` off
 * the area routes), the retry deadline — or retries ending in an attempt timeout
 * before it — as retryable `retry_deadline_exceeded` (the outcomes route with its
 * own hint), a pacer shed as retryable `pacer_shed`, and a cancellation during a
 * Retry-After wait as `RequestCancelled`. Each is pinned on
 * `structuredContent.error` and in `content[]`, and every tool's declared
 * contract for the four reasons is pinned as one.
 * @module tests/tools/upstream-failures.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { findNeighbourhoodTool } from '@/mcp-server/tools/definitions/find-neighbourhood.tool.js';
import { getCrimeOutcomesTool } from '@/mcp-server/tools/definitions/get-crime-outcomes.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { searchOutcomesTool } from '@/mcp-server/tools/definitions/search-outcomes.tool.js';
import { searchStopsTool } from '@/mcp-server/tools/definitions/search-stops.tool.js';
import {
  areaOutcomeRecord,
  boundaryBody,
  crimeRecord,
  emptyArrayOk,
  forcesBody,
  hang,
  jsonOk,
  locateBody,
  locateBy,
  neighbourhoodDetailBody,
  networkError,
  plainNotFound,
  type Responder,
  rateLimited,
  rateLimitedUntil,
  STRADDLE_RING,
  STRADDLE_SAMPLES,
  sequence,
  status,
  stopRecord,
} from '../fixtures/police-api-upstream.js';
import {
  crimeHistoryBody,
  delayed,
  neighbourhoodRoutes,
  persistentIds,
} from '../fixtures/police-api-upstream-w3.js';
import { settle, type Upstream, useToolHarness } from '../fixtures/service-harness.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;

/** Virtual-clock step for these long waits; their timing assertions are whole seconds. */
const STEP_MS = 200;

const RATE_LIMITED_HINT = (seconds: number) =>
  `data.police.uk is rate-limiting this server; call again in ${seconds} s.`;
const SHED_HINT = (seconds: number) =>
  `This server's queue for data.police.uk is busy; call again in ${seconds} s.`;
const SHED_DECLARED =
  "This server's queue for data.police.uk is busy; wait a few seconds, then call this tool again.";
const RATE_LIMITED_DECLARED =
  'data.police.uk is rate-limiting this server; wait a few seconds, then call this tool again.';
const UNAVAILABLE_HINT = (seconds: number) =>
  `data.police.uk is not answering right now; call again in ${seconds} s.`;
const UNAVAILABLE_DECLARED =
  'data.police.uk is not answering right now; call this tool again in a few minutes.';
const DEADLINE_DECLARED =
  'data.police.uk did not answer within the time one call allows; call this tool again in a minute.';
const OUTCOMES_DEADLINE_HINT =
  "data.police.uk is still preparing this month's outcomes, which can take longer than one call allows when the month has not been asked for recently; run the same search again shortly and it usually succeeds.";
const SHED_MESSAGE =
  'Too many requests to data.police.uk are queued in this server, so this one was not sent.';

const text = (result: Result) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

const errorOf = (result: Result) => {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
  return (
    result.structuredContent as unknown as {
      error: {
        code: number;
        message: string;
        data: {
          reason?: string;
          recovery?: { hint: string };
          retryable?: boolean;
          [k: string]: unknown;
        };
      };
    }
  ).error;
};

const [PERSISTENT_ID] = persistentIds(1) as [string];
const POINT = { area: 'point', lat: 52.63, lng: -1.13, month: '2026-07' } as const;
const withSignal = (signal?: AbortSignal) => (signal ? { context: { signal } } : undefined);
const locates = (upstream: Upstream) => {
  upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
};

interface ToolCase {
  /** `path` is an area route, where a 503 is a value answered by one health probe, never retried. */
  readonly areaRoute?: true;
  /** Routes the call needs besides the reference ones and `path`. */
  readonly arrange?: (upstream: Upstream) => void;
  /** The hint a failure at the retry deadline carries. */
  readonly deadlineHint: string;
  /** Requests a call that never gets an answer sends before the deadline. */
  readonly hangRequests: number;
  readonly name: string;
  /** A success on `path`. */
  readonly ok: Responder;
  /** The one route whose failure the call cannot get past. */
  readonly path: string;
  readonly run: (signal?: AbortSignal) => Promise<Result>;
}

const CASES: readonly ToolCase[] = [
  {
    name: 'ukcrime_list_reference',
    path: '/forces',
    ok: jsonOk(forcesBody()),
    hangRequests: 2,
    deadlineHint: DEADLINE_DECLARED,
    run: (signal) => runToolContract(listReferenceTool, { topic: 'forces' }, withSignal(signal)),
  },
  {
    name: 'ukcrime_search_crimes',
    path: '/crimes-street/all-crime',
    areaRoute: true,
    ok: emptyArrayOk,
    arrange: locates,
    hangRequests: 2,
    deadlineHint: DEADLINE_DECLARED,
    run: (signal) => runToolContract(searchCrimesTool, { ...POINT }, withSignal(signal)),
  },
  {
    name: 'ukcrime_search_outcomes',
    path: '/outcomes-at-location',
    areaRoute: true,
    ok: emptyArrayOk,
    arrange: locates,
    hangRequests: 1,
    deadlineHint: OUTCOMES_DEADLINE_HINT,
    run: (signal) => runToolContract(searchOutcomesTool, { ...POINT }, withSignal(signal)),
  },
  {
    name: 'ukcrime_search_stops',
    path: '/stops-force',
    areaRoute: true,
    ok: emptyArrayOk,
    hangRequests: 2,
    deadlineHint: DEADLINE_DECLARED,
    run: (signal) =>
      runToolContract(
        searchStopsTool,
        { area: 'force', force: 'leicestershire', month: '2026-07' },
        withSignal(signal),
      ),
  },
  {
    name: 'ukcrime_get_crime_outcomes',
    path: `/outcomes-for-crime/${PERSISTENT_ID}`,
    ok: jsonOk(crimeHistoryBody(PERSISTENT_ID)),
    hangRequests: 2,
    deadlineHint: DEADLINE_DECLARED,
    run: (signal) =>
      runToolContract(
        getCrimeOutcomesTool,
        { persistent_ids: [PERSISTENT_ID] },
        withSignal(signal),
      ),
  },
  {
    name: 'ukcrime_find_neighbourhood',
    path: '/leicestershire/NX01',
    ok: jsonOk(neighbourhoodDetailBody({ id: 'NX01' })),
    arrange: (upstream) => {
      neighbourhoodRoutes(upstream);
    },
    hangRequests: 2,
    deadlineHint: DEADLINE_DECLARED,
    run: (signal) =>
      runToolContract(
        findNeighbourhoodTool,
        { force: 'leicestershire', neighbourhood_id: 'NX01', include: [] },
        withSignal(signal),
      ),
  },
];

describe('upstream failures that outlast the retries, on every tool', () => {
  const h = useToolHarness();

  it.each([
    ['crimes', searchCrimesTool, '/crimes-street/all-crime'],
    ['outcomes', searchOutcomesTool, '/outcomes-at-location'],
    ['stops', searchStopsTool, '/stops-street'],
  ] as const)(
    '%s discloses unresolved point coverage on both surfaces',
    async (_name, tool, path) => {
      h.upstream.route('GET', path, emptyArrayOk);
      h.upstream.route('GET', '/locate-neighbourhood', rateLimited('60'));
      const result = await settle(runToolContract(tool, { ...POINT }));
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total: 0,
        notice: expect.stringContaining('Coverage could not be checked'),
      });
      expect(text(result)).toContain('Coverage could not be checked');
      expect(result.structuredContent).not.toHaveProperty('force_published');
    },
  );

  describe.each([
    {
      name: 'crimes',
      tool: searchCrimesTool,
      path: '/crimes-street/all-crime',
      location: '/crimes-at-location',
      body: () => crimeRecord(),
      ranged: true,
    },
    {
      name: 'outcomes',
      tool: searchOutcomesTool,
      path: '/outcomes-at-location',
      location: '/outcomes-at-location',
      body: () => areaOutcomeRecord(),
      ranged: false,
    },
    {
      name: 'stops',
      tool: searchStopsTool,
      path: '/stops-street',
      location: '/stops-at-location',
      body: () => stopRecord(),
      ranged: true,
    },
  ])('$name coverage and canonical neighbourhoods', (c) => {
    it.each(['point', 'polygon', 'location'] as const)(
      'retains records for failed %s coverage and both surfaces disclose it',
      async (area) => {
        h.upstream.route(
          area === 'polygon' ? 'POST' : 'GET',
          area === 'location' ? c.location : c.path,
          jsonOk([c.body()]),
        );
        h.upstream.route('GET', '/locate-neighbourhood', rateLimited('60'));
        const args =
          area === 'point'
            ? { ...POINT }
            : area === 'polygon'
              ? { area, polygon: STRADDLE_RING, month: '2026-07' }
              : { area, location_id: '1000001', month: '2026-07' };
        const result = await settle(runToolContract(c.tool, args));
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          total: 1,
          notice: expect.stringContaining('Coverage could not be checked'),
        });
        expect(text(result)).toContain('Coverage could not be checked');
        expect(result.structuredContent).not.toHaveProperty('force_published');
      },
    );

    it.each(['point', 'polygon', 'location'] as const)(
      'bounds a hanging %s lookup beside fast records',
      async (area) => {
        h.upstream.route(
          area === 'polygon' ? 'POST' : 'GET',
          area === 'location' ? c.location : c.path,
          jsonOk([c.body()]),
        );
        h.upstream.route('GET', '/locate-neighbourhood', hang);
        const start = Date.now();
        const args =
          area === 'point'
            ? { ...POINT }
            : area === 'polygon'
              ? { area, polygon: STRADDLE_RING, month: '2026-07' }
              : { area, location_id: '1000001', month: '2026-07' };
        const result = await settle(runToolContract(c.tool, args));
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          total: 1,
          notice: expect.stringContaining('Coverage could not be checked'),
        });
        expect(text(result)).toContain('Coverage could not be checked');
        expect(Date.now() - start).toBeLessThan(11_000);
        expect(h.upstream.count(area === 'location' ? c.location : c.path)).toBe(1);
      },
    );

    if (c.ranged)
      it.each(['point', 'polygon', 'location'] as const)(
        'carries failed %s coverage through a two-month range',
        async (area) => {
          h.upstream.route(
            area === 'polygon' ? 'POST' : 'GET',
            area === 'location' ? c.location : c.path,
            jsonOk([c.body()]),
          );
          h.upstream.route('GET', '/locate-neighbourhood', hang);
          const args =
            area === 'point'
              ? { ...POINT }
              : area === 'polygon'
                ? { area, polygon: STRADDLE_RING, month: '2026-07' }
                : { area, location_id: '1000001', month: '2026-07' };
          const result = await settle(runToolContract(c.tool, { ...args, month_from: '2026-06' }));
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({
            total: 2,
            by_month: [{ total: 1 }, { total: 1 }],
            notice: expect.stringContaining('Coverage could not be checked'),
          });
          expect(text(result)).toContain('Coverage could not be checked');
          expect(JSON.stringify(result.structuredContent)).not.toContain('"force_published":true');
          expect(h.upstream.count(area === 'location' ? c.location : c.path)).toBe(2);
        },
      );

    it('retries only a uniquely matched canonical boundary and echoes it through paging and ranges', async () => {
      h.upstream.route('GET', '/leicestershire/nx01/boundary', plainNotFound);
      h.upstream.route(
        'GET',
        '/leicestershire/neighbourhoods',
        jsonOk([{ id: 'NX01', name: 'Example Central' }]),
      );
      h.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', c.path, jsonOk([c.body()]));
      const args = {
        area: 'neighbourhood' as const,
        force: 'leicestershire',
        neighbourhood_id: 'nx01',
        month: '2026-07',
        ...(c.ranged ? { month_from: '2026-06' } : {}),
      };
      for (const offset of [0, 100]) {
        const result = await settle(runToolContract(c.tool, { ...args, offset }));
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ area: { neighbourhood_id: 'NX01' } });
        expect(text(result)).toContain('neighbourhood_id NX01');
      }
      expect(h.upstream.count('/leicestershire/nx01/boundary')).toBe(1);
      expect(h.upstream.count('/leicestershire/NX01/boundary')).toBe(1);
      expect(h.upstream.count('/leicestershire/neighbourhoods')).toBe(1);
      expect(h.upstream.count(c.path)).toBe(c.ranged ? 2 : 1);
    });

    it('rejects a folded collision without retrying a boundary or sending an area query', async () => {
      h.upstream.route('GET', '/leicestershire/Nx01/boundary', plainNotFound);
      h.upstream.route(
        'GET',
        '/leicestershire/neighbourhoods',
        jsonOk([
          { id: 'NX01', name: 'A' },
          { id: 'nx01', name: 'B' },
        ]),
      );
      const result = await settle(
        runToolContract(c.tool, {
          area: 'neighbourhood',
          force: 'leicestershire',
          neighbourhood_id: 'Nx01',
          month: '2026-07',
        }),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'ambiguous_neighbourhood',
          recovery: { hint: expect.stringContaining("'NX01', 'nx01'") },
        },
      });
      expect(text(result)).toContain('ambiguous_neighbourhood');
      expect(text(result)).toContain("'`NX01`', '`nx01`'");
      expect(h.upstream.count(c.path)).toBe(0);
      expect(h.upstream.calls.filter((call) => call.path.endsWith('/boundary'))).toHaveLength(1);
    });

    it.each([
      'no match',
      'list miss',
      'retry miss',
      'initial failure',
      'list failure',
      'retry failure',
    ] as const)('keeps boundary %s semantics', async (scenario) => {
      h.upstream.route(
        'GET',
        '/leicestershire/nx01/boundary',
        scenario === 'initial failure' ? status(500) : plainNotFound,
      );
      h.upstream.route(
        'GET',
        '/leicestershire/neighbourhoods',
        scenario === 'list miss'
          ? plainNotFound
          : scenario === 'list failure'
            ? status(500)
            : jsonOk(scenario === 'no match' ? [] : [{ id: 'NX01', name: 'Example' }]),
      );
      h.upstream.route(
        'GET',
        '/leicestershire/NX01/boundary',
        scenario === 'retry failure' ? status(500) : plainNotFound,
      );
      const result = await settle(
        runToolContract(c.tool, {
          area: 'neighbourhood',
          force: 'leicestershire',
          neighbourhood_id: 'nx01',
          month: '2026-07',
        }),
      );
      const isFailure = scenario.endsWith('failure');
      expect(errorOf(result)).toMatchObject({
        code: isFailure ? JsonRpcErrorCode.ServiceUnavailable : JsonRpcErrorCode.NotFound,
        data: { reason: isFailure ? 'upstream_unavailable' : 'unknown_neighbourhood' },
      });
      expect(text(result)).toContain(isFailure ? 'upstream_unavailable' : 'unknown_neighbourhood');
      expect(text(result)).toContain('Recovery:');
      expect(h.upstream.count(c.path)).toBe(0);
      expect(h.upstream.count('/leicestershire/neighbourhoods')).toBe(
        scenario === 'initial failure' ? 0 : scenario === 'list failure' ? 3 : 1,
      );
    });
  });

  describe.each(CASES)('$name', (c) => {
    /** Routes what the call needs, with `respond` on the route it cannot get past. */
    const failWith = (respond: Responder) => {
      c.arrange?.(h.upstream);
      h.upstream.route('GET', c.path, respond);
    };
    const call = (signal?: AbortSignal) => settle(c.run(signal), STEP_MS);

    it('fails rate_limited, retryable, naming a 30 s Retry-After on both surfaces, after waiting it once', async () => {
      failWith(rateLimited('30'));
      const result = await call();
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        retryAfter: 30,
        recovery: { hint: RATE_LIMITED_HINT(30) },
      });
      expect(text(result)).toContain(`Recovery: ${RATE_LIMITED_HINT(30)}`);
      expect(text(result)).toContain('(reason rate_limited · retryable · retry after 30 s)');
      const [first, second] = h.upstream.callsTo(c.path);
      expect(h.upstream.count(c.path)).toBe(2);
      expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(30_000);
    });

    it('names an HTTP-date Retry-After in seconds, like delta-seconds', async () => {
      failWith(rateLimitedUntil(30_000));
      const result = await call();
      expect(errorOf(result).data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: RATE_LIMITED_HINT(30) },
      });
      expect(text(result)).toContain(`Recovery: ${RATE_LIMITED_HINT(30)}`);
    });

    it('fails at once, after one request, naming a Retry-After that outlasts the call', async () => {
      failWith(rateLimited('60'));
      const result = await call();
      expect(errorOf(result).data).toMatchObject({
        reason: 'rate_limited',
        recovery: { hint: RATE_LIMITED_HINT(60) },
      });
      expect(h.upstream.count(c.path)).toBe(1);
    });

    it('fails at once, after one request, naming a 44 s Retry-After that would leave the next attempt under 10 s', async () => {
      failWith(sequence(rateLimited('44'), delayed(5_000, c.ok)));
      const start = Date.now();
      const result = await call();
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: RATE_LIMITED_HINT(44) },
      });
      expect(text(result)).toContain(`Recovery: ${RATE_LIMITED_HINT(44)}`);
      expect(h.upstream.count(c.path)).toBe(1);
      // At three starts a second, a call's fourth request (a crime search's area query) goes out a second in.
      expect(Date.now() - start).toBeLessThan(2000);
    });

    it('carries the declared rate_limited hint, naming no figure, for a 429 with no Retry-After', async () => {
      failWith(rateLimited());
      const result = await call();
      const error = errorOf(result);
      expect(error.data).toMatchObject({
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: RATE_LIMITED_DECLARED },
      });
      expect(text(result)).toContain(`Recovery: ${RATE_LIMITED_DECLARED}`);
      expect(h.upstream.count(c.path)).toBe(3);
    });

    it.each<[string, Responder]>([
      ['a 502 on every attempt', status(502)],
      ['a network failure on every attempt', networkError],
    ])(
      'fails %s as upstream_unavailable, retryable, with the declared hint',
      async (_n, respond) => {
        failWith(respond);
        const result = await call();
        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({
          reason: 'upstream_unavailable',
          retryable: true,
          recovery: { hint: UNAVAILABLE_DECLARED },
        });
        expect(text(result)).toContain(`Recovery: ${UNAVAILABLE_DECLARED}`);
        expect(text(result)).toContain('(reason upstream_unavailable · retryable)');
        expect(h.upstream.count(c.path)).toBe(3);
      },
    );

    if (!c.areaRoute) {
      it('names the Retry-After of a 503 it waited out once and could not again, on both surfaces', async () => {
        failWith(status(503, '30'));
        const result = await call();
        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({
          reason: 'upstream_unavailable',
          retryable: true,
          recovery: { hint: UNAVAILABLE_HINT(30) },
        });
        expect(text(result)).toContain(`Recovery: ${UNAVAILABLE_HINT(30)}`);
        expect(h.upstream.count(c.path)).toBe(2);
      });
    }

    it('fails an upstream that never answers at the deadline as retry_deadline_exceeded, retryable, with a hint', async () => {
      failWith(hang);
      const start = Date.now();
      const result = await call();
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        retryable: true,
        recovery: { hint: c.deadlineHint },
      });
      expect(text(result)).toContain(`Recovery: ${c.deadlineHint}`);
      expect(text(result)).toContain('(reason retry_deadline_exceeded · retryable)');
      expect(h.upstream.count(c.path)).toBe(c.hangRequests);
      expect(Date.now() - start).toBeLessThanOrEqual(45_500);
    });

    it('fails two fast 502s and then a hang as retry_deadline_exceeded, retryable, with a hint', async () => {
      failWith(sequence(status(502), status(502), hang));
      const start = Date.now();
      const result = await call();
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({
        reason: 'retry_deadline_exceeded',
        retryable: true,
        recovery: { hint: c.deadlineHint },
      });
      expect(text(result)).toContain(`Recovery: ${c.deadlineHint}`);
      expect(text(result)).toContain('(reason retry_deadline_exceeded · retryable)');
      expect(h.upstream.count(c.path)).toBe(3);
      expect(Date.now() - start).toBeLessThanOrEqual(45_500);
    });

    it('ends as RequestCancelled, never retryable, when the caller cancels during a Retry-After wait', async () => {
      failWith(rateLimited('30'));
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('client went away')), 10_000);
      const start = Date.now();
      const result = await call(controller.signal);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(error.data?.retryable).not.toBe(true);
      expect(Date.now() - start).toBeLessThan(10_500);
      expect(h.upstream.count(c.path)).toBe(1);
    });
  });

  it('declares the four request-boundary reasons identically on every tool', () => {
    const boundary = new Set([
      'rate_limited',
      'pacer_shed',
      'upstream_unavailable',
      'retry_deadline_exceeded',
    ]);
    for (const definition of [
      listReferenceTool,
      searchCrimesTool,
      searchOutcomesTool,
      searchStopsTool,
      getCrimeOutcomesTool,
      findNeighbourhoodTool,
    ]) {
      const entries: readonly {
        readonly code: number;
        readonly reason: string;
        readonly recovery: string;
        readonly retryable?: boolean;
      }[] = definition.errors ?? [];
      const declared = Object.fromEntries(
        entries
          .filter((entry) => boundary.has(entry.reason))
          .map(({ code, reason, recovery, retryable }) => [reason, { code, recovery, retryable }]),
      );
      expect(declared, definition.name).toEqual({
        rate_limited: {
          code: JsonRpcErrorCode.RateLimited,
          recovery: RATE_LIMITED_DECLARED,
          retryable: true,
        },
        pacer_shed: {
          code: JsonRpcErrorCode.RateLimited,
          recovery: SHED_DECLARED,
          retryable: true,
        },
        upstream_unavailable: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          recovery: UNAVAILABLE_DECLARED,
          retryable: true,
        },
        retry_deadline_exceeded: {
          code: JsonRpcErrorCode.Timeout,
          recovery: DEADLINE_DECLARED,
          retryable: true,
        },
      });
    }
  });

  describe("a 429 this server's pacer did not cause (Retry-After: 30)", () => {
    it('skips the sample lookup it refuses and says so on both surfaces, without waiting it out', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([crimeRecord()]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({
          [STRADDLE_SAMPLES.centre]: 'greater-manchester',
          [STRADDLE_SAMPLES.north]: 'greater-manchester',
          [STRADDLE_SAMPLES.south]: 'cheshire',
          // The last sample sent, so no other lookup waits behind the cooldown gate it closes.
          [STRADDLE_SAMPLES.east]: rateLimited('30'),
        }),
      );
      const start = Date.now();
      const result = await settle(
        runToolContract(searchCrimesTool, {
          area: 'polygon',
          polygon: STRADDLE_RING,
          month: '2026-07',
        }),
      );
      const note =
        "The force at 1 of this polygon's 4 sample points could not be looked up, so the forces named here may not be all it falls in; search again to retry the lookup.";
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total: 1,
        notice: expect.stringContaining(note),
      });
      expect(text(result)).toContain(note);
      const east = h.upstream
        .callsTo('/locate-neighbourhood')
        .filter((sent) => sent.query.get('q') === STRADDLE_SAMPLES.east);
      expect(east).toHaveLength(1);
      // The 429 closes the shared cooldown gate (15 s at most), which holds the area query; the lookup's 30 s is never waited.
      expect(Date.now() - start).toBeLessThan(30_000);
    });

    it('waits out a range month refused with it, then fails range_incomplete; the months fetched stay cached and a repeat fetches only the rest', async () => {
      // The first month is refused half a second in, after the second has gone out; every other month takes 2 s.
      let requests = 0;
      h.upstream.route('GET', '/crimes-no-location', (request) =>
        ++requests === 1
          ? delayed(500, rateLimited('30'))(request)
          : delayed(2000, emptyArrayOk)(request),
      );
      const range = {
        area: 'force_unplaced',
        force: 'btp',
        month_from: '2025-09',
        month: '2026-08',
      } as const;
      const monthOf = (call: { query: URLSearchParams }) => call.query.get('date') ?? '';
      const result = await settle(runToolContract(searchCrimesTool, range), STEP_MS);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({ reason: 'range_incomplete', retryable: true });
      expect(error.message).toContain('of the 12 months of 2025-09–2026-08');
      expect(text(result)).toContain('(reason range_incomplete · retryable');
      const firstCall = h.upstream.callsTo('/crimes-no-location');
      const refusedMonth = firstCall[0] ? monthOf(firstCall[0]) : '';
      const [refused, retry, ...more] = firstCall.filter((call) => monthOf(call) === refusedMonth);
      expect(more).toEqual([]);
      expect((retry?.at ?? 0) - (refused?.at ?? 0)).toBeGreaterThanOrEqual(30_000);
      const fetched = new Set(firstCall.map(monthOf));
      expect(fetched.size).toBeLessThan(12);

      const repeat = await settle(runToolContract(searchCrimesTool, range), STEP_MS);
      expect(repeat.isError, JSON.stringify(repeat.structuredContent)).toBeFalsy();
      expect((repeat.structuredContent as { by_month: unknown[] }).by_month).toHaveLength(12);
      const repeated = h.upstream
        .callsTo('/crimes-no-location')
        .slice(firstCall.length)
        .map(monthOf);
      expect(repeated.filter((month) => fetched.has(month))).toEqual([]);
      expect(new Set([...fetched, ...repeated]).size).toBe(12);
    });
  });

  describe('candidate ids a caller sends back verbatim', () => {
    // A leading underscore is one the markdown escaper backslashes; a copied `\_NX01` would miss.
    it('ambiguous_neighbourhood: raw ids in structuredContent, each candidate a code span in content[]', async () => {
      h.upstream.route('GET', '/leicestershire/_Nx01/boundary', plainNotFound);
      h.upstream.route(
        'GET',
        '/leicestershire/neighbourhoods',
        jsonOk([
          { id: '_NX01', name: 'A' },
          { id: '_nx01', name: 'B' },
        ]),
      );
      const result = await settle(
        runToolContract(searchCrimesTool, {
          area: 'neighbourhood',
          force: 'leicestershire',
          neighbourhood_id: '_Nx01',
          month: '2026-07',
        }),
      );
      const hint = "Send one of these exact neighbourhood ids: '_NX01', '_nx01'.";
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `Neighbourhood '_Nx01' matches more than one id in force 'leicestershire'. ${hint}`,
        data: { reason: 'ambiguous_neighbourhood', recovery: { hint } },
      });
      expect(text(result)).toContain(
        "Send one of these exact neighbourhood ids: '`_NX01`', '`_nx01`'.",
      );
      // The id the caller sent is not one to send back; it stays escaped text.
      expect(text(result)).toContain("Neighbourhood '\\_Nx01'");
      expect(text(result)).not.toContain('\\_NX01');
    });

    it('unknown_force naming several forces: raw ids in structuredContent, each a code span in content[]', async () => {
      h.upstream.route(
        'GET',
        '/forces',
        jsonOk([
          { id: '_northshire', name: 'Southshire Police' },
          { id: '_southshire', name: 'Southshire Constabulary' },
        ]),
      );
      const result = await settle(
        runToolContract(searchCrimesTool, {
          area: 'force_unplaced',
          force: 'Southshire Police',
          month: '2026-07',
        }),
      );
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message:
          "'southshire-police' matches more than one police force: '_northshire', '_southshire'; send one of their ids.",
        data: {
          reason: 'unknown_force',
          recovery: {
            hint: "Call ukcrime_list_reference with topic 'forces' for valid force ids such as 'leicestershire'.",
          },
        },
      });
      expect(text(result)).toContain(
        "matches more than one police force: '`_northshire`', '`_southshire`'; send one of their ids.",
      );
      expect(text(result)).not.toContain('\\_northshire');
      expect(h.upstream.count('/crimes-no-location')).toBe(0);
    });
  });

  it('ukcrime_list_reference: waits out a Retry-After that fits and answers', async () => {
    h.upstream.route('GET', '/forces', sequence(rateLimited('30'), jsonOk(forcesBody())));
    const result = await settle(runToolContract(listReferenceTool, { topic: 'forces' }), STEP_MS);
    expect(result.isError).toBeFalsy();
    const [first, second] = h.upstream.callsTo('/forces');
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(30_000);
  });

  it('ukcrime_search_crimes: a search shed by the queue fails pacer_shed, retryable, naming its wait and no internal pacer', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
    h.upstream.route('GET', '/crimes-street/all-crime', delayed(25_000, emptyArrayOk));
    const results = await settle(
      Promise.all(
        [0, 1, 2, 3].map((i) =>
          runToolContract(searchCrimesTool, { ...POINT, lat: 52.6 + i / 100 }),
        ),
      ),
      STEP_MS,
    );
    const shed = results.filter((result) => result.isError);
    expect(shed).toHaveLength(1);
    const [result] = shed as [Result];
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.message).toBe(SHED_MESSAGE);
    const retryAfter = error.data.retryAfter as number;
    expect(retryAfter).toBeGreaterThan(0);
    expect(error.data).toMatchObject({
      reason: 'pacer_shed',
      retryable: true,
      recovery: { hint: SHED_HINT(retryAfter) },
    });
    expect(text(result)).toContain(`Recovery: ${SHED_HINT(retryAfter)}`);
    expect(text(result)).toContain(`(reason pacer_shed · retryable · retry after ${retryAfter} s)`);
    expect(JSON.stringify(result)).not.toContain('data-police-uk');
  });

  it('ukcrime_search_crimes: the shed search, called again with the same input once its retryAfter has passed, retries one area request and only the edges skipped in the burst', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
    h.upstream.route('GET', '/crimes-street/all-crime', delayed(25_000, emptyArrayOk));
    const inputs = [0, 1, 2, 3].map((i) => ({ ...POINT, lat: 52.6 + i / 100 }));
    const results = await settle(
      Promise.all(inputs.map((input) => runToolContract(searchCrimesTool, input))),
      STEP_MS,
    );
    expect(results.filter((result) => result.isError)).toHaveLength(1);
    const shedAt = results.findIndex((result) => result.isError);
    const error = errorOf(results[shedAt] as Result);
    expect(error.data.reason).toBe('pacer_shed');
    const shedInput = inputs[shedAt] as (typeof inputs)[number];
    const lat = shedInput.lat.toFixed(6);
    const areaRequestsAtLat = () =>
      h.upstream
        .callsTo('/crimes-street/all-crime')
        .filter((sent) => sent.query.get('lat') === lat);
    expect(areaRequestsAtLat()).toEqual([]);

    await vi.advanceTimersByTimeAsync((error.data.retryAfter as number) * 1000);
    h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([crimeRecord()]));
    const sentBefore = h.upstream.calls.length;
    const again = await settle(runToolContract(searchCrimesTool, shedInput), STEP_MS);
    expect(again.isError, JSON.stringify(again.structuredContent)).toBeFalsy();
    expect(again.structuredContent).toMatchObject({ total: 1, crimes: [{ id: '100000001' }] });
    const retried = h.upstream.calls.slice(sentBefore);
    expect(
      retried
        .filter((sent) => sent.path !== '/locate-neighbourhood')
        .map((sent) => `${sent.path} lat=${sent.query.get('lat')}`),
    ).toEqual([`/crimes-street/all-crime lat=${lat}`]);
    // One original sweep plus four centres. A shed call that owned the sweep already has all five answers.
    const initial = h.upstream.calls
      .slice(0, sentBefore)
      .filter((sent) => sent.path === '/locate-neighbourhood');
    expect(initial).toHaveLength(8);
    const retrySamples = retried.filter((sent) => sent.path === '/locate-neighbourhood');
    const hadEdges = initial.some(
      (sent) =>
        Math.abs(Number(sent.query.get('q')?.split(',')[0]) - shedInput.lat - 0.014473) < 0.000001,
    );
    expect(retrySamples).toHaveLength(hadEdges ? 0 : 4);
    const samples = [...initial, ...retrySamples].map((sent) => sent.query.get('q'));
    expect(new Set(samples).size).toBe(samples.length);
    expect(again.structuredContent).toMatchObject({ force_published: true });
    expect(areaRequestsAtLat()).toHaveLength(1);
  });
});
