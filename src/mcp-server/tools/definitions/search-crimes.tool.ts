/**
 * @fileoverview ukcrime_search_crimes — street-level crimes recorded in one
 * month, or a range of up to 12 months, inside an area (a point's 1-mile
 * radius, a polygon, a snapped location_id, a police neighbourhood) or a
 * force's archived or unplaced crimes: totals by category and latest outcome,
 * the busiest map points, each month's total for a range, and a page. The
 * outcome and street-name filters narrow the counts and the page together.
 * @module mcp-server/tools/definitions/search-crimes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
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
  monthFromField,
  monthSpanLabel,
  NOT_RECORDED,
  neighbourhoodIdField,
  noFilterMatchNote,
  offsetField,
  outsideCoverageNote,
  pageOf,
  pagingNote,
  parseSearchArea,
  partialLocateNote,
  polygonField,
  presentValuesClause,
  rangeEndMonthField,
  rangeStopMessage,
  resolveMonthWindow,
  sharedPersistentIds,
  streetNameContainsField,
  streetNamesPresentClause,
  streetPredicate,
  unknownNeighbourhoodMessage,
} from '@/mcp-server/tools/area-search.js';
import { type Crime, crimeWindow } from '@/mcp-server/tools/crime-window.js';
import { inline, quote } from '@/mcp-server/tools/format-helpers.js';
import { searchPublication } from '@/mcp-server/tools/publication.js';
import {
  AreaEchoSchema,
  breakdownSchema,
  byMonthSchema,
  CRIME_LOCATION_COUNTS,
  LocationSchema,
  locationTally,
  MonthTotalSchema,
  persistentIdSharedField,
  renderArea,
  renderBreakdown,
  renderByMonth,
  renderLocation,
  renderLocations,
  SEARCH_ENRICHMENT,
  SEARCH_ENRICHMENT_TRAILER,
} from '@/mcp-server/tools/search-output.js';
import {
  ATTRIBUTION,
  blankAsUnset,
  categoryInput,
  forceInput,
  limitInput,
  locationsLimitInput,
  outcomeInput,
} from '@/mcp-server/tools/shared-schemas.js';
import { DISORDER } from '@/services/police-api/archive-crimes.js';
import { categoryKey, getPoliceApiService } from '@/services/police-api/police-api-service.js';

const CRIME_AREAS = [
  'point',
  'polygon',
  'location',
  'neighbourhood',
  'force_unplaced',
  'force',
] as const;

const ALL_CRIME = 'all-crime';

const DATA_NOTE =
  "Locations are anonymised map points that each cover at least eight addresses, not where crimes happened. Area searches exclude crimes the force could not place; search area 'force_unplaced' for those. Each crime shows its latest police outcome; court results are not published.";

const ARCHIVE_NOTE =
  'The force archive includes unplaced crimes. Coordinates are anonymised map points covering at least eight addresses, not crime sites. Files omit numeric crime and location IDs and outcome dates. An archived persistent_id may no longer resolve to a history.';

/** The missing-month caveat every all-crime zero line carries: a month at zero can be a month the force skipped. */
const MISSING_MONTH =
  'A force can miss a month the API still lists as published (https://data.police.uk/changelog/)';

/** That caveat as a closing sentence, for the zero lines that suggest no other search. */
const ZERO_MONTH_CAVEAT = `${MISSING_MONTH}, so a month at zero may be missing data rather than no crime.`;

const CrimeSchema = z
  .object({
    id: z.string().describe('data.police.uk crime id.'),
    persistent_id: z
      .string()
      .optional()
      .describe(
        'Id ukcrime_get_crime_outcomes takes. Absent when unpublished, always for anti-social behaviour.',
      ),
    persistent_id_shared: persistentIdSharedField,
    category: z.string().describe('Category slug.'),
    month: z.string().describe('Month recorded, YYYY-MM.'),
    location: LocationSchema.optional().describe('Absent for crimes the force could not place.'),
    outcome: z
      .object({
        name: z.string().describe('Outcome as published.'),
        month: z.string().describe('Month recorded, YYYY-MM.'),
      })
      .optional()
      .describe(
        'Latest police outcome. Absent when unpublished, always for anti-social behaviour.',
      ),
    context: z.string().optional().describe('Force-written extra detail, when any.'),
  })
  .describe('One crime.');

