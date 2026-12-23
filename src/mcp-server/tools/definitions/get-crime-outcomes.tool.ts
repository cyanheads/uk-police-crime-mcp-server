/**
 * @fileoverview ukcrime_get_crime_outcomes — the full police outcome history of
 * up to 25 crimes by persistent_id, one paced upstream lookup per id, four at a
 * time. Misses and per-id upstream failures are results; only an all-ids
 * failure fails the call, with server-written text.
 * @module mcp-server/tools/definitions/get-crime-outcomes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { inline, quote } from '@/mcp-server/tools/format-helpers.js';
import { LocationSchema, renderLocation } from '@/mcp-server/tools/search-output.js';
import { ATTRIBUTION } from '@/mcp-server/tools/shared-schemas.js';
import { callAgainAfter, getPoliceApiService } from '@/services/police-api/police-api-service.js';
import type { CrimeHistory, Lookup } from '@/services/police-api/types.js';

const MAX_IDS = 25;
const MAX_INPUT_IDS = 1000;
const MAX_INPUT_CHARACTERS = 128_000;
/** Lookups one call keeps queued or in flight, so it never holds more than this many of the shared pacer's entries. */
const LOOKUPS_IN_FLIGHT = 4;

const DATA_NOTE =
  'Police outcomes only — court results are not published. Locations are anonymised map points, not crime sites. data.police.uk can publish more than one crime under one persistent_id (or resolve an id to a different record) and returns only one history here, so compare the returned id, category, and month against the crime you meant.';

/**
 * Accepts one string or a list: every string is split on commas and
 * whitespace, lower-cased (upstream ids are lower-case hex, and an upper-cased
 * id 404s), blanks and repeats dropped in first-seen order. Raw size and token
 * bounds apply before deduplication; every normalized id is validated before work.
 */
