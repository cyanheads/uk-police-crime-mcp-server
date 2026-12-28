/**
 * @fileoverview ukcrime_search_outcomes — the police outcomes data.police.uk
 * published for one month inside an area (a point's 1-mile radius, a polygon, a
 * snapped location_id, a police neighbourhood), for crimes recorded that month
 * or earlier: the total, counts by crime category, outcome and crime month, and
 * a page with their crimes, all narrowed together by the local category,
 * outcome and street-name filters. An outcome's own month can differ from the
 * month searched, and a crime's earlier steps can be missing from it.
 * @module mcp-server/tools/definitions/search-outcomes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  AREA_INPUT_ALIASES,
  areaEcho,
  breakdown,
  checkNamedForce,
  latField,
  lngField,
  locationIdField,
  matchedStreetsNote,
  monthDefaultedNote,
  monthFailureMessage,
  monthField,
  neighbourhoodIdField,
  noFilterMatchNote,
  offsetField,
  outsideCoverageNote,
  pageOf,
  pagingNote,
  partialLocateNote,
  polygonField,
  presentValuesClause,
  runAreaQuery,
  sharedPersistentIds,
  streetNameContainsField,
  streetNamesPresentClause,
  streetPredicate,
  unknownNeighbourhoodMessage,
} from '@/mcp-server/tools/area-search.js';
import { cell, inline, quote } from '@/mcp-server/tools/format-helpers.js';
import { publicationIndex, searchPublication } from '@/mcp-server/tools/publication.js';
import {
  AreaEchoSchema,
  breakdownSchema,
  LOCATION_COUNTS,
  LocationSchema,
  locationTally,
  persistentIdSharedField,
  renderArea,
  renderBreakdown,
  renderLocation,
  renderLocations,
  SEARCH_ENRICHMENT,
  SEARCH_ENRICHMENT_TRAILER,
} from '@/mcp-server/tools/search-output.js';
import {
  ATTRIBUTION,
  categoryInput,
  forceInput,
  limitInput,
  locationsLimitInput,
  outcomeInput,
} from '@/mcp-server/tools/shared-schemas.js';
import { outcomesQuery, parseArea } from '@/services/police-api/area.js';
import { categoryKey, getPoliceApiService } from '@/services/police-api/police-api-service.js';
import { compareText } from '@/services/police-api/records.js';
import type { OutcomeRecord } from '@/services/police-api/types.js';

const OUTCOME_AREAS = ['point', 'polygon', 'location', 'neighbourhood'] as const;

const ALL_CRIME = 'all-crime';

const DATA_NOTE =
  "The month searched selects data.police.uk's outcome data published for that month: an outcome's own month, when police recorded it, can differ from the month searched, and its crime's month can be years earlier; ukcrime_get_crime_outcomes gives a crime's full sequence of steps. Police outcomes only — court results are not published. Locations are anonymised map points, not crime sites.";

const POINT_TOO_LARGE =
  "A 1-mile circle here holds more than 10,000 outcomes; search area 'polygon' with a smaller ring around the point.";

const OutcomeSchema = z
  .object({
    code: z.string().describe('Outcome code, such as under-investigation or unable-to-prosecute.'),
    name: z.string().describe('Outcome as published.'),
    month: z
      .string()
      .describe('Month police recorded this outcome, YYYY-MM; can differ from the month searched.'),
    crime: z
      .object({
        id: z.string().describe('data.police.uk crime id.'),
        persistent_id: z
          .string()
          .optional()
          .describe(
            'Id ukcrime_get_crime_outcomes takes for the full history. Absent when unpublished.',
          ),
        persistent_id_shared: persistentIdSharedField,
        category: z.string().describe('Category slug.'),
        month: z.string().describe('Month recorded, YYYY-MM; can be years before the outcome.'),
        location: LocationSchema.optional().describe('Absent when the crime has no location.'),
        context: z.string().optional().describe('Force-written extra detail, when any.'),
      })
      .describe('The crime this outcome was recorded for.'),
  })
  .describe('One police outcome and its crime.');

const OutputSchema = z.object({
  month: z
    .string()
    .describe(
      "The month searched, YYYY-MM; it selects data.police.uk's outcome data published for that month, and each outcome carries its own month.",
    ),
  area: AreaEchoSchema,
  category: z
    .object({
      slug: z.string().describe('Category slug.'),
      name: z.string().describe('Category display name.'),
    })
    .optional()
    .describe(
      "The crime category counted; absent when every category was (no category, or 'all-crime').",
    ),
  outcome: z
    .string()
    .optional()
    .describe('The outcome value as sent; present only when it was given.'),
  street_name_contains: z
    .string()
    .optional()
    .describe('The street_name_contains value as sent; present only when it was given.'),
  total: z.number().describe('Outcomes matched after category, outcome and street_name_contains.'),
  by_category: breakdownSchema(
    'Matched outcomes by crime category, most first, then category in code-unit order.',
  ),
  unfiltered_total: z
    .number()
    .describe(
      'Outcomes in the area for the month searched, before category, outcome and street_name_contains.',
    ),
  by_outcome: z
    .array(
      z
        .object({
          code: z.string().describe('Outcome code.'),
          name: z.string().describe('Outcome as published.'),
          count: z.number().describe('Matched outcomes.'),
        })
        .describe('An outcome and its count.'),
    )
    .describe('Matched outcomes by outcome, most first.'),
  by_crime_month: z
    .array(
      z
        .object({
          month: z.string().describe('Crime month, YYYY-MM.'),
          count: z.number().describe('Matched outcomes.'),
        })
        .describe('A crime month and its count.'),
    )
    .describe('Matched outcomes by the month their crime was recorded, newest first.'),
  ...LOCATION_COUNTS,
  outcomes: z
    .array(OutcomeSchema)
    .describe(
      "This page of matched outcomes, sorted by the crime's month, newest first, then crime id.",
    ),
  next_offset: z
    .number()
    .optional()
    .describe('Pass as offset for the next page; absent on the last page.'),
});

type OutcomesOutput = z.infer<typeof OutputSchema>;

/** The `outcome` test: the outcome's code or its name equals `value`, each side folded by {@link categoryKey}. */
function outcomeMatcher(value: string): (outcome: OutcomeRecord) => boolean {
  const wanted = categoryKey(value);
  return ({ code, name }) => categoryKey(code) === wanted || categoryKey(name) === wanted;
}