const ArchiveCrimeSchema = CrimeSchema.omit({ id: true })
  .extend({
    district: z.string().describe("Census district from LSOA name, or '(not recorded)'."),
    location: z
      .object({
        street_name: LocationSchema.shape.street_name,
        map_point: LocationSchema.shape.map_point.unwrap().describe('Anonymised archive point.'),
      })
      .optional()
      .describe('Anonymised map point and street, when placed.'),
    outcome: CrimeSchema.shape.outcome
      .unwrap()
      .pick({ name: true })
      .optional()
      .describe('Latest recorded outcome in the archive, when supplied.'),
    persistent_id_shared: persistentIdSharedField.describe(
      'True when multiple archive rows across the fetched months share this persistent_id.',
    ),
  })
  .strict()
  .describe('One row from a whole-force archive file, without API ids or an outcome date.');

const OutputSchema = z.object({
  month_from: z
    .string()
    .optional()
    .describe(
      'First month of the range searched, YYYY-MM; present only when month_from was given.',
    ),
  month: z.string().describe('The month searched, or the last month of the range, YYYY-MM.'),
  area: AreaEchoSchema,
  district: z
    .string()
    .optional()
    .describe('District filter as sent, only for whole-force crime searches.'),
  by_district: breakdownSchema(
    'Matched crimes by census district. Only for whole-force crime searches.',
  )
    .optional()
    .describe('Counts by census district for whole-force crime searches.'),
  category: z
    .object({
      slug: z.string().describe('Category slug searched; all-crime means every category.'),
      name: z.string().describe('Category display name.'),
    })
    .describe('The crime category searched.'),
  outcome: z
    .string()
    .optional()
    .describe('The outcome value as sent; present only when it was given.'),
  street_name_contains: z
    .string()
    .optional()
    .describe('The street_name_contains value as sent; present only when it was given.'),
  total: z
    .number()
    .describe(
      'Crimes matched in the area over the month or range: of the category searched, then of outcome and street_name_contains when given.',
    ),
  unfiltered_total: z
    .number()
    .optional()
    .describe(
      'Crimes in the category before district, outcome and street_name_contains filters. Present when any of these was given.',
    ),
  force_published: z
    .boolean()
    .optional()
    .describe(
      'Whether every named or located force published a crime file for every searched month. A point checks its centre and four cardinal edges. False for any missing file, absent when unknown. A file may still be incomplete.',
    ),
  by_month: byMonthSchema(
    MonthTotalSchema.extend({
      force_published: z
        .boolean()
        .optional()
        .describe(
          'Whether every force found published a crime file for this month. Absent when unknown.',
        ),
    }),
    'Crimes matched in each month of the range, oldest first, after outcome and street_name_contains; their totals sum to total. Present only when month_from was given.',
  ),
  by_category: breakdownSchema('Matched crimes by category slug, most first.'),
  by_outcome: breakdownSchema(
    "Matched crimes by latest police outcome name, most first — the values outcome matches; anti-social behaviour is always '(not recorded)'.",
  ),
  ...CRIME_LOCATION_COUNTS,
  crimes: z
    .array(
      z
        .union([CrimeSchema, ArchiveCrimeSchema])
        .describe('An API crime or a whole-force archive row.'),
    )
    .describe(
      'This page of matched crimes, oldest month first. Within a month, archive rows retain file order and API rows sort by category, location_id and id.',
    ),
  next_offset: z
    .number()
    .optional()
    .describe('Pass as offset for the next page; absent on the last page.'),
});

/** A crime's latest outcome name, as `by_outcome` counts it; undefined when none is published. */
const latestOutcome = (crime: Crime): string | undefined => crime.outcome?.name;

const districtOf = (crime: Crime) => ('district' in crime ? crime.district : undefined);

/**
 * The crimes whose latest outcome name — `(not recorded)` for none — folds by
 * `categoryKey` to `outcomeKey`, and whose location `onStreet` accepts; each
 * test applies only when given.
 */
function matchCrimes(
  crimes: readonly Crime[],
  outcomeKey: string | undefined,
  onStreet: ((location: Crime['location']) => boolean) | undefined,
  district: string | undefined,
): readonly Crime[] {
  if (outcomeKey === undefined && !onStreet && district === undefined) return crimes;
  return crimes.filter(
    (crime) =>
      (district === undefined || (districtOf(crime) ?? NOT_RECORDED).toLowerCase() === district) &&
      (outcomeKey === undefined ||
        categoryKey(latestOutcome(crime) ?? NOT_RECORDED) === outcomeKey) &&
      (!onStreet || onStreet(crime.location)),
  );
}

