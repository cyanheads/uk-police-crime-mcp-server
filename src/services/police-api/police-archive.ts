/**
 * @fileoverview Reads data.police.uk's monthly S3 releases by byte range.
 * The API window can advance before the newest archive is available.
 * @module services/police-api/police-archive
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  createPacer,
  defaultIsTransient,
  httpErrorFromResponse,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { type ArchiveCrime, parseStreetCsv } from './archive-crimes.js';
import {
  type ArchiveObject,
  type ArchiveRange,
  checkArchive,
  type Directory,
  directoryBounds,
  parseDirectory,
  readStreetFile,
} from './archive-zip.js';
import { RANGE_MAX_WEIGHT } from './area-limits.js';
import { LruCache } from './lru-cache.js';
import type { PoliceApiServiceOptions } from './police-api-service.js';
import { type FlightHandle, SingleFlightGroup } from './single-flight.js';
import type { Availability, CallBudget, Category } from './types.js';

type Files = ReadonlyMap<string, ReadonlyMap<string, { readonly sizeBytes: number }>>;

/** Publication evidence, keyed first by force ID, then YYYY-MM. */
export interface ArchiveIndex {
  readonly months: ReadonlySet<string>;
  readonly outcomes: Files;
  readonly release: string;
  readonly street: Files;
}

interface CrimeMonth {
  readonly value: readonly ArchiveCrime[];
  readonly weight: number;
}

type Caller = Pick<Context, 'signal'>;

const unavailable = (cause?: unknown) =>
  serviceUnavailable(
    'The police archive could not be read. Try the search again later.',
    { reason: 'upstream_unavailable' },
    { cause },
  );

function shiftMonth(month: string, offset: number): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + offset);
  return d.toISOString().slice(0, 7);
}

/** A missing newest release (HTTP 403) can be retried against its predecessor. */
class ReleaseUnavailable extends Error {}

/** The publisher replaced an object whose offsets were already read. */
class ArchiveReplaced extends McpError {
  constructor() {
    super(
      JsonRpcErrorCode.ServiceUnavailable,
      'The police archive changed during this search. Retry to read the new release.',
      { reason: 'upstream_unavailable' },
    );
  }
}

/** Caller cancellation removes only that waiter from a shared index or member read. */
export class PoliceArchive {
  private readonly options: PoliceApiServiceOptions;
  private readonly current: LruCache<Directory>;
  private readonly closed: LruCache<Directory>;
  private readonly records: LruCache<CrimeMonth>;
  private readonly indexes: SingleFlightGroup<Directory>;
  private readonly members: SingleFlightGroup<CrimeMonth>;
  private readonly gate = createPacer({
    name: 'police-archive',
    maxConcurrent: 3,
    maxQueueDepth: 200,
  });

  constructor(options: PoliceApiServiceOptions) {
    this.options = options;
    const { now } = options;
    this.current = new LruCache({ capacity: 2, ttlMs: 86_400_000, now });
    this.closed = new LruCache({ capacity: 24, ttlMs: Infinity, now });
    this.records = new LruCache({
      capacity: 4 * RANGE_MAX_WEIGHT,
      maxEntryWeight: RANGE_MAX_WEIGHT,
      ttlMs: 900_000,
      now,
    });
    const flights = {
      now,
      flightDeadlineMs: 45_000,
      minAttemptAfterWaitMs: 1000,
      maxRetries: 1,
      budgetExhaustedError: unavailable,
      deadlineExceededError: () => unavailable(),
      shedError: unavailable,
      mapFailure: (error: unknown) =>
        error instanceof McpError || (error instanceof Error && error.name === 'AbortError')
          ? error
          : unavailable(error),
    };
    this.indexes = new SingleFlightGroup(flights);
    this.members = new SingleFlightGroup(flights);
  }

  /** Cancel outstanding S3 reads on service shutdown. */
  dispose(): void {
    this.indexes.dispose();
    this.members.dispose();
    this.gate.dispose();
  }

  /** Latest available directory, possibly one release behind the API. */
  latest(latest: string, ctx: Caller, budget: CallBudget): Promise<ArchiveIndex> {
    return this.directory(latest, false, ctx, budget);
  }

  /** Fetch a complete file before any local filtering. Only a checked absence yields zero rows. */
  async crimes(
    force: string,
    month: string,
    availability: Availability,
    categories: readonly Category[],
    ctx: Caller,
    budget: CallBudget,
  ) {
    const historical = month < availability.earliest;
    // The 36-month rolling archive began in 2017-05. The April ZIP reaches 2010-12.
    const revision = shiftMonth(month, 35);
    const release = historical
      ? revision < '2017-04'
        ? '2017-04'
        : revision
      : availability.latest;
    const index = await this.directory(release, historical, ctx, budget);
    ctx.signal.throwIfAborted();
    if (!index.months.has(month))
      throw serviceUnavailable(
        `The ${index.release} police archive does not cover ${month}. Try another published month or retry later.`,
        { reason: 'upstream_unavailable' },
      );
    const file = index.street.get(force)?.get(month);
    if (!file) return { index, value: [], weight: 0 };
    const key = `${index.release}/${index.etag}/${index.total}/${file.name}`;
    const cached = this.records.get(key);
    if (cached) return { index, ...cached };
    const result = await this.members
      .run(key, { budget, signal: ctx.signal }, async (flight) => {
        flight.sent = true;
        const csv = await readStreetFile(file, index.offset, (start, end) =>
          this.range(index.release, start, end, flight, index),
        );
        flight.signal.throwIfAborted();
        const value = parseStreetCsv(csv, month, categories);
        const weight = Buffer.byteLength(JSON.stringify(value)) * 1.25;
        const answer = { value, weight };
        this.records.set(key, answer, weight);
        return answer;
      })
      .catch((error: unknown) => {
        /**
         * A fallback directory is cached under the requested release. Each waiter
         * checks its own entry because a late rejection can outlive the directory.
         */
        if (error instanceof ArchiveReplaced) {
          const cache = historical ? this.closed : this.current;
          if (cache.get(release) === index) cache.delete(release);
        }
        throw error;
      });
    return { index, ...result };
  }