/** Counts outcomes by code, most first, then by code. */
function outcomeCounts(outcomes: readonly OutcomeRecord[]): OutcomesOutput['by_outcome'] {
  const counts = new Map<string, OutcomesOutput['by_outcome'][number]>();
  for (const { code, name } of outcomes) {
    const entry = counts.get(code);
    if (entry) entry.count += 1;
    else counts.set(code, { code, name, count: 1 });
  }
  return Array.from(counts.values()).sort(
    (a, b) => b.count - a.count || compareText(a.code, b.code),
  );
}

/** Counts outcomes by the month their crime was recorded, newest month first. */
function crimeMonthCounts(outcomes: readonly OutcomeRecord[]): OutcomesOutput['by_crime_month'] {
  const counts = new Map<string, number>();
  for (const { crime } of outcomes) counts.set(crime.month, (counts.get(crime.month) ?? 0) + 1);
  return Array.from(counts, ([month, count]) => ({ month, count })).sort((a, b) =>
    compareText(b.month, a.month),
  );
}

export const searchOutcomesTool = tool('ukcrime_search_outcomes', {
  title: 'Search UK Police Outcomes',
  description:
    "List the police outcomes data.police.uk published for one month inside an area — a point with a 1-mile radius, a polygon, a location_id, or a neighbourhood — for crimes recorded that month or any earlier one. Returns the total, counts by crime category, outcome and the month each crime was recorded, the busiest map points and a page of outcomes, each with its crime and persistent_id. category, outcome and street_name_contains narrow the counts and the page together, so filtering one field and reading another's breakdown gives a cross-tab. An outcome's own month can differ from the month searched, and a crime's earlier steps can be missing here: ukcrime_get_crime_outcomes gives one crime's full sequence, and ukcrime_search_crimes the latest outcome of the crimes recorded in a month. Court results are not published; the result says when a force publishes no outcomes.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    area: z
      .enum(OUTCOME_AREAS)
      .describe(
        "Area to search: 'point' (lat and lng; a 1-mile radius), 'polygon' (polygon), 'location' (location_id), or 'neighbourhood' (force and neighbourhood_id). An area field the chosen area does not use is rejected.",
      ),
    lat: latField,
    lng: lngField,
    polygon: polygonField,
    location_id: locationIdField,
    force: forceInput.describe(
      "For area 'neighbourhood', with neighbourhood_id: a force id such as 'leicestershire', or its name such as 'Leicestershire Police' (ukcrime_list_reference topic 'forces' lists both); case-insensitive, spaces, underscores, hyphens and Unicode dashes match each other, '&' matches 'and', and a trailing 'Police', 'Police Service' or 'Constabulary' is optional.",
    ),
    neighbourhood_id: neighbourhoodIdField,
    month: monthField,
    category: categoryInput.describe(
      "Count only outcomes for crimes in this category: a slug such as 'burglary' or a display name such as 'Violence and sexual offences'; case-insensitive, and runs of whitespace, underscores, slashes, hyphens and Unicode dashes match each other ('vehicle_crime' finds 'vehicle-crime'). Omitted or 'all-crime': every category. ukcrime_list_reference topic 'categories' lists them.",
    ),
    outcome: outcomeInput.describe(
      "Police outcome to keep: a code such as 'cautioned' or a name such as 'Offender given a caution', as by_outcome lists them, matched whole, ignoring case, with runs of whitespace, underscores, slashes, hyphens and Unicode dashes read alike. Narrows the counts and the page together; a value nothing matches returns zero, and the notice lists the codes present.",
    ),
    street_name_contains: streetNameContainsField,
    limit: limitInput(20).describe(
      'Requested outcomes on this page, 1–10,000; applied cap is 1,200. A formatted row typically costs about 360 bytes of text. Default 20.',
    ),
    locations_limit: locationsLimitInput,
    offset: offsetField,
  }),
  inputAliases: AREA_INPUT_ALIASES,
  output: OutputSchema,
  enrichment: SEARCH_ENRICHMENT,
  enrichmentTrailer: SEARCH_ENRICHMENT_TRAILER,
  errors: [
    {
      reason: 'ambiguous_neighbourhood',
      code: JsonRpcErrorCode.ValidationError,
      when: 'an exact neighbourhood request misses and more than one catalog id matches without case',
      recovery: 'Send one of the exact candidate ids named in the error.',
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_area',
      code: JsonRpcErrorCode.ValidationError,
      when: "the area's required fields are missing, or a field it does not use is present",
      recovery:
        "Send lat and lng for area 'point', polygon for 'polygon', location_id for 'location', or force and neighbourhood_id for 'neighbourhood'.",
      severity: 'notice',
    },
    {
      reason: 'month_not_published',
      code: JsonRpcErrorCode.ValidationError,
      when: 'month is after the latest published month',
      recovery:
        "Call ukcrime_list_reference with topic 'availability' for the published months, or omit month to search the latest one.",
      severity: 'notice',
    },
    {
      reason: 'month_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'month is before the 36-month window',
      recovery:
        "data.police.uk serves only the last 36 months; call ukcrime_list_reference with topic 'availability' for the earliest month.",
      severity: 'notice',
    },
    {
      reason: 'unknown_category',
      code: JsonRpcErrorCode.ValidationError,
      when: 'category matches no category slug or name',
      recovery:
        "Call ukcrime_list_reference with topic 'categories' for valid slugs such as 'burglary', or omit category to count outcomes for every crime.",
      severity: 'notice',
    },
    {
      reason: 'unknown_force',
      code: JsonRpcErrorCode.ValidationError,
      when: "force matches no listed force id or name, or more than one, or is 'btp' (British Transport Police has no neighbourhoods)",
      recovery:
        "Call ukcrime_list_reference with topic 'forces' for valid force ids such as 'leicestershire'.",
      severity: 'notice',
    },
    {
      reason: 'unknown_neighbourhood',
      code: JsonRpcErrorCode.NotFound,
      when: 'the exact neighbourhood request and any unique case-insensitive catalog match miss',
      recovery:
        "Call ukcrime_list_reference with topic 'neighbourhoods' and this force for valid ids, or ukcrime_find_neighbourhood with lat and lng.",
      severity: 'notice',
    },
    {
      reason: 'unknown_location',
      code: JsonRpcErrorCode.NotFound,
      when: 'data.police.uk holds no map point with this location_id',
      recovery:
        "Use a location_id from the crime location of an earlier ukcrime_search_outcomes or ukcrime_search_crimes result, or search area 'point' with lat and lng.",
      severity: 'notice',
    },
    {
      reason: 'area_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'the area holds more than 10,000 outcomes, which data.police.uk refuses to answer',
      recovery:
        "Search a smaller area: split the polygon into smaller polygons, or for a neighbourhood call ukcrime_find_neighbourhood with include ['boundary'] and search parts of that polygon with area 'polygon'. The upstream refuses areas holding more than 10,000 outcomes.",
      severity: 'notice',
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
    const cap = Math.min(input.limit, 1200);
    ctx.enrich({
      attribution: ATTRIBUTION,
      data_note: DATA_NOTE,
      truncated: false,
      shown: 0,
      cap,
    });
    const parsed = parseArea(input.area, input);
    if (!parsed.ok) throw ctx.fail('invalid_area', parsed.message);

    const service = getPoliceApiService();
    const budget = service.openBudget();
    const [resolution, category, named] = await Promise.all([
      service.resolveMonth(input.month, ctx, budget),
      input.category === undefined ? undefined : service.findCategory(input.category, ctx, budget),
      checkNamedForce(parsed.spec, service, ctx, budget),
    ]);
    if (resolution.kind === 'not_published') {
      throw ctx.fail('month_not_published', monthFailureMessage(resolution));
    }
    if (resolution.kind === 'out_of_range') {
      throw ctx.fail('month_out_of_range', monthFailureMessage(resolution));
    }
    if (input.category !== undefined && !category) {
      throw ctx.fail('unknown_category', `No crime category matches '${input.category}'.`);
    }
    if (named.kind === 'unknown') throw ctx.fail('unknown_force', named.message);
    const { spec } = named;
    const { month } = resolution;

    const [run, index] = await Promise.all([
      runAreaQuery(
        spec,
        (target) => {
          // No outcome arm is force-wide, so the target is always a place.
          if (target.kind === 'force')
            throw internalError('Outcome searches have no force-wide area.');
          return {
            ...outcomesQuery(target, month),
            ...(spec.kind === 'point' ? { tooLargeHint: POINT_TOO_LARGE } : {}),
          };
        },
        (outcome) => outcome.crime.location?.map_point,
        service,
        ctx,
        budget,
      ),
      publicationIndex(service, ctx, budget, resolution.availability),
    ]);
    if (run.kind === 'unknown_neighbourhood') {
      throw ctx.fail('unknown_neighbourhood', unknownNeighbourhoodMessage(run));
    }
    if (run.kind === 'unknown_location') {
      throw ctx.fail(
        'unknown_location',
        `data.police.uk holds no map point with location_id '${input.location_id}'.`,
      );
    }

    // The outcomes route takes no filter, so category, outcome and street narrow the records locally.
    const filter = category && category.slug !== ALL_CRIME ? category : undefined;
    const inCategory = filter
      ? run.records.filter((outcome) => outcome.crime.category === filter.slug)
      : run.records;
    const street = input.street_name_contains;
    const isOutcome = input.outcome === undefined ? undefined : outcomeMatcher(input.outcome);
    const onStreet = street === undefined ? undefined : streetPredicate(street);
    const matched =
      isOutcome || onStreet
        ? inCategory.filter(
            (outcome) =>
              (!isOutcome || isOutcome(outcome)) && (!onStreet || onStreet(outcome.crime.location)),
          )
        : inCategory;
    const total = matched.length;
    const page = pageOf(matched, input.offset, cap);
    // Detect shared persistent_ids across the full fetched set before local filters and paging.
    const sharedPids = page.rows.some((outcome) => outcome.crime.persistent_id)
      ? sharedPersistentIds(run.records.map((entry) => entry.crime))
      : undefined;
    const outcomes =
      !sharedPids || sharedPids.size === 0
        ? [...page.rows]
        : page.rows.map((outcome) =>
            outcome.crime.persistent_id &&
            sharedPids.has(outcome.crime.persistent_id.trim().toLowerCase())
              ? { ...outcome, crime: { ...outcome.crime, persistent_id_shared: true as const } }
              : outcome,
          );
    ctx.enrich({ truncated: page.nextOffset !== undefined, shown: page.rows.length });

    const notes: string[] = [];
    if (resolution.defaulted) notes.push(monthDefaultedNote(month));
    const partial = partialLocateNote(run);
    const publication = searchPublication(
      'outcomes',
      run.forces,
      [month],
      !!partial,
      new Map(index ? [[month, index]] : []),
      spec.kind,
    );
    notes.push(...publication.notes);
    if (partial) notes.push(partial);
    // Where every force the area falls in publishes no outcomes for the month, its coverage note alone explains a zero.
    const zeroExplained = publication.silent;
    if (total === 0) {
      const outside = outsideCoverageNote(spec, run);
      if (outside) notes.push(outside);
      else if (inCategory.length > 0) {
        // Only outcome or street_name_contains can empty a non-empty category set; the values present are read before them.
        const clauses: string[] = [];
        if (input.outcome !== undefined) {
          clauses.push(presentValuesClause('outcome', inCategory, (outcome) => outcome.code));
        }
        if (street !== undefined) {
          clauses.push(streetNamesPresentClause(inCategory, (outcome) => outcome.crime.location));
        }
        notes.push(noFilterMatchNote('outcomes', clauses));
      } else if (filter && run.records.length > 0) {
        notes.push(
          `Only outcomes for ${inline(filter.name)} crimes were counted; omit category for all.`,
        );
      } else if (!zeroExplained) {
        notes.push(`No outcomes published here for ${month}; try another month or a wider area.`);
      }
    } else if (onStreet) {
      const several = matchedStreetsNote(matched, (outcome) => outcome.crime.location);
      if (several) notes.push(several);
    }
    const locations = locationTally(
      matched,
      (outcome) => outcome.crime.location,
      input.locations_limit,
      notes,
    );
    const paging = pagingNote('outcomes', input.offset, page, total);
    if (paging) notes.push(paging);
    if (notes.length > 0) ctx.enrich.notice(notes.join(' '));

    return {
      month,
      area: areaEcho(spec, run),
      ...(filter ? { category: { slug: filter.slug, name: filter.name } } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      ...(street !== undefined ? { street_name_contains: street } : {}),
      total,
      by_category: breakdown(matched, (outcome) => outcome.crime.category),
      unfiltered_total: run.records.length,
      by_outcome: outcomeCounts(matched),
      by_crime_month: crimeMonthCounts(matched),
      ...locations,
      outcomes,
      ...(page.nextOffset !== undefined ? { next_offset: page.nextOffset } : {}),
    };
  },

  format: (result) => {
    const lines = [`## Police outcomes — ${inline(result.month)}`, '', renderArea(result.area)];
    if (result.category) {
      lines.push(
        `**Crime category:** ${inline(result.category.name)} (${inline(result.category.slug)})`,
      );
    }
    if (result.outcome !== undefined) lines.push(`**Outcome:** "${inline(result.outcome)}"`);
    if (result.street_name_contains !== undefined) {
      lines.push(`**Street name contains:** "${inline(result.street_name_contains)}"`);
    }
    lines.push(
      `**Outcomes matched:** ${result.total} of ${result.unfiltered_total} published for this month`,
    );

    lines.push(...renderBreakdown('By crime category', result.by_category));
    lines.push('', '### By outcome');
    if (result.by_outcome.length === 0) lines.push('', '_None._');
    else {
      lines.push('', '| Outcome | Code | Count |', '|:--|:--|--:|');
      for (const row of result.by_outcome) {
        lines.push(`| ${cell(row.name)} | ${cell(row.code)} | ${row.count} |`);
      }
    }

    lines.push('', '### By month the crime was recorded');
    if (result.by_crime_month.length === 0) lines.push('', '_None._');
    else {
      lines.push('', '| Crime month | Count |', '|:--|--:|');
      for (const row of result.by_crime_month) {
        lines.push(`| ${cell(row.month)} | ${row.count} |`);
      }
    }

    lines.push(...renderLocations('Outcomes', result));
    lines.push('', `### Outcomes on this page (${result.outcomes.length})`);
    if (result.outcomes.length === 0) lines.push('', '_None._');
    else lines.push('');
    for (const [index, outcome] of result.outcomes.entries()) {
      const { crime } = outcome;
      // A blank line closes the previous outcome's quoted crime context.
      if (result.outcomes[index - 1]?.crime.context) lines.push('');
      lines.push(
        `- **${inline(outcome.name)}** (${inline(outcome.code)}) · recorded ${inline(outcome.month)}`,
      );
      const head = [
        inline(crime.category),
        `id ${inline(crime.id)}`,
        `crime month ${inline(crime.month)}`,
      ];
      if (crime.persistent_id) {
        head.push(
          `persistent_id ${inline(crime.persistent_id)}${crime.persistent_id_shared ? ' (shared)' : ''}`,
        );
      }
      lines.push(`  - Crime: ${head.join(' · ')}`);
      if (crime.location) lines.push(`  - Location: ${renderLocation(crime.location)}`);
      if (crime.context) {
        lines.push(
          '  - Context:',
          ...quote(crime.context)
            .split('\n')
            .map((line) => `    ${line}`),
        );
      }
    }

    if (result.next_offset !== undefined) {
      lines.push('', `**Next offset:** ${result.next_offset}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