export const searchCrimesTool = tool('ukcrime_search_crimes', {
  title: 'Search UK Street-Level Crimes',
  description:
    "Search street-level crimes recorded in one month, or with month_from a range of up to 12 months, inside an area — a point with a 1-mile radius, a polygon, a snapped location_id from an earlier result, or a police neighbourhood — or across a whole force with counts by district (area 'force', from 2010-12). To list only the crimes a force could not place on the map, choose area 'force_unplaced'. Returns the total, counts by category and by latest police outcome, the busiest map points, each month's total for a range, and a page of crimes, each with the persistent_id that ukcrime_get_crime_outcomes takes when it has one. outcome (a latest police outcome name, as by_outcome shows it) and street_name_contains narrow the counts and the page together. For the police outcomes data.police.uk published for a month, whenever the crime was recorded, use ukcrime_search_outcomes. Locations are anonymised map points, not crime sites. data.police.uk can refuse an area holding more than about 10,000 crimes, whatever the category — then search smaller polygons.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    area: z
      .enum(CRIME_AREAS)
      .describe(
        "Area to search: 'point' (lat and lng; a 1-mile radius), 'polygon' (polygon), 'location' (location_id), 'neighbourhood' (force and neighbourhood_id), 'force' (force alone, including unplaced crimes), or 'force_unplaced' (force alone: the crimes that force could not place on the map; they have no location, so street_name_contains is rejected with it). An area field the chosen area does not use is rejected.",
      ),
    lat: latField,
    lng: lngField,
    polygon: polygonField,
    location_id: locationIdField,
    force: forceInput.describe(
      "Force id such as 'leicestershire', or its name such as 'Leicestershire Police' (ukcrime_list_reference topic 'forces' lists both); case-insensitive, spaces, underscores, hyphens and Unicode dashes match each other, '&' matches 'and', and a trailing 'Police', 'Police Service' or 'Constabulary' is optional. For area 'neighbourhood' (with neighbourhood_id) and 'force' or 'force_unplaced' (alone), where 'btp' (British Transport Police) is also accepted.",
    ),
    district: blankAsUnset(z.string().max(100).optional()).describe(
      "Only for area 'force'. Match a whole census district from by_district, ignoring case. Use '(not recorded)' for missing LSOA names. A miss lists the districts present.",
    ),
    neighbourhood_id: neighbourhoodIdField,
    month: rangeEndMonthField,
    month_from: monthFromField,
    category: categoryInput.describe(
      "Crime category slug such as 'burglary', or its display name such as 'Violence and sexual offences'; case-insensitive, and runs of whitespace, underscores, slashes, hyphens and Unicode dashes match each other ('vehicle_crime' finds 'vehicle-crime'). Omitted: every category (all-crime). ukcrime_list_reference topic 'categories' lists current categories. Force archives also accept 'public-disorder-weapons' for Public disorder and weapons before 2013-05.",
    ),
    outcome: outcomeInput.describe(
      "Latest police outcome to keep, matched whole against the names by_outcome shows, such as 'Offender given a caution', or '(not recorded)' for crimes with none (anti-social behaviour never has one) — ignoring case, with runs of whitespace, underscores, slashes, hyphens and Unicode dashes read alike. Crime records carry no outcome code, so a code such as 'cautioned' matches nothing; ukcrime_search_outcomes takes codes. Narrows the counts and the page together; a value nothing matches returns zero, and the notice lists the names present.",
    ),
    street_name_contains: streetNameContainsField,
    limit: limitInput(25).describe(
      'Requested crimes on this page, 1–10,000; applied cap is 2,000. A formatted row typically costs about 280 bytes of text. Default 25.',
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
      when: "the area's required fields are missing, a field it does not use is present, or street_name_contains is sent with area 'force_unplaced'",
      recovery:
        "Send lat and lng for area 'point', polygon for 'polygon', location_id for 'location', force and neighbourhood_id for 'neighbourhood', force alone for 'force' (optional district), or force alone for 'force_unplaced', whose crimes have no location, so street_name_contains cannot apply.",
      severity: 'notice',
    },
    {
      reason: 'month_not_published',
      code: JsonRpcErrorCode.ValidationError,
      when: 'month or month_from is after the latest published month',
      recovery:
        "Call ukcrime_list_reference with topic 'availability' for the published months, or omit month to search the latest one; month_from must be a published month no later than month.",
      severity: 'notice',
    },
    {
      reason: 'month_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'month or month_from predates 2010-12 for a force or the API window for another area',
      recovery:
        "Use area 'force' with a force for crime history from 2010-12. Other areas cover the last 36 months listed by ukcrime_list_reference topic 'availability'.",
      severity: 'notice',
    },
    {
      reason: 'invalid_month_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'month_from is after month, or the range spans more than 12 months',
      recovery:
        'Send a month_from no later than month, making a range of at most 12 months counting both ends; with month omitted, the range ends at the latest published month.',
      severity: 'notice',
    },
    {
      reason: 'unknown_category',
      code: JsonRpcErrorCode.ValidationError,
      when: 'category matches no category slug or name',
      recovery:
        "Call ukcrime_list_reference with topic 'categories' for valid slugs such as 'burglary', or omit category to search all crime.",
      severity: 'notice',
    },
    {
      reason: 'unknown_force',
      code: JsonRpcErrorCode.ValidationError,
      when: "force matches no listed force id or name, or more than one, or is 'btp' on area 'neighbourhood'",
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
        "Use a location_id from the location of an earlier ukcrime_search_crimes result, or search area 'point' with lat and lng.",
      severity: 'notice',
    },
    {
      reason: 'area_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'the area is too large to answer: data.police.uk can refuse one holding more than about 10,000 crimes',
      recovery:
        "Search a smaller area: split the polygon into smaller polygons, or for a neighbourhood call ukcrime_find_neighbourhood with include ['boundary'] and search parts of that polygon with area 'polygon'. The limit of about 10,000 crimes counts every category, so a narrower category does not help.",
      severity: 'notice',
      thrownBy: 'service',
    },
    {
      reason: 'range_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: "the range's months hold more records than one call keeps for a range",
      recovery:
        'Shorten the range or search a smaller area; each month alone, or a shorter range, may still fit.',
      severity: 'notice',
    },
    {
      reason: 'range_incomplete',
      code: JsonRpcErrorCode.Timeout,
      when: 'the months of the range could not all be fetched within the time one call allows',
      recovery:
        'Call again with the same input — the months already fetched are cached, so the repeat fetches only the rest — or shorten the range or search a smaller area.',
      retryable: true,
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'data.police.uk or its archive is unavailable or returned an unreadable file',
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
    const cap = Math.min(input.limit, 2000);
    ctx.enrich({
      attribution: ATTRIBUTION,
      data_note: input.area === 'force' ? ARCHIVE_NOTE : DATA_NOTE,
      truncated: false,
      shown: 0,
      cap,
    });
    const parsed = parseSearchArea(input.area, input);
    if (!parsed.ok) throw ctx.fail('invalid_area', parsed.message);
    const archive = input.area === 'force';
    if (!archive && input.district !== undefined)
      throw ctx.fail(
        'invalid_area',
        "Only area 'force' accepts district. Remove district or supply a force and use that area.",
      );

    const service = getPoliceApiService();
    const budget = service.openBudget();
    const [window, category, named] = await Promise.all([
      resolveMonthWindow(
        input.month,
        input.month_from,
        service,
        ctx,
        budget,
        archive ? 'archive' : 'api',
      ),
      archive &&
      input.category &&
      [categoryKey(DISORDER.name), DISORDER.slug].includes(categoryKey(input.category))
        ? DISORDER
        : service.findCategory(input.category ?? ALL_CRIME, ctx, budget),
      checkNamedForce(parsed.spec, service, ctx, budget),
    ]);
    if (window.kind !== 'ok') throw ctx.fail(window.kind, window.message);
    if (!category) {
      throw ctx.fail('unknown_category', `No crime category matches '${input.category}'.`);
    }
    if (named.kind === 'unknown') throw ctx.fail('unknown_force', named.message);
    const { spec } = named;
    const { month } = window;
    const ranged = window.from !== undefined;
    const span = monthSpanLabel(window);

    const { run, indexes } = await crimeWindow(spec, window, category.slug, service, ctx, budget);
    if (run.kind === 'range_incomplete' || run.kind === 'range_too_large') {
      throw ctx.fail(run.kind, rangeStopMessage(run, window));
    }
    if (run.kind === 'unknown_neighbourhood') {
      throw ctx.fail('unknown_neighbourhood', unknownNeighbourhoodMessage(run));
    }
    if (run.kind === 'unknown_location') {
      throw ctx.fail(
        'unknown_location',
        `data.police.uk holds no map point with location_id '${input.location_id}'.`,
      );
    }

    const narrowed = category.slug !== ALL_CRIME;
    const outcomeKey = input.outcome === undefined ? undefined : categoryKey(input.outcome);
    const street = input.street_name_contains;
    const onStreet = street === undefined ? undefined : streetPredicate(street);
    const district = input.district?.toLowerCase();
    const filtered = district !== undefined || outcomeKey !== undefined || onStreet !== undefined;
    const byMonth = run.months.map(({ month: recorded, records }) => {
      // Location lookups and archive files always return every category.
      const inCategory =
        (spec.kind === 'location' || archive) && narrowed
          ? records.filter((crime) => crime.category === category.slug)
          : records;
      return {
        month: recorded,
        inCategory,
        matched: matchCrimes(inCategory, outcomeKey, onStreet, district),
      };
    });
    const inCategory = byMonth.flatMap((entry) => entry.inCategory);
    const matched = byMonth.flatMap((entry) => entry.matched);
    const total = matched.length;
    const page = pageOf(matched, input.offset, cap);
    // Detect shared persistent_ids across every fetched month before local filters and paging.
    const sharedPids = page.rows.some((crime) => crime.persistent_id)
      ? sharedPersistentIds(run.months.flatMap((entry) => entry.records))
      : undefined;
    const crimes = page.rows.map((crime) => {
      const row = 'id' in crime ? crime : { ...crime, district: crime.district ?? NOT_RECORDED };
      return crime.persistent_id && sharedPids?.has(crime.persistent_id.trim().toLowerCase())
        ? { ...row, persistent_id_shared: true as const }
        : row;
    });
    ctx.enrich({ truncated: page.nextOffset !== undefined, shown: page.rows.length });

    const notes: string[] = [];
    if (window.defaulted) notes.push(monthDefaultedNote(month, window.from));
    const partial = partialLocateNote(run);
    const publication = searchPublication(
      'crime',
      run.forces,
      window.months,
      !!partial,
      indexes,
      spec.kind,
    );
    notes.push(...publication.notes);
    if (archive) {
      notes.push(
        'Districts use census area names, which can retain former districts and include places outside the force area. Missing LSOA names count as (not recorded).',
      );
      if (window.months.some((date) => date < '2013-05'))
        notes.push(
          'Before 2013-05 there were fewer, broader crime categories. A zero or change can reflect classification.',
        );
      const sparse = run.months.filter(
        ({ records }) =>
          records.length && records.every((row) => !row.persistent_id && !row.outcome),
      );
      if (sparse.length)
        notes.push(
          `No crime IDs or outcomes appear in the force files for ${sparse.map((entry) => entry.month).join(', ')}.`,
        );
    }
    if (partial) notes.push(partial);
    /**
     * A range's month at zero can be a month the force skipped. Under a narrowed category real
     * zeros are common, so they go unflagged; outcome and street_name_contains filter locally, so a
     * month is flagged only when the area itself returned nothing for it, never for a filter's zero.
     */
    const zeroMonths =
      !narrowed && inCategory.length > 0
        ? byMonth
            .filter(
              (entry) =>
                entry.inCategory.length === 0 && !publication.silentMonths.has(entry.month),
            )
            .map((entry) => entry.month)
        : [];
    if (zeroMonths.length > 0) {
      const months = zeroMonths.join(', ');
      notes.push(
        `${spec.kind === 'force_unplaced' ? `This force recorded no crimes without a location in ${months}.` : `Nothing recorded here in ${months}.`} ${ZERO_MONTH_CAVEAT}`,
      );
    }
    if (total === 0) {
      if (filtered && inCategory.length > 0) {
        // Present values are read after category, before outcome and street_name_contains.
        const clauses: string[] = [];
        if (district !== undefined)
          clauses.push(
            `districts present: ${breakdown(inCategory, districtOf)
              .map((row) => inline(row.value))
              .join(', ')}`,
          );
        if (outcomeKey !== undefined) {
          clauses.push(presentValuesClause('outcome', inCategory, latestOutcome));
        }
        if (onStreet) clauses.push(streetNamesPresentClause(inCategory, (crime) => crime.location));
        notes.push(noFilterMatchNote('crimes', clauses));
      } else if (narrowed || !publication.silent || outsideCoverageNote(spec, run)) {
        // Where every force the area falls in publishes no crime data in every month searched, its coverage note alone explains the zero.
        notes.push(
          outsideCoverageNote(spec, run) ??
            (narrowed
              ? `Only ${inline(category.name)} was searched; omit category to search all crime.`
              : archive
                ? `The force files contain no crimes for ${span}.`
                : spec.kind === 'force_unplaced'
                  ? `This force recorded no crimes without a location in ${span}; the other areas cover the crimes it placed. ${ZERO_MONTH_CAVEAT}`
                  : `Nothing recorded here in ${span}. ${MISSING_MONTH}; try another month, a wider area, or area 'force_unplaced' for crimes the force could not place.`),
        );
      }
    } else if (onStreet) {
      const several = matchedStreetsNote(matched, (crime) => crime.location);
      if (several) notes.push(several);
    }
    const locations =
      spec.kind === 'force_unplaced'
        ? {}
        : locationTally(matched, (crime) => crime.location, input.locations_limit, notes);
    const paging = pagingNote('crimes', input.offset, page, total);
    if (paging) notes.push(paging);
    if (notes.length > 0) ctx.enrich.notice(notes.join(' '));

    return {
      ...(ranged ? { month_from: window.from } : {}),
      month,
      area: areaEcho(spec, run),
      category: { slug: category.slug, name: category.name },
      ...(input.district !== undefined ? { district: input.district } : {}),
      ...(archive ? { by_district: breakdown(matched, districtOf) } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      ...(street !== undefined ? { street_name_contains: street } : {}),
      total,
      ...(filtered ? { unfiltered_total: inCategory.length } : {}),
      ...(publication.published === undefined ? {} : { force_published: publication.published }),
      ...(ranged
        ? {
            by_month: byMonth.map((entry) => {
              const published = publication.flags.get(entry.month);
              return {
                month: entry.month,
                total: entry.matched.length,
                ...(published === undefined ? {} : { force_published: published }),
              };
            }),
          }
        : {}),
      by_category: breakdown(matched, (crime) => crime.category),
      by_outcome: breakdown(matched, latestOutcome),
      ...locations,
      crimes,
      ...(page.nextOffset !== undefined ? { next_offset: page.nextOffset } : {}),
    };
  },

  format: (result) => {
    const span = monthSpanLabel({ month: result.month, from: result.month_from });
    const lines = [
      `## Street-level crimes — ${inline(span)}`,
      '',
      renderArea(result.area),
      ...(result.district === undefined ? [] : [`**District:** ${inline(result.district)}`]),
      `**Category:** ${inline(result.category.name)} (${inline(result.category.slug)})`,
      ...(result.outcome === undefined ? [] : [`**Outcome:** "${inline(result.outcome)}"`]),
      ...(result.street_name_contains === undefined
        ? []
        : [`**Street name contains:** "${inline(result.street_name_contains)}"`]),
      `**Crimes matched:** ${result.total}${result.unfiltered_total === undefined ? '' : ` of ${result.unfiltered_total}`}`,
      ...(result.force_published === undefined
        ? []
        : [
            `**Every force found published crime files for ${span}:** ${result.force_published ? 'yes' : 'no'}`,
          ]),
      ...(result.by_month ? renderByMonth('Crimes', result.by_month) : []),
      ...renderBreakdown('By category', result.by_category),
      ...renderBreakdown('By latest police outcome', result.by_outcome),
      ...(result.by_district ? renderBreakdown('By district', result.by_district) : []),
    ];

    lines.push(...renderLocations('Crimes', result));

    lines.push('', `### Crimes on this page (${result.crimes.length})`);
    if (result.crimes.length === 0) lines.push('', '_None._');
    else lines.push('');
    for (const [index, crime] of result.crimes.entries()) {
      // A blank line closes the previous crime's quoted context.
      if (result.crimes[index - 1]?.context) lines.push('');
      const head = [
        `**${inline(crime.category)}**`,
        'id' in crime ? `id ${inline(crime.id)}` : `district ${inline(crime.district)}`,
        inline(crime.month),
      ];
      if (crime.persistent_id) {
        head.push(
          `persistent_id ${inline(crime.persistent_id)}${crime.persistent_id_shared ? ' (shared)' : ''}`,
        );
      }
      lines.push(`- ${head.join(' · ')}`);
      if (crime.location) {
        const location = crime.location;
        lines.push(
          `  - Location: ${'location_id' in location ? renderLocation(location) : `${inline(location.street_name)} · anonymised map point ${location.map_point.latitude}, ${location.map_point.longitude}`}`,
        );
      }
      if (crime.outcome) {
        lines.push(
          `  - Latest outcome: ${inline(crime.outcome.name)}${'month' in crime.outcome ? ` (${inline(crime.outcome.month)})` : ''}`,
        );
      }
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
