/**
 * @fileoverview PoliceApiService — the only path to data.police.uk. Owns the
 * request boundary (per-call status accept-lists, a decoded-byte ceiling, tag
 * characters dropped at the parse, the 503 overload value and its separately
 * paced health probe), the process-wide pacer, retry and per-call budget,
 * single-flight coalescing, and every in-process cache. Reference methods (availability, forces, categories,
 * force detail, neighbourhood lists), the locate and boundary lookups, and the
 * generic area query live here; tools add nothing between themselves and the
 * upstream.
 * @module services/police-api/police-api-service
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  defaultIsTransient,
  httpErrorFromResponse,
  type Pacer,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { RANGE_MAX_WEIGHT } from './area-limits.js';
import { LruCache } from './lru-cache.js';
import { PoliceArchive } from './police-archive.js';
import {
  RawBoundary,
  RawCategories,
  RawCrimeHistory,
  RawEvents,
  RawForceDetail,
  RawForces,
  RawLastUpdated,
  RawLocate,
  RawNeighbourhoodDetail,
  RawNeighbourhoods,
  RawPeople,
  RawPriorities,
  RawStreetDates,
} from './raw-schemas.js';
import {
  compareText,
  normalizeCrimeHistory,
  normalizeEvents,
  normalizeNeighbourhood,
  normalizePriorities,
  toCoordinate,
} from './records.js';
import {
  type FlightHandle,
  type JoinOptions,
  SingleFlightGroup,
  type SingleFlightOptions,
} from './single-flight.js';
import type {
  Availability,
  CallBudget,
  Category,
  CrimeHistory,
  Force,
  ForceDetail,
  LocatedNeighbourhood,
  Lookup,
  MapPoint,
  MonthResolution,
  Neighbourhood,
  NeighbourhoodDetail,
  NeighbourhoodEvent,
  Priority,
  TeamMember,
} from './types.js';
import { webUrl } from './web-url.js';

/** The shared locate cache key is also the coordinate pair sent to the API. */
export const locateKey = (lat: number, lng: number) => `${lat.toFixed(6)},${lng.toFixed(6)}`;

const BASE_URL = 'https://data.police.uk/api';
const API_WINDOW = { requests: 3, perMs: 1000 };
/** The area, centre and four edges of a cold point consume six API starts. */
const POINT_WINDOW_MS = (6 * API_WINDOW.perMs) / API_WINDOW.requests;

/** Each tool call's total budget, inside a typical 60 s client timeout. */
const CALL_BUDGET_MS = 50_000;
/** Ceiling on any one service call's retry deadline, within the call budget; an upstream `Retry-After` is waited out when it leaves the next attempt {@link MIN_ATTEMPT_AFTER_WAIT_MS} of what remains. */
const SERVICE_CALL_DEADLINE_MS = 45_000;
/** Least time the attempt after an honoured `Retry-After` must still have; a wait leaving less fails at once, naming the wait. */
const MIN_ATTEMPT_AFTER_WAIT_MS = 10_000;
/** Most retries after attempt 1 on any upstream request (3 total attempts). */
const MAX_RETRIES = 2;
/** One attempt's ceiling on every route but `/outcomes-at-location`; the slowest successful call observed on them took 17.3 s. */
const ATTEMPT_TIMEOUT_MS = 30_000;
/** Longest a request waits in the pacer queue before it is shed; an area request's wait for an area slot counts toward it. */
const PACER_MAX_WAIT_MS = 20_000;
/** In-flight slots area requests may hold, of the pacer's four, so cheap reads always have one. */
const AREA_SLOTS = 3;
/** Decoded body ceiling; the largest body observed is 8.3 MB (a Metropolitan stop-and-search month). */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** `/crime-last-updated` is re-read at most this often when a month newer than the cache is asked for. */
const RECHECK_INTERVAL_MS = 60_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Area-response cache: weight is decoded body bytes × 1.25, a heap estimate for the parsed records. */
const AREA_CACHE_CAPACITY = 128 * 1024 * 1024;
const AREA_WEIGHT_PER_BYTE = 1.25;

const SINGLETON_KEY = 'all';

/** The British Transport Police entry, absent from `/forces` but answered by the stop-and-search and unplaced-crime routes. */
export const BTP_FORCE: Force = { id: 'btp', name: 'British Transport Police' };

/** Injectable seams. Production passes `globalThis.fetch` and `Date.now`. */
export interface PoliceApiServiceOptions {
  /** Fetch implementation; tests pass a `createFetchMock` route table. */
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Clock in epoch milliseconds; drives every cache TTL, the re-check throttle, and call budgets. */
  readonly now: () => number;
}

/** An area route request for {@link PoliceApiService.queryArea}. */
export interface AreaQuery<T> {
  /** Lets each attempt run to the retry deadline instead of 30 s, for a route that can take longer to answer a month it has not served recently. */
  readonly attemptToDeadline?: boolean;
  /** The recovery hint a failure at the retry deadline carries for this request. */
  readonly deadlineHint?: string;
  /** `POST` sends `params` as a form body — polygons always go this way. Default `GET`. */
  readonly method?: 'GET' | 'POST';
  /**
   * Parses the response body into records already in the calling tool's sort
   * order. Its result is what the area cache stores and shares, read-only, with
   * every caller — so each route has exactly one normalizer.
   */
  readonly normalize: (json: unknown) => readonly T[];
  /** True where a 404 is an answer: `/crimes-at-location` and `/outcomes-at-location` by `location_id`. */
  readonly notFoundIsMiss?: boolean;
  /** Query or form parameters, `date` included (always sent explicitly). */
  readonly params: Readonly<Record<string, string>>;
  /** Route under the API base with path segments already encoded, e.g. `/crimes-street/burglary`. */
  readonly path: string;
  /** A broader route with the same record shape, usable only on a cache hit. */
  readonly subsetOf?: {
    readonly path: string;
    readonly params: Readonly<Record<string, string>>;
    readonly matches: (record: T) => boolean;
  };
  /** Replaces the calling tool's declared `area_too_large` recovery hint for this request (the point arm's wording). */
  readonly tooLargeHint?: string;
}

/** Records an area query answered, and the weight they carry in the area cache, the same whether fetched or cached. */
interface AreaRecords<T> {
  readonly records: readonly T[];
  /** Decoded body bytes × 1.25, a heap estimate for the records; reported even when they were too heavy to cache. */
  readonly weight: number;
}

/** {@link PoliceApiService.queryArea}'s answer: the records and their weight, or a 404 the route answers as a miss. */
export type AreaAnswer<T> =
  | { readonly kind: 'found'; readonly value: readonly T[]; readonly weight: number }
  | { readonly kind: 'miss' };

/** A range month that reached the front of the queues too late for one full attempt, so it was never sent. */
export type Late = { readonly kind: 'late' };

interface UpstreamRequest {
  /** An area route: a 503 leaves the attempt as `overloaded`, and a body over the ceiling as `too_large`, instead of failing it. */
  readonly area?: boolean;
  /** Each attempt runs to the retry deadline instead of {@link ATTEMPT_TIMEOUT_MS}, so a slow answer is never aborted and resent. */
  readonly attemptToDeadline?: boolean;
  readonly method?: 'GET' | 'POST';
  /** A 404 is an answer: returned as `miss`, body unread. */
  readonly notFoundIsMiss?: boolean;
  readonly params?: Readonly<Record<string, string>>;
  readonly path: string;
}