  private directory(
    release: string,
    historical: boolean,
    ctx: Caller,
    budget: CallBudget,
  ): Promise<Directory> {
    if (ctx.signal.aborted) return Promise.reject(ctx.signal.reason);
    const cache = historical ? this.closed : this.current;
    const cached = cache.get(release);
    if (cached) return Promise.resolve(cached);
    const key = `${historical ? 'closed' : 'current'}/${release}`;
    return this.indexes.run(key, { budget, signal: ctx.signal }, async (flight) => {
      flight.sent = true;
      let result: Directory;
      try {
        result = await this.readIndex(release, historical, flight);
      } catch (error) {
        if (historical || !(error instanceof ReleaseUnavailable)) throw error;
        result = await this.readIndex(shiftMonth(release, -1), false, flight);
      }
      flight.signal.throwIfAborted();
      cache.set(release, result);
      return result;
    });
  }

  private async readIndex(
    release: string,
    historical: boolean,
    flight: FlightHandle,
  ): Promise<Directory> {
    const tail = await this.range(release, -98, undefined, flight);
    const { offset, size, entries } = directoryBounds(tail);
    const directory = await this.range(release, offset, offset + size - 1, flight, tail);
    return parseDirectory(release, directory, entries, historical);
  }

  private range(
    release: string,
    start: number,
    end: number | undefined,
    flight: FlightHandle,
    source?: ArchiveObject,
  ): Promise<ArchiveRange> {
    const url = `https://policeuk-data.s3.amazonaws.com/archive/${release}.zip`;
    const headers = new Headers({
      Range: end === undefined ? `bytes=${start}` : `bytes=${start}-${end}`,
      'Accept-Encoding': 'identity',
    });
    if (source) headers.set('If-Match', source.etag);
    const { fetch: fetchRange } = this.options;
    flight.attempts = 0;
    return withRetry(
      ({ signal: attempt }) =>
        this.gate.run(
          async (runSignal) => {
            flight.attempts++;
            const response = await fetchRange(url, {
              signal: runSignal,
              headers,
              redirect: 'error',
            });
            const reader = response.body?.getReader();
            try {
              if (response.status === 403 && !source) throw new ReleaseUnavailable();
              if (response.status === 412 && source) throw new ArchiveReplaced();
              if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
                const { code, data } = await httpErrorFromResponse(response, {
                  captureBody: false,
                  service: 'police archive',
                });
                throw new McpError(
                  code,
                  `The police archive returned HTTP ${response.status}. Try again later.`,
                  {
                    reason: response.status === 429 ? 'rate_limited' : 'upstream_unavailable',
                    status: response.status,
                    retryAfter: data?.retryAfter,
                  },
                );
              }
              const match = response.headers
                .get('content-range')
                ?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
              const etag = response.headers.get('etag');
              const total = Number(match?.[3]);
              const first = start < 0 ? Math.max(0, total + start) : start;
              const last = end ?? total - 1;
              const length = last - first + 1;
              if (
                response.status === 206 &&
                source &&
                ((etag && etag !== source.etag) || (match && total !== source.total))
              )
                throw new ArchiveReplaced();
              checkArchive(
                reader &&
                  response.status === 206 &&
                  etag &&
                  /^"[^"]+"$/.test(etag) &&
                  Number.isSafeInteger(total) &&
                  total > last &&
                  length > 0 &&
                  Number(match?.[1]) === first &&
                  Number(match?.[2]) === last,
              );
              const bytes = Buffer.allocUnsafe(length);
              let n = 0;
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                checkArchive(n + value.length <= length);
                bytes.set(value, n);
                n += value.length;
              }
              checkArchive(n === length);
              return { bytes, start: first, total, etag };
            } finally {
              await reader?.cancel();
            }
          },
          { signal: attempt, maxWaitMs: 20_000 },
        ),
      {
        signal: flight.signal,
        deadlineMs: 30_000,
        maxRetries: 1,
        baseDelayMs: 300,
        isTransient: (error) => {
          if (error instanceof ReleaseUnavailable || !defaultIsTransient(error)) return false;
          if (!(error instanceof McpError)) return true;
          if (!error.data?.status) return false;
          const seconds = error.data.retryAfter;
          return (
            typeof seconds !== 'number' ||
            flight.shouldRetryAfter(1000 * seconds, error, this.options.now())
          );
        },
        operation: 'police archive range',
      },
    );
  }
}