function preparePersistentIds(value: string | string[], ctx: z.core.$RefinementCtx): string[] {
  const items = typeof value === 'string' ? [value] : value;
  let characters = 0;
  let tokens = 0;
  for (const item of items) {
    characters += item.length;
    if (characters > MAX_INPUT_CHARACTERS) {
      ctx.addIssue({
        code: 'custom',
        message: 'Send at most 128,000 aggregate UTF-16 code units.',
      });
      return z.NEVER;
    }
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of items) {
    for (const part of item.split(/[\s,]+/)) {
      const id = part.toLowerCase();
      if (id === '') continue;
      if (++tokens > MAX_INPUT_IDS) {
        ctx.addIssue({
          code: 'custom',
          message: 'Send at most 1,000 nonblank tokens before deduplication.',
        });
        return z.NEVER;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** Server-written failure text for the service's `ServiceUnavailable` reasons. */
const UNAVAILABLE_BY_REASON: ReadonlyMap<string, string> = new Map([
  ['response_too_large', 'data.police.uk sent a response too large to read.'],
  ['unreadable_response', 'data.police.uk answered with a body that is not JSON.'],
  ['unexpected_response', 'data.police.uk answered in an unexpected shape.'],
  [
    'unexpected_redirect',
    'data.police.uk answered with a redirect, which this server does not follow.',
  ],
]);

/**
 * Why one lookup failed, written from the error's code, `reason`, HTTP status
 * and `retryAfter` alone (the wait in the service's wording, either header
 * form), so no upstream status text or internal message reaches
 * `failed[].error`. `at` is when the lookup failed: the wait is named as of
 * then, the instant the service's own hint names it from.
 */
function lookupFailure(error: unknown, at: number): string {
  if (!(error instanceof McpError)) return 'The lookup failed unexpectedly.';
  const { reason, retryAfter, status } = error.data ?? {};
  const http = typeof status === 'number' ? ` (HTTP ${status})` : '';
  switch (error.code) {
    case JsonRpcErrorCode.RateLimited: {
      const what =
        reason === 'pacer_shed'
          ? 'Too many requests to data.police.uk were queued'
          : 'data.police.uk rate-limited the lookup';
      const wait = callAgainAfter(retryAfter, at);
      return wait ? `${what}; ${wait}.` : `${what}.`;
    }
    case JsonRpcErrorCode.Timeout:
      return reason === 'call_budget_exhausted'
        ? 'The call ran out of time before this lookup was sent.'
        : 'data.police.uk did not answer in time.';
    case JsonRpcErrorCode.ServiceUnavailable:
      return (
        (typeof reason === 'string' ? UNAVAILABLE_BY_REASON.get(reason) : undefined) ??
        `data.police.uk is not answering${http}.`
      );
    default:
      return `data.police.uk refused the lookup${http}.`;
  }
}

/**
 * The call's failure when every lookup failed: the first failure's code,
 * `reason`, `retryable`, `retryAfter` and server-written recovery hint, with
 * {@link lookupFailure}'s text as the message. The original rides as `cause`,
 * which only the server's own log reads.
 */
function allFailed(error: unknown, at: number): McpError {
  const message = lookupFailure(error, at);
  if (!(error instanceof McpError)) {
    return new McpError(JsonRpcErrorCode.InternalError, message, undefined, { cause: error });
  }
  const { reason, retryable, retryAfter, recovery } = error.data ?? {};
  return new McpError(
    error.code,
    message,
    {
      ...(reason === undefined ? {} : { reason }),
      ...(retryable === undefined ? {} : { retryable }),
      ...(retryAfter === undefined ? {} : { retryAfter }),
      ...(recovery === undefined ? {} : { recovery }),
    },
    { cause: error },
  );
}

const OutputSchema = z.object({
  remaining_ids: z
    .array(z.string().describe('A validated persistent id.'))
    .describe(
      'Unprocessed ids in first-seen order; send these as persistent_ids on the next call. Empty when exhausted.',
    ),
  crimes: z
    .array(
      z
        .object({
          persistent_id: z.string().describe('The persistent id this record was fetched by.'),
          id: z.string().describe('data.police.uk crime id.'),
          category: z.string().describe('Category slug.'),
          month: z.string().describe('Month recorded, YYYY-MM.'),
          location: LocationSchema.optional().describe('Absent when the crime has no location.'),
          context: z.string().optional().describe('Force-written extra detail, when any.'),
          history_available: z
            .boolean()
            .describe(
              'False when data.police.uk publishes no outcome history for this crime (seen on Northern Ireland records); outcomes is then empty.',
            ),
          outcomes: z
            .array(
              z
                .object({
                  code: z.string().describe('Outcome code, such as under-investigation.'),
                  name: z.string().describe('Outcome as published.'),
                  month: z.string().describe('Month recorded, YYYY-MM.'),
                })
                .describe('One police outcome.'),
            )
            .describe('Every police outcome recorded for the crime, oldest first.'),
        })
        .describe('One crime and its outcome history.'),
    )
    .describe('The crimes found, in the order their ids were given.'),
  not_found: z
    .array(z.string().describe('A persistent id.'))
    .describe('Ids data.police.uk holds no crime for.'),
  failed: z
    .array(
      z
        .object({
          persistent_id: z.string().describe('The persistent id.'),
          error: z.string().describe('Why the lookup failed.'),
        })
        .describe('One failed lookup.'),
    )
    .describe(
      "Ids whose lookup failed for a reason other than a missing crime: an upstream failure, or a lookup never sent because this server's queue was full or the call ran out of time first. Empty when none.",
    ),
  guidance: z
    .string()
    .optional()
    .describe(
      'What to do about remaining_ids, not_found or failed; absent when every id resolved.',
    ),
});

type CrimeOutcomesOutput = z.infer<typeof OutputSchema>;

/** One id's lookup: its answer, or why it failed and when, the instant every text about it names its wait from. */
type LookupResult =
  | { readonly id: string; readonly lookup: Lookup<CrimeHistory> }
  | { readonly at: number; readonly error: unknown; readonly id: string };

export const getCrimeOutcomesTool = tool('ukcrime_get_crime_outcomes', {
  title: 'Get UK Crime Outcome Histories',
  description:
    'Fetch the full police outcome history of up to 25 crimes per call by persistent_id — the 64-character id on crimes from ukcrime_search_crimes and ukcrime_search_outcomes. Accepts up to 1,000 raw elements or nonblank delimited tokens and 128,000 aggregate UTF-16 code units; remaining_ids carries unprocessed unique ids for the next call. Returns each crime with every outcome, oldest first, and lists the ids data.police.uk does not hold. Anti-social behaviour records carry no persistent id.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    persistent_ids: z
      .union([
        z
          .string()
          .max(MAX_INPUT_CHARACTERS)
          .describe(
            'Comma- or whitespace-separated persistent ids, at most 1,000 nonblank tokens.',
          ),
        z
          .array(z.string().describe('One or more comma/whitespace-separated persistent ids.'))
          .max(MAX_INPUT_IDS)
          .describe('At most 1,000 raw elements and 128,000 aggregate UTF-16 code units.'),
      ])
      .transform(preparePersistentIds)
      .pipe(
        z
          .array(
            z
              .string()
              .regex(
                /^[0-9a-f]{64}$/,
                "Expected the 64-character hexadecimal persistent_id from a crime record, not the record's numeric id.",
              )
              .describe('A 64-character hexadecimal persistent id.'),
          )
          .min(1)
          .max(MAX_INPUT_IDS),
      )
      .describe(
        'Persistent ids from ukcrime_search_crimes or ukcrime_search_outcomes: at most 1,000 raw array elements, 1,000 nonblank comma/whitespace-separated tokens before deduplication, and 128,000 aggregate UTF-16 code units. Ids are lower-cased, blanks and repeats dropped; every id is validated, the first 25 unique ids processed and the rest returned as remaining_ids.',
      ),
  }),
  inputAliases: { persistent_id: 'persistent_ids' },
  output: OutputSchema,
  enrichment: {
    attribution: z.string().describe('Open Government Licence attribution.'),
    data_note: z.string().describe('What these records can and cannot say; read it first.'),
  },
  enrichmentTrailer: {
    attribution: { label: 'Attribution' },
    data_note: { label: 'Data note' },
  },
  errors: [
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'data.police.uk is rate-limiting this server for longer than this call can wait',
      recovery:
        'data.police.uk is rate-limiting this server; wait a few seconds, then call this tool again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'pacer_shed',
      code: JsonRpcErrorCode.RateLimited,
      when: 'too many requests to data.police.uk are already queued in this server',
      recovery:
        "This server's queue for data.police.uk is busy; wait a few seconds, then call this tool again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'data.police.uk is not answering',
      recovery: 'data.police.uk is not answering right now; call this tool again in a few minutes.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'data.police.uk did not answer within the time one call allows',
      recovery:
        'data.police.uk did not answer within the time one call allows; call this tool again in a minute.',
      retryable: true,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    ctx.enrich({ attribution: ATTRIBUTION, data_note: DATA_NOTE });
    const service = getPoliceApiService();
    const budget = service.openBudget();
    // Per-id isolation: one failed lookup must not discard the others. Four
    // workers share one iterator and write each result at its id's index.
    const remainingIds = input.persistent_ids.slice(MAX_IDS);
    const pending = input.persistent_ids.slice(0, MAX_IDS).entries();
    const results: LookupResult[] = [];
    const worker = async () => {
      for (const [index, id] of pending) {
        results[index] = await service.getCrimeHistory(id, ctx, budget).then(
          (lookup) => ({ id, lookup }),
          (error: unknown) => ({ id, error, at: Date.now() }),
        );
      }
    };
    await Promise.all(Array.from({ length: LOOKUPS_IN_FLIGHT }, worker));
    ctx.signal.throwIfAborted();

    const crimes: CrimeOutcomesOutput['crimes'] = [];
    const notFound: string[] = [];
    const failed: CrimeOutcomesOutput['failed'] = [];
    const failures: { readonly at: number; readonly error: unknown }[] = [];
    for (const result of results) {
      if ('error' in result) {
        failures.push(result);
        failed.push({ persistent_id: result.id, error: lookupFailure(result.error, result.at) });
      } else if (result.lookup.kind === 'miss') {
        notFound.push(result.id);
      } else {
        const { crime, outcomes } = result.lookup.value;
        crimes.push({
          persistent_id: result.id,
          id: crime.id,
          category: crime.category,
          month: crime.month,
          ...(crime.location ? { location: crime.location } : {}),
          ...(crime.context ? { context: crime.context } : {}),
          history_available: outcomes !== null,
          outcomes: outcomes ? [...outcomes] : [],
        });
      }
    }
    // Every lookup failing reads as an outage, not as an empty success.
    const [first] = failures;
    if (first && failures.length === results.length) throw allFailed(first.error, first.at);
    if (failures.length > 0) {
      ctx.log.warning('Some crime outcome lookups failed', {
        failed: failures.length,
        requested: results.length,
      });
    }

    const guidance: string[] = [];
    if (remainingIds.length > 0)
      guidance.push(
        `This call left ${remainingIds.length} of these ids unprocessed; call ukcrime_get_crime_outcomes again with remaining_ids as persistent_ids.`,
      );
    if (notFound.length > 0) {
      guidance.push(
        `data.police.uk holds no crime for ${notFound.length} of these ids. Take persistent ids from the persistent_id field of ukcrime_search_crimes or ukcrime_search_outcomes results; anti-social behaviour records carry none.`,
      );
    }
    if (failed.length > 0) {
      guidance.push(
        `Lookups failed for ${failed.length} of these ids; call ukcrime_get_crime_outcomes again with just those ids.`,
      );
    }
    return {
      crimes,
      remaining_ids: remainingIds,
      not_found: notFound,
      failed,
      ...(guidance.length > 0 ? { guidance: guidance.join(' ') } : {}),
    };
  },

  format: (result) => {
    const lines = [
      `## Crime outcome histories — ${result.crimes.length} found, ${result.not_found.length} not found, ${result.failed.length} failed`,
    ];
    for (const crime of result.crimes) {
      lines.push(
        '',
        `### ${inline(crime.category)} · ${inline(crime.month)}`,
        `**persistent_id:** ${inline(crime.persistent_id)} · **id:** ${inline(crime.id)}`,
      );
      if (crime.location) lines.push(`**Location:** ${renderLocation(crime.location)}`);
      if (crime.context) lines.push('**Context:**', quote(crime.context), '');
      if (!crime.history_available) {
        lines.push('**Outcome history:** not published by data.police.uk for this crime.');
      } else if (crime.outcomes.length === 0) {
        lines.push('**Outcome history:** none recorded.');
      } else {
        lines.push('**Outcome history:**');
        for (const outcome of crime.outcomes) {
          lines.push(
            `- ${inline(outcome.month)} · ${inline(outcome.name)} (${inline(outcome.code)})`,
          );
        }
      }
    }
    if (result.not_found.length > 0) {
      lines.push('', '### Not found', '', ...result.not_found.map((id) => `- ${inline(id)}`));
    }
    if (result.failed.length > 0) {
      lines.push(
        '',
        '### Failed lookups',
        '',
        ...result.failed.map((entry) => `- ${inline(entry.persistent_id)}: ${inline(entry.error)}`),
      );
    }
    if (result.remaining_ids.length > 0)
      lines.push(
        '',
        '### Unprocessed remaining_ids',
        '',
        ...result.remaining_ids.map((id) => `- ${inline(id)}`),
      );
    if (result.guidance) lines.push('', `**Guidance:** ${inline(result.guidance)}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