interface Body {
  /** Decoded body size. */
  readonly bytes: number;
  readonly json: unknown;
  readonly kind: 'ok';
}
type Miss = { readonly kind: 'miss' };
type Overloaded = { readonly kind: 'overloaded' };
type TooLarge = { readonly kind: 'too_large' };
type Answer = Body | Late | Miss | Overloaded | TooLarge;

type AreaFlightResult =
  | {
      readonly kind: 'found';
      readonly uncachedBytes: number | undefined;
      readonly value: readonly unknown[];
      readonly weight: number;
    }
  | Late
  | Miss
  | Overloaded
  | TooLarge;

interface RecheckFlightResult {
  readonly availability: Availability;
  readonly refreshedLatest: string | undefined;
}

const LATE: Late = { kind: 'late' };
const MISS: Miss = { kind: 'miss' };
const TOO_LARGE: TooLarge = { kind: 'too_large' };

/** Carries HTTP 400 request metadata from a shared flight to each active waiter's `ctx.log`. */
const badRequestMeta = new WeakMap<McpError, { readonly method: string; readonly path: string }>();

/**
 * Validates an upstream body against its raw schema. A mismatch means the
 * upstream changed shape; repeating the request would not help, so it fails as
 * a non-retryable `ServiceUnavailable`.
 */
export function parseUpstream<S extends z.ZodType>(
  schema: S,
  json: unknown,
  path: string,
): z.output<S> {
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw serviceUnavailable(`data.police.uk returned an unexpected response shape for ${path}.`, {
    reason: 'unexpected_response',
    retryable: false,
    issues: parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`),
  });
}

/** The `area_too_large` refusal, carrying the query's own recovery hint when it has one. */
const areaTooLarge = (query: Pick<AreaQuery<unknown>, 'tooLargeHint'>, message: string): McpError =>
  validationError(message, {
    reason: 'area_too_large',
    ...(query.tooLargeHint ? { recovery: { hint: query.tooLargeHint } } : {}),
  });

/** The framework reports both Retry-After header forms and pacer waits in whole seconds. */
export function callAgainAfter(seconds: unknown): string | undefined {
  return typeof seconds === 'number' && seconds > 0 ? `call again in ${seconds} s` : undefined;
}

const SHED_MESSAGE =
  'Too many requests to data.police.uk are queued in this server, so this one was not sent.';

/**
 * Gives a failure that left the retry loop what a caller acts on: a reason,
 * `retryable: true`, and a recovery hint where the wait or the route is known.
 * It runs after every retry, cooldown and shed decision was made on the raw
 * error. An upstream 429 becomes `rate_limited` and a pacer shed keeps
 * `pacer_shed` under server-written text, each naming its wait; a 5xx or network
 * failure that outlasted the retries becomes `upstream_unavailable`, naming the
 * wait when its last answer carried a `Retry-After`; the retry
 * deadline keeps `retry_deadline_exceeded`, with the request's own hint when it
 * has one, and so does a last attempt that timed out before the deadline (a
 * `Timeout` with no reason and no status). A deadline that ends before any
 * attempt was `sent` — the request never left this server's queues — is a
 * `pacer_shed` instead, with no wait named, since no queue position is known
 * from here. Any other failure, one that already names a reason, and one marked
 * `retryable: false` (a 501) pass through. A hint left unset is the calling
 * tool's declared recovery.
 */
function typedFailure(error: unknown, deadlineHint: string | undefined, sent: boolean): unknown {
  if (!(error instanceof McpError)) return error;
  const data = error.data ?? {};
  if (
    !sent &&
    error.code === JsonRpcErrorCode.Timeout &&
    data.reason === 'retry_deadline_exceeded'
  ) {
    return new McpError(
      JsonRpcErrorCode.RateLimited,
      SHED_MESSAGE,
      { reason: 'pacer_shed', retryable: true },
      { cause: error },
    );
  }
  const typed = (
    code: JsonRpcErrorCode,
    message: string,
    reason: string,
    hint: string | undefined,
  ): McpError =>
    new McpError(
      code,
      message,
      { ...data, reason, retryable: true, ...(hint ? { recovery: { hint } } : {}) },
      error.cause === undefined ? undefined : { cause: error.cause },
    );
  const wait = callAgainAfter(data.retryAfter);
  if (error.code === JsonRpcErrorCode.RateLimited && data.reason === 'pacer_shed') {
    const hint = wait && `This server's queue for data.police.uk is busy; ${wait}.`;
    return typed(error.code, SHED_MESSAGE, 'pacer_shed', hint);
  }
  if (error.code === JsonRpcErrorCode.RateLimited && data.reason === undefined) {
    const hint = wait && `data.police.uk is rate-limiting this server; ${wait}.`;
    return typed(error.code, error.message, 'rate_limited', hint);
  }
  const attemptTimedOut = data.reason === undefined && data.status === undefined;
  if (
    error.code === JsonRpcErrorCode.Timeout &&
    (data.reason === 'retry_deadline_exceeded' || attemptTimedOut)
  ) {
    return typed(error.code, error.message, 'retry_deadline_exceeded', deadlineHint);
  }
  const upstreamDown =
    data.reason === undefined &&
    data.retryable !== false &&
    (error.code === JsonRpcErrorCode.ServiceUnavailable ||
      (typeof data.status === 'number' && data.status >= 500));
  if (upstreamDown) {
    const hint = wait && `data.police.uk is not answering right now; ${wait}.`;
    return typed(JsonRpcErrorCode.ServiceUnavailable, error.message, 'upstream_unavailable', hint);
  }
  return error;
}

/**
 * Whole-value key for crime categories, police outcomes and stop filters.
 * Spaces around a slash belong to the same separator as the slash.
 */
export const categoryKey = (value: string): string =>
  value.toLowerCase().replace(/[\s_/\p{Pd}\u2212]+/gu, '-');

/**
 * A force id or display name folded the way the `force` inputs read it:
 * lower-cased, `&` read as `and`, each run of whitespace, underscores and dashes folded to
 * one `-`. `Devon & Cornwall Police` becomes `devon-and-cornwall-police`.
 */
export const foldForce = (value: string): string =>
  value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[\s_\u2010-\u2015\u2212-]+/g, '-');

/** The suffix a force's display name may carry and its id does not. */
const FORCE_SUFFIX = /-(police-service|police|constabulary)$/;

/**
 * A force's match key: {@link foldForce}, then one trailing `-police-service`,
 * `-police` or `-constabulary` removed. Applied to the input, every id and every
 * display name, it gives each of the 45 forces its own keys (2026-10-01).
 */
const forceKey = (value: string): string => foldForce(value).replace(FORCE_SUFFIX, '');

/** What a `force` input matched: the one force it names, or the `unknown_force` message for a name no force has or a `btp` the route refuses. */
export type ForceMatch =
  | { readonly force: Force; readonly kind: 'found' }
  | { readonly kind: 'unknown'; readonly message: string };

/** A neighbourhood route, `/{force}/{id}` or one of its sections, with both ids path-encoded. */
const neighbourhoodPath = (force: string, neighbourhoodId: string, section?: string): string =>
  `/${encodeURIComponent(force)}/${encodeURIComponent(neighbourhoodId)}${section ? `/${section}` : ''}`;

/** Reads a response body under a decoded-byte ceiling; `undefined` (stream cancelled) when it is exceeded. */
async function readCapped(
  response: Response,
  limit: number,
): Promise<{ bytes: number; text: string } | undefined> {
  if (!response.body) return { bytes: 0, text: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  let chunk = await reader.read();
  while (!chunk.done) {
    bytes += chunk.value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(chunk.value, { stream: true });
    chunk = await reader.read();
  }
  return { bytes, text: text + decoder.decode() };
}

/** Tag characters (U+E0000–U+E007F): invisible, and able to spell out text no reader sees. */
const TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]/gu;

/** A literal tag character, or the `\uDB40` escape that opens every escaped one. */
const MAY_CARRY_TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]|\\u[dD][bB]40/u;

/**
 * `JSON.parse` with tag characters dropped from every string, keys included,
 * whether the body writes them literally or as escaped surrogate pairs; every
 * other character stays as received. A body with neither form skips the
 * reviver, which costs several times the parse itself on a large area answer.
 */
function parseBody(text: string): unknown {
  if (!MAY_CARRY_TAG_CHARACTERS.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === 'string') return value.replace(TAG_CHARACTERS, '');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key.replace(TAG_CHARACTERS, ''), field]),
    );
  });
}

/** Cache key for an area request: SHA-256 of method, route and the sorted, encoded params. */
async function areaCacheKey(
  method: string,
  path: string,
  params: Readonly<Record<string, string>>,
): Promise<string> {
  const canonical = Object.entries(params)
    .sort(([a], [b]) => compareText(a, b))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${method} ${path}?${canonical}`),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * data.police.uk client. One instance per process: the pacer starts at most 3
 * requests in any 1000 ms across every caller and keeps 4 in flight, area
 * requests holding at most three of those slots, and the caches hold public data
 * shared by every caller and tenant. The upstream's per-IP limit is undocumented;
 * measured, it answers sustained bursts above about 3 requests a second with 429
 * and `Retry-After: 30`, while 5 requests in flight together, started 400 ms
 * apart, all answer, so the window binds starts and not concurrency.
 */
export class PoliceApiService {
  /** The police bulk archive has a separate host and cache, sharing each call’s deadline. */
  readonly archive: PoliceArchive;
  private readonly fetchFn: PoliceApiServiceOptions['fetch'];
  private readonly now: () => number;
  private readonly pacer: Pacer;
  /** Admits area requests to {@link pacer} at most {@link AREA_SLOTS} at a time. */
  private readonly areaGate: Pacer;
  private lastRecheckAt = Number.NEGATIVE_INFINITY;
  private activeCircle: string | undefined;
  private lastOverlapAt = Number.NEGATIVE_INFINITY;
  /** The latest month of the last availability read; when it moves, the area cache is cleared. */
  private releaseSeen: string | undefined;
  /** Bumped whenever a release change clears `areaCache` so pre-generation flights never write stale entries. */
  private areaGeneration = 0;
  /** Bumped whenever `recheckLatest` invalidates `availabilityCache` so pre-generation flights never overwrite newer availability or `releaseSeen`. */
  private availabilityGeneration = 0;

  private readonly availabilityCache: LruCache<Availability>;
  private readonly forcesCache: LruCache<readonly Force[]>;
  private readonly categoriesCache: LruCache<readonly Category[]>;
  private readonly forceDetailCache: LruCache<Lookup<ForceDetail>>;
  private readonly neighbourhoodsCache: LruCache<Lookup<readonly Neighbourhood[]>>;
  private readonly boundaryCache: LruCache<Lookup<readonly MapPoint[]>>;
  private readonly locateCache: LruCache<Lookup<LocatedNeighbourhood>>;
  private readonly crimeHistoryMissCache: LruCache<Miss>;
  private readonly areaCache: LruCache<AreaRecords<unknown>>;

  private readonly availabilityFlights: SingleFlightGroup<Availability>;
  private readonly forcesFlights: SingleFlightGroup<readonly Force[]>;
  private readonly categoriesFlights: SingleFlightGroup<readonly Category[]>;
  private readonly forceDetailFlights: SingleFlightGroup<Lookup<ForceDetail>>;
  private readonly neighbourhoodsFlights: SingleFlightGroup<Lookup<readonly Neighbourhood[]>>;
  private readonly boundaryFlights: SingleFlightGroup<Lookup<readonly MapPoint[]>>;
  private readonly locateFlights: SingleFlightGroup<Lookup<LocatedNeighbourhood>>;
  private readonly crimeHistoryFlights: SingleFlightGroup<Lookup<CrimeHistory>>;
  private readonly areaFlights: SingleFlightGroup<AreaFlightResult>;
  private readonly recheckFlights: SingleFlightGroup<RecheckFlightResult>;
  private readonly flightGroups: readonly { dispose(): void }[];

  constructor(options: PoliceApiServiceOptions) {
    this.archive = new PoliceArchive(options);
    this.fetchFn = options.fetch;
    this.now = options.now;
    const now = options.now;
    this.pacer = createPacer({
      name: 'data-police-uk',
      limits: [API_WINDOW],
      maxConcurrent: 4,
      maxQueueDepth: 200,
      cooldown: { baseMs: 1000, maxMs: 15_000 },
    });
    this.areaGate = createPacer({
      name: 'data-police-uk-area',
      maxConcurrent: AREA_SLOTS,
      maxQueueDepth: 200,
    });
    this.availabilityCache = new LruCache({ capacity: 1, ttlMs: HOUR_MS, now });
    this.forcesCache = new LruCache({ capacity: 1, ttlMs: DAY_MS, now });
    this.categoriesCache = new LruCache({ capacity: 1, ttlMs: DAY_MS, now });
    this.forceDetailCache = new LruCache({ capacity: 45, ttlMs: DAY_MS, now });
    this.neighbourhoodsCache = new LruCache({ capacity: 45, ttlMs: DAY_MS, now });
    this.boundaryCache = new LruCache({ capacity: 64, ttlMs: DAY_MS, now });
    this.locateCache = new LruCache({ capacity: 10_000, ttlMs: DAY_MS, now });
    this.crimeHistoryMissCache = new LruCache({ capacity: 10_000, ttlMs: 15 * MINUTE_MS, now });
    this.areaCache = new LruCache({
      capacity: AREA_CACHE_CAPACITY,
      maxEntryWeight: RANGE_MAX_WEIGHT,
      ttlMs: 15 * MINUTE_MS,
      now,
    });

    const flightOptions: SingleFlightOptions = {
      now,
      flightDeadlineMs: SERVICE_CALL_DEADLINE_MS,
      minAttemptAfterWaitMs: MIN_ATTEMPT_AFTER_WAIT_MS,
      maxRetries: MAX_RETRIES,
      mapFailure: typedFailure,
      budgetExhaustedError: () =>
        timeout('This call used up its 50-second budget before data.police.uk answered.', {
          reason: 'call_budget_exhausted',
        }),
      shedError: () =>
        new McpError(JsonRpcErrorCode.RateLimited, SHED_MESSAGE, {
          reason: 'pacer_shed',
          retryable: true,
        }),
      deadlineExceededError: ({ deadlineHint, deadlineMs, elapsedMs, retryAttempts }) =>
        timeout(
          `data.police.uk exceeded its ${deadlineMs}ms retry deadline after ${retryAttempts} attempt${retryAttempts > 1 ? 's' : ''}.`,
          {
            reason: 'retry_deadline_exceeded',
            retryable: true,
            deadlineMs,
            elapsedMs,
            retryAttempts,
            ...(deadlineHint ? { recovery: { hint: deadlineHint } } : {}),
          },
        ),
      onWaiterError: (error, ctx) => {
        if (!(error instanceof McpError)) return;
        const meta = badRequestMeta.get(error);
        if (meta) {
          ctx.log.error(
            'data.police.uk rejected a request this server built (HTTP 400)',
            error,
            meta,
          );
        }
      },
    };

    const groups: { dispose(): void }[] = [];
    const createGroup = <V>(): SingleFlightGroup<V> => {
      const group = new SingleFlightGroup<V>(flightOptions);
      groups.push(group);
      return group;
    };
    this.availabilityFlights = createGroup();
    this.forcesFlights = createGroup();
    this.categoriesFlights = createGroup();
    this.forceDetailFlights = createGroup();
    this.neighbourhoodsFlights = createGroup();
    this.boundaryFlights = createGroup();
    this.locateFlights = createGroup();
    this.crimeHistoryFlights = createGroup();
    this.areaFlights = createGroup();
    this.recheckFlights = createGroup();
    this.flightGroups = groups;
  }

  /** Opens a tool call's 50 s budget. Call once at handler start; pass it to every service call. */
  openBudget(): CallBudget {
    return { deadlineAt: this.now() + CALL_BUDGET_MS };
  }

  /** `budget`, cut to end at most `ms` from now: for a request that only annotates a result. */
  narrowBudget(budget: CallBudget, ms: number): CallBudget {
    return { deadlineAt: Math.min(budget.deadlineAt, this.now() + ms) };
  }

  /** Whether one full attempt (30 s) still fits in what remains of the budget: the condition for starting another month of a range, and for sending it once it has its slots. */
  fitsAttempt(budget: CallBudget): boolean {
    return budget.deadlineAt - this.now() >= ATTEMPT_TIMEOUT_MS;
  }

  /** Aborts in-flight shared reads, clears waiter timers, and releases both pacers. Wired to `createApp({ teardown })`. */
  dispose(): void {
    for (const group of this.flightGroups) group.dispose();
    this.archive.dispose();
    this.areaGate.dispose();
    this.pacer.dispose();
  }

  // --- Reference methods ---------------------------------------------------

  /** The published-month window and each month's stop-and-search publishers (cached 1 h). A read whose latest month differs from the last one read clears the area cache. */
  getAvailability(ctx: Context, budget: CallBudget): Promise<Availability> {
    const cached = this.availabilityCache.get(SINGLETON_KEY);
    if (cached) return Promise.resolve(cached);
    return this.loadAvailability({ ctx, budget, signal: ctx.signal });
  }

  private loadAvailability(join: JoinOptions): Promise<Availability> {
    const generation = this.availabilityGeneration;
    return this.availabilityFlights.run(SINGLETON_KEY, join, async (flight) => {
      const path = '/crimes-street-dates';
      const [first, ...rest] = parseUpstream(
        RawStreetDates,
        (await this.sendShared({ path }, flight)).json,
        path,
      );
      let latest = first.date;
      let earliest = first.date;
      for (const { date } of rest) {
        if (date > latest) latest = date;
        if (date < earliest) earliest = date;
      }
      const months = [first, ...rest]
        .map((row) => ({ month: row.date, stopSearchForces: row['stop-and-search'] }))
        .sort((a, b) => compareText(b.month, a.month));
      const availability: Availability = { latest, earliest, months };
      if (generation === this.availabilityGeneration) {
        // A new latest month is a monthly release that can revise or backfill earlier months:
        // area answers cached before it would sit beside publication lists read after it.
        if (this.releaseSeen !== undefined && latest !== this.releaseSeen) {
          this.areaCache.clear();
          this.areaGeneration += 1;
          this.areaFlights.detachAll();
        }
        this.releaseSeen = latest;
        this.availabilityCache.set(SINGLETON_KEY, availability);
      }
      return availability;
    });
  }

  /**
   * Resolves the month a search sends as `date`. Omitted → the latest published
   * month (`defaulted: true`). Newer than the cached latest → `/crime-last-updated`
   * is re-read (at most once a minute per process) and availability refreshed if
   * it moved; still newer → `not_published`. Older than the window → `out_of_range`.
   */
  async resolveMonth(
    month: string | undefined,
    ctx: Context,
    budget: CallBudget,
  ): Promise<MonthResolution> {
    let availability = await this.getAvailability(ctx, budget);
    if (month === undefined)
      return { kind: 'ok', month: availability.latest, defaulted: true, availability };
    if (month > availability.latest) {
      availability = await this.recheckLatest(availability, ctx, budget);
      if (month > availability.latest) return { kind: 'not_published', month, availability };
    }
    if (month < availability.earliest) return { kind: 'out_of_range', month, availability };
    return { kind: 'ok', month, defaulted: false, availability };
  }

  /** The 44 forces `/forces` lists (43 England and Wales + `northern-ireland`), cached 24 h. Excludes `btp`. */
  getForces(ctx: Context, budget: CallBudget): Promise<readonly Force[]> {
    const cached = this.forcesCache.get(SINGLETON_KEY);
    if (cached) return Promise.resolve(cached);
    return this.forcesFlights.run(
      SINGLETON_KEY,
      { ctx, budget, signal: ctx.signal },
      async (flight) => {
        const path = '/forces';
        const forces = parseUpstream(
          RawForces,
          (await this.sendShared({ path }, flight)).json,
          path,
        );
        this.forcesCache.set(SINGLETON_KEY, forces);
        return forces;
      },
    );
  }

  /**
   * Matches a force by id (`leicestershire`) or display name (`Leicestershire
   * Police`, `Metropolitan Police`, `Devon & Cornwall Police`) against the cached
   * list and {@link BTP_FORCE}. An exact id wins; otherwise the input, each id
   * and each name are compared by {@link forceKey}, and a key two forces share
   * picks neither: it throws `unknown_force` naming each id, declared as
   * literals so `content[]` shows them unescaped, the way an ambiguous
   * neighbourhood throws. `btp` matches like any force but is returned only with
   * `allowBtp`, on the routes that answer for it; an exact `btp` needs no list.
   */
  async findForce(
    input: string,
    ctx: Context,
    budget: CallBudget,
    options: { readonly allowBtp: boolean },
  ): Promise<ForceMatch> {
    const folded = foldForce(input);
    const forces =
      folded === BTP_FORCE.id ? [BTP_FORCE] : [...(await this.getForces(ctx, budget)), BTP_FORCE];
    const exact = forces.find((force) => force.id === folded);
    const key = forceKey(folded);
    const matches = exact
      ? [exact]
      : forces.filter((force) => forceKey(force.id) === key || forceKey(force.name) === key);
    const [force, ...others] = matches;
    if (!force) return { kind: 'unknown', message: `No police force '${input}'.` };
    if (others.length > 0) {
      const ids = matches.map(({ id }) => id);
      throw validationError(
        `'${input}' matches more than one police force: ${ids.map((id) => `'${id}'`).join(', ')}; send one of their ids.`,
        { reason: 'unknown_force' },
        { literals: ids },
      );
    }
    if (force.id === BTP_FORCE.id && !options.allowBtp) {
      return { kind: 'unknown', message: 'British Transport Police has no neighbourhoods.' };
    }
    return { kind: 'found', force };
  }

  /** The 15 crime categories, `all-crime` included, cached 24 h (the list does not vary by month). */
  getCategories(ctx: Context, budget: CallBudget): Promise<readonly Category[]> {
    const cached = this.categoriesCache.get(SINGLETON_KEY);
    if (cached) return Promise.resolve(cached);
    return this.categoriesFlights.run(
      SINGLETON_KEY,
      { ctx, budget, signal: ctx.signal },
      async (flight) => {
        const path = '/crime-categories';
        const categories = parseUpstream(
          RawCategories,
          (await this.sendShared({ path }, flight)).json,
          path,
        ).map(({ url, name }) => ({ slug: url, name }));
        this.categoriesCache.set(SINGLETON_KEY, categories);
        return categories;
      },
    );
  }

  /**
   * Matches a category input against a slug (`burglary`) or a display name
   * (`Violence and sexual offences`), both sides folded by {@link categoryKey},
   * so `vehicle_crime`, `anti social behaviour` and `violence-and-sexual-offences`
   * each reach their one category. `undefined` when nothing matches; the
   * upstream would silently read an unknown slug as all crime.
   */
  async findCategory(
    input: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Category | undefined> {
    const wanted = categoryKey(input);
    return (await this.getCategories(ctx, budget)).find(
      (category) => categoryKey(category.slug) === wanted || categoryKey(category.name) === wanted,
    );
  }

  /**
   * `/forces/{id}` — website (only an `http:` or `https:` URL) and switchboard.
   * 404 (unknown force, or `btp`) → miss. Cached 24 h.
   */
  getForceDetail(id: string, ctx: Context, budget: CallBudget): Promise<Lookup<ForceDetail>> {
    const cached = this.forceDetailCache.get(id);
    if (cached) return Promise.resolve(cached);
    return this.forceDetailFlights.run(id, { ctx, budget, signal: ctx.signal }, async (flight) => {
      const path = `/forces/${encodeURIComponent(id)}`;
      const answer = await this.sendShared({ path, notFoundIsMiss: true }, flight);
      let result: Lookup<ForceDetail> = MISS;
      if (answer.kind === 'ok') {
        const raw = parseUpstream(RawForceDetail, answer.json, path);
        const url = webUrl(raw.url);
        result = {
          kind: 'found',
          value: {
            id: raw.id,
            name: raw.name,
            ...(url ? { url } : {}),
            ...(raw.telephone?.trim() ? { telephone: raw.telephone.trim() } : {}),
          },
        };
      }
      this.forceDetailCache.set(id, result);
      return result;
    });
  }

  /** `/{force}/neighbourhoods` — ids and names in upstream order. 404 (unknown force) → miss. Cached 24 h. */
  getNeighbourhoods(
    force: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Lookup<readonly Neighbourhood[]>> {
    const cached = this.neighbourhoodsCache.get(force);
    if (cached) return Promise.resolve(cached);
    return this.neighbourhoodsFlights.run(
      force,
      { ctx, budget, signal: ctx.signal },
      async (flight) => {
        const path = `/${encodeURIComponent(force)}/neighbourhoods`;
        const answer = await this.sendShared({ path, notFoundIsMiss: true }, flight);
        const result: Lookup<readonly Neighbourhood[]> =
          answer.kind === 'ok'
            ? { kind: 'found', value: parseUpstream(RawNeighbourhoods, answer.json, path) }
            : MISS;
        this.neighbourhoodsCache.set(force, result);
        return result;
      },
    );
  }

  // --- Area lookups ----------------------------------------------------------

  /**
   * After a genuine detail/boundary miss, find an exact or uniquely case-folded
   * catalog id. Several case-folded matches throw `ambiguous_neighbourhood`
   * naming each one, declared as literals so `content[]` shows them unescaped.
   */
  async matchNeighbourhoodAfterMiss(
    force: string,
    id: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<string | undefined> {
    const listed = await this.getNeighbourhoods(force, ctx, budget);
    ctx.signal.throwIfAborted();
    if (listed.kind === 'miss') return;
    const exact = listed.value.find((entry) => entry.id === id);
    if (exact) return exact.id;
    const folded = id.toLowerCase();
    const candidates = [
      ...new Set(
        listed.value.filter((entry) => entry.id.toLowerCase() === folded).map((entry) => entry.id),
      ),
    ];
    if (candidates.length > 1) {
      const hint = `Send one of these exact neighbourhood ids: ${candidates.map((candidate) => `'${candidate}'`).join(', ')}.`;
      throw validationError(
        `Neighbourhood '${id}' matches more than one id in force '${force}'. ${hint}`,
        {
          reason: 'ambiguous_neighbourhood',
          recovery: { hint },
        },
        { literals: candidates },
      );
    }
    return candidates[0];
  }

  /**
   * Admit the first cold circle. Once distinct circles overlap, reserve starts
   * for centres and area reads until one full circle's worth of capacity passes
   * without another cold arrival. Hits and shared flights do not extend a burst.
   */
  async sampleCircle<T>(
    centre: MapPoint,
    edges: readonly MapPoint[],
    sample: (admit: boolean) => Promise<T>,
  ): Promise<T> {
    const key = locateKey(centre.latitude, centre.longitude);
    if (this.activeCircle === key || edges.every((point) => this.canReuseLocate(point)))
      return sample(true);
    const now = this.now();
    if (this.activeCircle !== undefined || now - this.lastOverlapAt < POINT_WINDOW_MS) {
      this.lastOverlapAt = now;
      return sample(false);
    }
    this.activeCircle = key;
    try {
      return await sample(true);
    } finally {
      this.activeCircle = undefined;
    }
  }

  /** Cold edges may be skipped without giving up a cached hit or joining a shared flight. */
  canReuseLocate(point: MapPoint): boolean {
    const key = locateKey(point.latitude, point.longitude);
    return this.locateCache.get(key) !== undefined || this.locateFlights.has(key);
  }

  /**
   * `/locate-neighbourhood?q=lat,lng` — the force and neighbourhood covering a
   * point. 404 (outside coverage) → miss. Keyed and sent at 6 dp; cached 24 h in
   * an LRU capped at 10,000 points.
   */
  locate(
    lat: number,
    lng: number,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Lookup<LocatedNeighbourhood>> {
    const q = locateKey(lat, lng);
    const cached = this.locateCache.get(q);
    if (cached) return Promise.resolve(cached);
    return this.locateFlights.run(q, { ctx, budget, signal: ctx.signal }, async (flight) => {
      const path = '/locate-neighbourhood';
      const answer = await this.sendShared({ path, params: { q }, notFoundIsMiss: true }, flight);
      const result: Lookup<LocatedNeighbourhood> =
        answer.kind === 'ok'
          ? { kind: 'found', value: parseUpstream(RawLocate, answer.json, path) }
          : MISS;
      this.locateCache.set(q, result);
      return result;
    });
  }

  /**
   * `/{force}/{id}/boundary` — the neighbourhood polygon as numbers, upstream
   * order (its first vertex repeated last). 404 (unknown or wrongly cased id) →
   * miss. Cached 24 h, 64 entries LRU. Vertices that fail to parse are dropped.
   */
  getBoundary(
    force: string,
    neighbourhoodId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Lookup<readonly MapPoint[]>> {
    const path = neighbourhoodPath(force, neighbourhoodId, 'boundary');
    const cached = this.boundaryCache.get(path);
    if (cached) return Promise.resolve(cached);
    return this.boundaryFlights.run(path, { ctx, budget, signal: ctx.signal }, async (flight) => {
      const answer = await this.sendShared({ path, notFoundIsMiss: true }, flight);
      let result: Lookup<readonly MapPoint[]> = MISS;
      if (answer.kind === 'ok') {
        const vertices: MapPoint[] = [];
        for (const raw of parseUpstream(RawBoundary, answer.json, path)) {
          const latitude = toCoordinate(raw.latitude);
          const longitude = toCoordinate(raw.longitude);
          if (latitude !== undefined && longitude !== undefined)
            vertices.push({ latitude, longitude });
        }
        result = { kind: 'found', value: vertices };
      }
      this.boundaryCache.set(path, result);
      return result;
    });
  }

  // --- Neighbourhood team and crime history ---------------------------------

  /**
   * `/{force}/{id}` — the team's profile: name, force-site page, centre,
   * population, description (HTML → text), team-level contacts, links and
   * stations. 404 (unknown or wrongly cased id) → miss. Not cached.
   */
  async getNeighbourhood(
    force: string,
    neighbourhoodId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Lookup<NeighbourhoodDetail>> {
    const path = neighbourhoodPath(force, neighbourhoodId);
    const answer = await this.send({ path, notFoundIsMiss: true }, ctx, budget);
    return answer.kind === 'ok'
      ? {
          kind: 'found',
          value: normalizeNeighbourhood(parseUpstream(RawNeighbourhoodDetail, answer.json, path)),
        }
      : MISS;
  }

  /** `/{force}/{id}/priorities` — issue and action as text. Every failure throws, a 404 included. Not cached. */
  async getPriorities(
    force: string,
    neighbourhoodId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<readonly Priority[]> {
    const path = neighbourhoodPath(force, neighbourhoodId, 'priorities');
    return normalizePriorities(
      parseUpstream(RawPriorities, (await this.send({ path }, ctx, budget)).json, path),
    );
  }

  /**
   * `/{force}/{id}/people` — each member's rank and name as published, and
   * nothing else: the raw schema never reads a biography or a per-person
   * contact. Every failure throws, a 404 included. Not cached.
   */
  async getTeam(
    force: string,
    neighbourhoodId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<readonly TeamMember[]> {
    const path = neighbourhoodPath(force, neighbourhoodId, 'people');
    return parseUpstream(RawPeople, (await this.send({ path }, ctx, budget)).json, path);
  }

  /** `/{force}/{id}/events` — upcoming events, description as text, sorted by start. Every failure throws, a 404 included. Not cached. */
  async getEvents(
    force: string,
    neighbourhoodId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<readonly NeighbourhoodEvent[]> {
    const path = neighbourhoodPath(force, neighbourhoodId, 'events');
    return normalizeEvents(
      parseUpstream(RawEvents, (await this.send({ path }, ctx, budget)).json, path),
    );
  }

  /**
   * `/outcomes-for-crime/{persistent_id}` — the crime data.police.uk holds for
   * the id and its outcomes in date order (`null` when it publishes none). 404
   * (unknown or upper-cased id) → miss, cached 15 min in an LRU capped at
   * 10,000 ids; a found history is not cached.
   */
  getCrimeHistory(
    persistentId: string,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Lookup<CrimeHistory>> {
    if (this.crimeHistoryMissCache.get(persistentId)) return Promise.resolve(MISS);
    return this.crimeHistoryFlights.run(
      persistentId,
      { ctx, budget, signal: ctx.signal },
      async (flight) => {
        const path = `/outcomes-for-crime/${encodeURIComponent(persistentId)}`;
        const answer = await this.sendShared({ path, notFoundIsMiss: true }, flight);
        if (answer.kind === 'miss') {
          this.crimeHistoryMissCache.set(persistentId, MISS);
          return MISS;
        }
        return {
          kind: 'found',
          value: normalizeCrimeHistory(parseUpstream(RawCrimeHistory, answer.json, path)),
        };
      },
    );
  }

  /**
   * Runs one area-route request (crimes, outcomes, stops at a point, polygon,
   * location, or force-wide) through the area cache. A hit returns the cached
   * records — shared and read-only: callers filter and page into new arrays and
   * never sort or mutate them. A miss fetches, normalizes and caches (15 min
   * from insert; weight = decoded bytes × 1.25; an entry over 32 MiB of weight,
   * a quarter of the 128 MiB cache, is returned uncached). Either way the answer
   * carries that weight.
   *
   * A 404 on a `notFoundIsMiss` route returns `miss`. A body over the 32 MiB
   * ceiling throws `ValidationError` with `data.reason: 'area_too_large'` (the
   * hint from `tooLargeHint` when given), neither retried nor probed. A 503
   * leaves the retry loop as a value, then one health probe
   * (`/crime-last-updated`, paced on its own, never retried) decides: probe 200
   * → the same `area_too_large`; otherwise → `ServiceUnavailable` with
   * `data.reason: 'upstream_unavailable'`, `retryable: true`. Both
   * `area_too_large` messages name the month refused (`params.date`). Other
   * failures bubble as baseline errors.
   */
  queryArea<T>(query: AreaQuery<T>, ctx: Context, budget: CallBudget): Promise<AreaAnswer<T>> {
    return this.areaRequest(query, ctx, budget, false);
  }

  /**
   * One month of a range: {@link queryArea}, except that an uncached month is
   * sent only if one full attempt still fits in the budget once it has waited
   * for its area and pacer slots — otherwise `late`, never sent — so a month
   * held behind other calls fails as time running short, not as an upstream timeout.
   */
  queryRangeMonth<T>(
    query: AreaQuery<T>,
    ctx: Context,
    budget: CallBudget,
  ): Promise<AreaAnswer<T> | Late> {
    return this.areaRequest(query, ctx, budget, true);
  }

  private areaRequest<T>(
    query: AreaQuery<T>,
    ctx: Context,
    budget: CallBudget,
    fullAttempt: false,
  ): Promise<AreaAnswer<T>>;
  private areaRequest<T>(
    query: AreaQuery<T>,
    ctx: Context,
    budget: CallBudget,
    fullAttempt: true,
  ): Promise<AreaAnswer<T> | Late>;
  private async areaRequest<T>(
    query: AreaQuery<T>,
    ctx: Context,
    budget: CallBudget,
    fullAttempt: boolean,
  ): Promise<AreaAnswer<T> | Late> {
    const method = query.method ?? 'GET';
    const key = await areaCacheKey(method, query.path, query.params);
    // The key covers method, route and params, and each route has one normalizer, so a hit holds T[].
    const cached = this.areaCache.get(key) as AreaRecords<T> | undefined;
    if (cached) return { kind: 'found', value: cached.records, weight: cached.weight };
    const { subsetOf } = query;
    if (subsetOf) {
      const fullKey = await areaCacheKey(method, subsetOf.path, subsetOf.params);
      const full = this.areaCache.get(fullKey) as AreaRecords<T> | undefined;
      if (full) {
        // Charge the range only for retained rows. Do not give the subset its own lifetime.
        const value = full.records.filter(subsetOf.matches);
        const weight = value.length === 0 ? 0 : (full.weight * value.length) / full.records.length;
        return { kind: 'found', value, weight };
      }
    }
    const generation = this.areaGeneration;
    const flightResult = await this.areaFlights.run(
      key,
      {
        ctx,
        budget,
        signal: ctx.signal,
        fullAttempt,
        ...(query.deadlineHint ? { deadlineHint: query.deadlineHint } : {}),
      },
      async (flight) => {
        const answer = await this.sendShared(
          {
            path: query.path,
            method,
            params: query.params,
            notFoundIsMiss: query.notFoundIsMiss ?? false,
            attemptToDeadline: query.attemptToDeadline ?? false,
            area: true,
          },
          flight,
        );
        if (answer.kind !== 'ok') return answer;
        const records = query.normalize(answer.json);
        const weight = answer.bytes * AREA_WEIGHT_PER_BYTE;
        const tooHeavy = weight > RANGE_MAX_WEIGHT;
        if (!tooHeavy && generation === this.areaGeneration) {
          this.areaCache.set(key, { records, weight }, weight);
        }
        return {
          kind: 'found',
          value: records,
          weight,
          uncachedBytes: tooHeavy ? answer.bytes : undefined,
        };
      },
    );
    if (flightResult.kind === 'miss' || flightResult.kind === 'late') return flightResult;
    if (flightResult.kind === 'overloaded') return this.refuseOverloaded(query, ctx, budget);
    if (flightResult.kind === 'too_large') {
      throw areaTooLarge(
        query,
        `data.police.uk answered this area for ${query.params.date} with more than the 32 MiB this server reads for one area, so the area is too large to answer.`,
      );
    }
    if (flightResult.uncachedBytes !== undefined) {
      ctx.log.info('Area response too large to cache; served uncached', {
        path: query.path,
        bytes: flightResult.uncachedBytes,
      });
    }
    return {
      kind: 'found',
      value: flightResult.value as readonly T[],
      weight: flightResult.weight,
    };
  }

  // --- Request boundary ------------------------------------------------------

  /**
   * Re-reads `/crime-last-updated` and refreshes availability when the latest
   * month moved. Throttled to once a minute by the last successful read, so a
   * failed re-check never stands in for one. Concurrent callers coalesce onto
   * one re-check and conditional availability refresh.
   */
  private async recheckLatest(
    availability: Availability,
    ctx: Context,
    budget: CallBudget,
  ): Promise<Availability> {
    const at = this.now();
    if (!this.recheckFlights.has(SINGLETON_KEY) && at - this.lastRecheckAt < RECHECK_INTERVAL_MS) {
      return this.availabilityCache.get(SINGLETON_KEY) ?? availability;
    }
    const result = await this.recheckFlights.run(
      SINGLETON_KEY,
      { ctx, budget, signal: ctx.signal },
      async (flight) => {
        const path = '/crime-last-updated';
        const { date } = parseUpstream(
          RawLastUpdated,
          (await this.sendShared({ path }, flight)).json,
          path,
        );
        this.lastRecheckAt = flight.startedAt;
        const publishedMonth = date.slice(0, 7);
        const baseline = this.releaseSeen ?? availability.latest;
        if (publishedMonth <= baseline) {
          return {
            availability: this.availabilityCache.get(SINGLETON_KEY) ?? availability,
            refreshedLatest: undefined,
          };
        }
        this.availabilityCache.delete(SINGLETON_KEY);
        this.availabilityGeneration += 1;
        this.availabilityFlights.detachAll();
        const bridgeBudget: CallBudget = {
          get deadlineAt() {
            return flight.maxWaiterDeadlineAt();
          },
        };
        const refreshed = await this.loadAvailability({
          budget: bridgeBudget,
          signal: flight.signal,
          timerMs: Math.max(1, flight.remainingFlightMs()),
        });
        return { availability: refreshed, refreshedLatest: publishedMonth };
      },
    );
    if (result.refreshedLatest !== undefined) {
      ctx.log.info('data.police.uk published a newer month; refreshing availability', {
        latest: result.refreshedLatest,
      });
    }
    return result.availability;
  }

  /** Resolves a 503 on an area route into `area_too_large` or `upstream_unavailable` by probing health. */
  private async refuseOverloaded(
    query: Pick<AreaQuery<unknown>, 'path' | 'params' | 'tooLargeHint'>,
    ctx: Context,
    budget: CallBudget,
  ): Promise<never> {
    const healthy = await this.probeHealthy(ctx, budget);
    ctx.log.notice('Area route answered 503', { path: query.path, upstreamHealthy: healthy });
    if (healthy) {
      throw areaTooLarge(
        query,
        `data.police.uk refused this area for ${query.params.date} as too large to answer, though the service itself is up.`,
      );
    }
    throw serviceUnavailable(
      'data.police.uk is not answering: the area search and a status check both failed.',
      {
        reason: 'upstream_unavailable',
        retryable: true,
      },
    );
  }

  /**
   * One uncached `/crime-last-updated` request as its own pacer task, never
   * retried, bounded by what remains of the call's budget. True only on a 200;
   * any other status, a network error, a timeout, or a pacer shed is false. A
   * cancelled request rethrows.
   */
  private async probeHealthy(ctx: Context, budget: CallBudget): Promise<boolean> {
    const remainingMs = budget.deadlineAt - this.now();
    if (remainingMs <= 0) return false;
    try {
      const answer = await this.pacer.run(
        (signal) =>
          this.attempt(
            { path: '/crime-last-updated' },
            signal,
            Math.min(ATTEMPT_TIMEOUT_MS, remainingMs),
            ctx,
          ),
        { signal: ctx.signal, maxWaitMs: Math.min(PACER_MAX_WAIT_MS, remainingMs) },
      );
      return answer.kind === 'ok';
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return false;
    }
  }

  /**
   * Sends one uncached, non-coalesced request (the four neighbourhood reads):
   * retry outside, pacer inside, status handling, capped read and JSON parse
   * inside each attempt. The retry deadline is `min(45 s, what remains of the
   * call budget)`; an upstream `Retry-After` that leaves the next attempt
   * {@link MIN_ATTEMPT_AFTER_WAIT_MS} of it is waited out between attempts,
   * holding no slot, and one that does not fails at once. A failure that leaves
   * the loop is typed by {@link typedFailure}, which reads a deadline reached
   * before any attempt was sent as a shed; a cancelled call rethrows untouched.
   */
  private send(
    request: UpstreamRequest & { readonly notFoundIsMiss: true },
    ctx: Context,
    budget: CallBudget,
  ): Promise<Body | Miss>;
  private send(request: UpstreamRequest, ctx: Context, budget: CallBudget): Promise<Body>;
  private async send(request: UpstreamRequest, ctx: Context, budget: CallBudget): Promise<Answer> {
    const remainingMs = budget.deadlineAt - this.now();
    if (remainingMs <= 0) {
      throw timeout('This call used up its 50-second budget before data.police.uk answered.', {
        reason: 'call_budget_exhausted',
      });
    }
    const deadlineMs = Math.min(SERVICE_CALL_DEADLINE_MS, remainingMs);
    const latestRetryAt = this.now() + deadlineMs - MIN_ATTEMPT_AFTER_WAIT_MS;
    /** Whether any attempt left the queues for the upstream; a deadline before one did is a shed, not a slow upstream. */
    let sent = false;
    /** The framework's verdict, except that a `Retry-After` ending after `latestRetryAt` is not waited out. */
    const isTransient = (error: unknown): boolean => {
      if (!defaultIsTransient(error)) return false;
      if (!(error instanceof McpError)) return true;
      const seconds = error.data?.retryAfter;
      return typeof seconds !== 'number' || this.now() + seconds * 1000 <= latestRetryAt;
    };
    try {
      return await withRetry(
        ({ signal, remainingMs: attemptBudgetMs }) => {
          const timeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, attemptBudgetMs);
          return this.pacer.run(
            (runSignal) => {
              sent = true;
              return this.attempt(request, runSignal, timeoutMs, ctx);
            },
            { signal, maxWaitMs: PACER_MAX_WAIT_MS },
          );
        },
        {
          maxRetries: MAX_RETRIES,
          baseDelayMs: 1000,
          // No Retry-After cap of its own: isTransient decides which waits are taken.
          maxDelayMs: deadlineMs,
          deadlineMs,
          isTransient,
          signal: ctx.signal,
          context: ctx,
          operation: `data.police.uk ${request.method ?? 'GET'} ${request.path}`,
        },
      );
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      throw typedFailure(error, undefined, sent);
    }
  }

  /**
   * Sends one shared-flight request under the flight's internal AbortController
   * and 45 s ceiling, detached from any individual caller's RequestContext.
   * Evaluates `Retry-After` dynamically across active waiters and checks
   * `fullAttempt` waiters right before attempt 1 sends.
   */
  private sendShared(
    request: UpstreamRequest & { readonly area: true },
    flight: FlightHandle,
  ): Promise<Answer>;
  private sendShared(
    request: UpstreamRequest & { readonly notFoundIsMiss: true },
    flight: FlightHandle,
  ): Promise<Body | Miss>;
  private sendShared(request: UpstreamRequest, flight: FlightHandle): Promise<Body>;
  private sendShared(request: UpstreamRequest, flight: FlightHandle): Promise<Answer> {
    const deadlineMs = SERVICE_CALL_DEADLINE_MS;
    const isTransient = (error: unknown): boolean => {
      if (!defaultIsTransient(error)) return false;
      if (!(error instanceof McpError)) return true;
      const seconds = error.data?.retryAfter;
      return (
        typeof seconds !== 'number' || flight.shouldRetryAfter(seconds * 1000, error, this.now())
      );
    };
    return withRetry(
      ({ signal, remainingMs: attemptBudgetMs }) => {
        flight.attempts += 1;
        const isFirstAttempt = flight.attempts === 1;
        const timeoutMs = request.attemptToDeadline
          ? attemptBudgetMs
          : Math.min(ATTEMPT_TIMEOUT_MS, attemptBudgetMs);
        const paced = (pacedSignal: AbortSignal, maxWaitMs: number) =>
          this.pacer.run(
            (runSignal) => {
              if (
                isFirstAttempt &&
                request.area &&
                !flight.dropLateWaiters((b) => this.fitsAttempt(b), LATE)
              ) {
                return Promise.resolve(LATE);
              }
              flight.sent = true;
              return this.attempt(request, runSignal, timeoutMs, undefined);
            },
            { signal: pacedSignal, maxWaitMs },
          );
        if (!request.area) return paced(signal, PACER_MAX_WAIT_MS);
        const queuedAt = this.now();
        return this.areaGate.run(
          (gateSignal) =>
            paced(gateSignal, Math.max(0, PACER_MAX_WAIT_MS - (this.now() - queuedAt))),
          { signal, maxWaitMs: PACER_MAX_WAIT_MS },
        );
      },
      {
        maxRetries: MAX_RETRIES,
        baseDelayMs: 1000,
        // No Retry-After cap of its own: isTransient decides which waits are taken.
        maxDelayMs: deadlineMs,
        deadlineMs,
        isTransient,
        signal: flight.signal,
        operation: `data.police.uk ${request.method ?? 'GET'} ${request.path}`,
      },
    );
  }

  /** One paced attempt under its own timeout, combined with the retry loop's signal. */
  private async attempt(
    request: UpstreamRequest,
    signal: AbortSignal,
    timeoutMs: number,
    ctx: Context | undefined,
  ): Promise<Answer> {
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), timeoutMs);
    // Called detached so a native fetch never sees the service as its receiver.
    const fetchFn = this.fetchFn;
    try {
      const response = await fetchFn(
        ...this.buildRequest(request, AbortSignal.any([signal, timer.signal])),
      );
      return await this.readAnswer(response, request, ctx);
    } catch (error) {
      if (timer.signal.aborted && !signal.aborted) {
        throw timeout(
          `data.police.uk did not answer within ${Math.ceil(timeoutMs / 1000)} s.`,
          undefined,
          {
            cause: error,
          },
        );
      }
      if (signal.aborted || error instanceof McpError) throw error;
      throw serviceUnavailable('Could not reach data.police.uk.', undefined, { cause: error });
    } finally {
      clearTimeout(handle);
    }
  }

  /**
   * The URL and init for a request: GET carries params in the query, POST as a
   * form body. Redirects are returned, not followed, so every request stays on
   * data.police.uk; {@link readAnswer} refuses them.
   */
  private buildRequest(request: UpstreamRequest, signal: AbortSignal): [string, RequestInit] {
    const params = new URLSearchParams(request.params);
    const url = `${BASE_URL}${request.path}`;
    if (request.method === 'POST') {
      return [
        url,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: params.toString(),
          redirect: 'manual',
          signal,
        },
      ];
    }
    const query = params.toString();
    return [
      query ? `${url}?${query}` : url,
      { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal },
    ];
  }

  /** Maps a response to an answer under the request's accept-list, or throws a classified error. */
  private async readAnswer(
    response: Response,
    request: UpstreamRequest,
    ctx: Context | undefined,
  ): Promise<Answer> {
    const { status } = response;
    if (status === 200) {
      const body = await readCapped(response, MAX_BODY_BYTES);
      if (!body) {
        // The same request would be as large again: a value on an area route, never retried.
        if (request.area) return TOO_LARGE;
        throw serviceUnavailable('data.police.uk sent more than 32 MiB for one response.', {
          reason: 'response_too_large',
          retryable: false,
        });
      }
      try {
        return { kind: 'ok', json: parseBody(body.text), bytes: body.bytes };
      } catch (error) {
        throw serviceUnavailable(
          'data.police.uk answered with a body that is not JSON.',
          {
            reason: 'unreadable_response',
          },
          { cause: error },
        );
      }
    }
    // Any other status is answered from the status code: its body is never read.
    await response.body?.cancel();
    if (status === 404 && request.notFoundIsMiss) return MISS;
    if (status === 503 && request.area) return { kind: 'overloaded' };
    if (status >= 300 && status < 400) {
      throw serviceUnavailable(
        `data.police.uk answered HTTP ${status}, a redirect this server does not follow.`,
        { reason: 'unexpected_redirect', status, retryable: false },
      );
    }
    // The framework classifies the status; the message is rebuilt so its reason phrase never reaches a caller.
    const { code, data } = await httpErrorFromResponse(response, {
      service: 'data.police.uk',
      captureBody: false,
    });
    const { statusText: _reasonPhrase, ...fields } = data ?? {};
    const error = new McpError(code, `data.police.uk returned HTTP ${status}.`, fields);
    if (status === 400) {
      const meta = { path: request.path, method: request.method ?? 'GET' };
      if (ctx) {
        ctx.log.error(
          'data.police.uk rejected a request this server built (HTTP 400)',
          error,
          meta,
        );
      } else {
        badRequestMeta.set(error, meta);
      }
    }
    throw error;
  }
}

// --- Init/accessor -------------------------------------------------------------

let service: PoliceApiService | undefined;

/** Constructs the process-wide service. Called from `createApp({ setup })`. */
export function initPoliceApiService(options: PoliceApiServiceOptions): PoliceApiService {
  service = new PoliceApiService(options);
  return service;
}

/** The process-wide service; throws when `initPoliceApiService` has not run. */
export function getPoliceApiService(): PoliceApiService {
  if (!service)
    throw new Error('PoliceApiService not initialized — call initPoliceApiService() in setup()');
  return service;
}
