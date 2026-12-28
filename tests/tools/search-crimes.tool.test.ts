/**
 * @fileoverview ukcrime_search_crimes through `runToolContract` (the production
 * parse of output extended with enrichment): every area arm, the category and
 * month inputs, paging and `next_offset`, every zero-hit notice, every declared
 * error reason, the enrichment fields on the zero-result page and the under-cap
 * page and their write order, upstream failure classes, blank form values, and
 * `format()` carrying the same data as `structuredContent` with upstream text
 * kept inert.
 * @module tests/tools/search-crimes.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { ATTRIBUTION } from '@/mcp-server/tools/shared-schemas.js';
import { crimesQuery } from '@/services/police-api/area.js';
import { coverageNotes } from '@/services/police-api/known-gaps.js';
import { initPoliceApiService } from '@/services/police-api/police-api-service.js';
import {
  boundaryBody,
  crimeRecord,
  crimesBody,
  hang,
  htmlBadRequest,
  htmlOk,
  jsonOk,
  lastUpdatedBody,
  locateBody,
  locateBy,
  manyCrimes,
  overloaded,
  perMonth,
  plainNotFound,
  type Responder,
  rateLimited,
  STRADDLE_RING,
  STRADDLE_SAMPLES,
  sequence,
  sparseCrimeRecord,
  status,
  streamOfBytes,
  streetCrimesBody,
  streetDatesBody,
  unplacedCrimesBody,
  wireLocation,
} from '../fixtures/police-api-upstream.js';
import { quoteRunOns } from '../fixtures/quote-run-ons.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';
import {
  BRISTOL_BURGLARY_TRIPLE_PID,
  BRISTOL_SHOPLIFTING_SHARED_PID,
  BRISTOL_SHOPLIFTING_UNIQUE_PID,
  bristolBurglaryTripleBody,
  bristolShopliftingPairBody,
} from '../fixtures/shared-persistent-ids.js';

type Input = z.input<typeof searchCrimesTool.input>;
type Output = z.output<typeof searchCrimesTool.output> & {
  attribution: string;
  cap: number;
  data_note: string;
  notice?: string;
  shown: number;
  truncated: boolean;
};
type Result = Awaited<ReturnType<typeof runToolContract>>;

const call = (input: Input) => settle(runToolContract(searchCrimesTool, input));
const callRaw = (input: unknown) => settle(runToolContract(searchCrimesTool, input as Input));

const data = (result: Result) => {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
  const out = result.structuredContent as unknown as Output;
  if (!out.crimes.every((crime) => 'id' in crime)) throw new Error('API crime missing its id');
  return { ...out, crimes: out.crimes };
};

const text = (result: Result) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

const errorOf = (result: Result) => {
  expect(result.isError).toBe(true);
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

const LAT = 52.63;
const LNG = -1.13;
const POINT = { area: 'point', lat: LAT, lng: LNG } as const;
const RING = [
  { lat: 52.63, lng: -1.14 },
  { lat: 52.63, lng: -1.12 },
  { lat: 52.64, lng: -1.12 },
  { lat: 52.64, lng: -1.14 },
];
const MONTH_NOTE = 'No month given; searched 2026-08, the latest published month.';
const ZERO_GENERIC =
  "Nothing recorded here in 2026-08. A force can miss a month the API still lists as published (https://data.police.uk/changelog/); try another month, a wider area, or area 'force_unplaced' for crimes the force could not place.";
/** The caveat a zero count over months closes with; the range zero-month line carries the same. */
const ZERO_CAVEAT =
  'A force can miss a month the API still lists as published (https://data.police.uk/changelog/), so a month at zero may be missing data rather than no crime.';

describe('ukcrime_search_crimes', () => {
  const h = useToolHarness();

  /** Routes the point arm: the area body and the locate answer. */
  const pointRoutes = (body: unknown = crimesBody(), category = 'all-crime') => {
    h.upstream.route('GET', `/crimes-street/${category}`, jsonOk(body));
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
  };

  describe('area point', () => {
    it('returns the total, breakdowns, busiest map points and a sorted page, located and with the month defaulted', async () => {
      pointRoutes();
      const result = await call({ ...POINT });
      const out = data(result);
      expect(out.month).toBe('2026-08');
      expect(out.area).toEqual({
        type: 'point',
        lat: LAT,
        lng: LNG,
        located_force: 'leicestershire',
        located_neighbourhood: 'NX01',
      });
      expect(out.category).toEqual({ slug: 'all-crime', name: 'All crime' });
      expect(out.total).toBe(7);
      expect(out.by_category).toEqual([
        { value: 'burglary', count: 3 },
        { value: 'anti-social-behaviour', count: 2 },
        { value: 'vehicle-crime', count: 1 },
        { value: 'violent-crime', count: 1 },
      ]);
      expect(out.by_outcome).toEqual([
        { value: 'Under investigation', count: 4 },
        { value: '(not recorded)', count: 2 },
        { value: 'Unable to prosecute suspect', count: 1 },
      ]);
      expect(out.top_locations).toEqual([
        {
          location_id: '1000001',
          street_name: 'On or near Example Street',
          count: 5,
          map_point: { latitude: 52.63, longitude: -1.13 },
        },
        {
          location_id: '1000002',
          street_name: 'On or near Example Road',
          count: 1,
          map_point: { latitude: 52.631, longitude: -1.131 },
        },
        {
          location_id: '1000003',
          street_name: 'On or near Example Close',
          count: 1,
          map_point: { latitude: 52.632, longitude: -1.132 },
        },
      ]);
      expect(out.crimes.map((crime) => crime.id)).toEqual([
        '100000050',
        '100000051',
        '100000030',
        '100000032',
        '100000031',
        '100000060',
        '100000040',
      ]);
      expect(out.next_offset).toBeUndefined();
      expect(out.notice).toBe(MONTH_NOTE);
    });

    it('shapes each crime: persistent_id only when present, outcome only when present, context verbatim', async () => {
      pointRoutes();
      const { crimes } = data(await call({ ...POINT }));
      const asb = crimes.find((crime) => crime.id === '100000050');
      expect(asb).toEqual({
        id: '100000050',
        category: 'anti-social-behaviour',
        month: '2026-08',
        location: {
          location_id: '1000001',
          street_name: 'On or near Example Street',
          map_point: { latitude: 52.63, longitude: -1.13 },
        },
      });
      expect(crimes.find((crime) => crime.id === '100000040')).toMatchObject({
        context: 'Line one\r\nLine two',
        persistent_id: 'd'.repeat(64),
        outcome: { name: 'Under investigation', month: '2026-08' },
      });
      expect(crimes.find((crime) => crime.id === '100000060')?.location).toMatchObject({
        type: 'BTP',
        subtype: 'Railway Station',
      });
    });

    it('sends lat and lng at 6 dp with the resolved month, and locates the same point', async () => {
      pointRoutes();
      await call({ area: 'point', lat: 52.123_456_78, lng: -1.5 });
      const [area] = h.upstream.callsTo('/crimes-street/all-crime');
      expect(area?.method).toBe('GET');
      expect(Object.fromEntries(area?.query ?? [])).toEqual({
        lat: '52.123457',
        lng: '-1.500000',
        date: '2026-08',
      });
      expect(h.upstream.callsTo('/locate-neighbourhood')[0]?.query.get('q')).toBe(
        '52.123457,-1.500000',
      );
    });

    it('accepts the coordinates 0, 0 as values', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', plainNotFound);
      const out = data(await call({ area: 'point', lat: 0, lng: 0 }));
      expect(out.area).toEqual({ type: 'point', lat: 0, lng: 0 });
    });

    it.each<[string, Record<string, unknown>]>([
      [
        'latitude/longitude/date',
        { area: 'point', latitude: LAT, longitude: LNG, date: '2026-07' },
      ],
      ['lon', { area: 'point', lat: LAT, lon: LNG, month: '2026-07' }],
      ['long', { area: 'point', lat: LAT, long: LNG, month: '2026-07' }],
    ])('reads the %s aliases', async (_name, input) => {
      pointRoutes();
      const out = data(await callRaw(input));
      expect(out.month).toBe('2026-07');
      expect(out.area).toMatchObject({ type: 'point', lat: LAT, lng: LNG });
      expect(out.notice).toBeUndefined();
      expect(h.upstream.callsTo('/crimes-street/all-crime')[0]?.query.get('date')).toBe('2026-07');
    });

    it('reads poly as polygon', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(await callRaw({ area: 'polygon', poly: RING }));
      expect(out.area).toEqual({
        type: 'polygon',
        vertex_count: 4,
        located_forces: ['leicestershire'],
      });
    });
  });

  describe('area polygon', () => {
    it('POSTs the ring as a form (poly, date), 6 dp, and echoes the vertex count; locates its sample points, and a force with no table facts adds no notes', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const result = await call({ area: 'polygon', polygon: RING, month: '2026-07' });
      const out = data(result);
      expect(out.area).toEqual({
        type: 'polygon',
        vertex_count: 4,
        located_forces: ['leicestershire'],
      });
      expect(out.total).toBe(7);
      expect(out.notice).toBeUndefined();
      const [request] = h.upstream.callsTo('/crimes-street/all-crime');
      expect(request?.method).toBe('POST');
      expect(request?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
      const form = new URLSearchParams(request?.body);
      expect(form.get('poly')).toBe(
        '52.630000,-1.140000:52.630000,-1.120000:52.640000,-1.120000:52.640000,-1.140000',
      );
      expect(form.get('date')).toBe('2026-07');
      // The bounding-box centre, then the N, S and E vertices; the W vertex repeats S.
      expect(
        h.upstream
          .callsTo('/locate-neighbourhood')
          .map((c) => c.query.get('q'))
          .sort(),
      ).toEqual(
        [
          '52.635000,-1.130000',
          '52.640000,-1.120000',
          '52.630000,-1.140000',
          '52.630000,-1.120000',
        ].sort(),
      );
    });

    it('accepts the string form lat,lng:lat,lng:…', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(
        await call({
          area: 'polygon',
          polygon: '52.63,-1.14:52.63,-1.12:52.64,-1.12' as never,
          month: '2026-07',
        }),
      );
      expect(out.area).toEqual({
        type: 'polygon',
        vertex_count: 3,
        located_forces: ['leicestershire'],
      });
    });

    it('accepts a ring of exactly 2,500 vertices', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const ring = Array.from({ length: 2500 }, (_, i) => ({
        lat: 52 + (i % 100) / 1000,
        lng: -1 + Math.floor(i / 100) / 1000,
      }));
      const out = data(await call({ area: 'polygon', polygon: ring, month: '2026-07' }));
      expect(out.area.vertex_count).toBe(2500);
    });
  });

  describe('area location', () => {
    it('reads /crimes-at-location by location_id and month, returning every category when none is given', async () => {
      h.upstream.route('GET', '/crimes-at-location', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(await call({ area: 'location', location_id: '1000001', month: '2026-07' }));
      expect(out.area).toEqual({
        type: 'location',
        location_id: '1000001',
        located_force: 'leicestershire',
        located_neighbourhood: 'NX01',
      });
      expect(out.total).toBe(7);
      expect(out.category).toEqual({ slug: 'all-crime', name: 'All crime' });
      expect(Object.fromEntries(h.upstream.callsTo('/crimes-at-location')[0]?.query ?? [])).toEqual(
        { location_id: '1000001', date: '2026-07' },
      );
      expect(h.upstream.count('/locate-neighbourhood')).toBe(1);
    });

    it('filters a narrowed category locally, because the route takes none', async () => {
      h.upstream.route('GET', '/crimes-at-location', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(
        await call({
          area: 'location',
          location_id: '1000001',
          month: '2026-07',
          category: 'burglary',
        }),
      );
      expect(out.category).toEqual({ slug: 'burglary', name: 'Burglary' });
      expect(out.total).toBe(3);
      expect(out.by_category).toEqual([{ value: 'burglary', count: 3 }]);
      expect(out.crimes.every((crime) => crime.category === 'burglary')).toBe(true);
      expect(h.upstream.callsTo('/crimes-at-location')[0]?.query.has('category')).toBe(false);
    });

    describe('a narrowed category with outcome or street_name_contains (filtered here, after the local category filter)', () => {
      /**
       * Seven crimes over four categories, each category with outcomes and a street
       * of its own: burglary 3 (Under investigation 2, Offender given a caution 1)
       * on Granby Street; shoplifting 2 (Unable to prosecute suspect) on Highcross
       * Street; violent-crime 1 (Awaiting court outcome) on Belgrave Gate;
       * anti-social behaviour 1 (no outcome) on Theatre Lane. The streets differ so
       * the street names a notice lists show which crimes it read.
       */
      const mixedCategories = () => {
        const at = (id: number, street: string) =>
          wireLocation(id, `On or near ${street}`, '52.634400', '-1.131600');
        const outcome = (category: string) => ({ category, date: '2026-07' });
        return [
          crimeRecord({ id: 1, location: at(1_000_201, 'Granby Street') }),
          crimeRecord({ id: 2, location: at(1_000_201, 'Granby Street') }),
          crimeRecord({
            id: 3,
            location: at(1_000_201, 'Granby Street'),
            outcome_status: outcome('Offender given a caution'),
          }),
          ...[4, 5].map((id) =>
            crimeRecord({
              id,
              category: 'shoplifting',
              location: at(1_000_202, 'Highcross Street'),
              outcome_status: outcome('Unable to prosecute suspect'),
            }),
          ),
          crimeRecord({
            id: 6,
            category: 'violent-crime',
            location: at(1_000_203, 'Belgrave Gate'),
            outcome_status: outcome('Awaiting court outcome'),
          }),
          sparseCrimeRecord({ id: 7, location: at(1_000_204, 'Theatre Lane') }),
        ];
      };
      const atLocation = (extra: Record<string, unknown>) => {
        h.upstream.route('GET', '/crimes-at-location', jsonOk(mixedCategories()));
        h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
        return callRaw({ area: 'location', location_id: '1000201', month: '2026-07', ...extra });
      };

      it("on a zero, lists only the category's outcomes and street names, never another category's", async () => {
        const byOutcome = await atLocation({
          category: 'burglary',
          outcome: 'Unable to prosecute suspect',
        });
        const outcomeNote =
          'No crimes matched the filters; values present for outcome: "Under investigation", "Offender given a caution".';
        expect(data(byOutcome).notice).toBe(outcomeNote);
        expect(text(byOutcome)).toContain(`> ${outcomeNote}`);

        const byStreet = await atLocation({
          category: 'burglary',
          street_name_contains: 'highcross',
        });
        const streetNote = 'No crimes matched the filters; street names present: "Granby Street".';
        expect(data(byStreet).notice).toBe(streetNote);
        expect(text(byStreet)).toContain(`> ${streetNote}`);
      });

      it.each<[string, Record<string, unknown>]>([
        ['outcome', { outcome: 'Under investigation' }],
        ['street_name_contains', { street_name_contains: 'granby' }],
      ])(
        'gives the category fragment, not a values-present sentence, when the category itself has no crimes here (%s)',
        async (_field, filter) => {
          const result = await atLocation({ category: 'drugs', ...filter });
          const out = data(result);
          expect([out.total, out.unfiltered_total]).toEqual([0, 0]);
          const note = 'Only Drugs was searched; omit category to search all crime.';
          expect(out.notice).toBe(note);
          expect(text(result)).toContain(`> ${note}`);
        },
      );

      it('counts unfiltered_total over the category only, with hits and at zero, on both surfaces', async () => {
        const hits = await atLocation({ category: 'burglary', outcome: 'Under investigation' });
        expect([data(hits).total, data(hits).unfiltered_total]).toEqual([2, 3]);
        expect(text(hits)).toContain('**Crimes matched:** 2 of 3\n');

        const onStreet = await atLocation({ category: 'burglary', street_name_contains: 'granby' });
        expect([data(onStreet).total, data(onStreet).unfiltered_total]).toEqual([3, 3]);
        expect(text(onStreet)).toContain('**Crimes matched:** 3 of 3\n');

        const zero = await atLocation({ category: 'shoplifting', outcome: 'cautioned' });
        expect([data(zero).total, data(zero).unfiltered_total]).toEqual([0, 2]);
        expect(text(zero)).toContain('**Crimes matched:** 0 of 2\n');
      });
    });

    it('fails unknown_location (NotFound) when the id is not held', async () => {
      h.upstream.route('GET', '/crimes-at-location', plainNotFound);
      const error = errorOf(await call({ area: 'location', location_id: '999', month: '2026-07' }));
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('unknown_location');
      expect(error.message).toBe("data.police.uk holds no map point with location_id '999'.");
      expect(error.data.recovery?.hint).toContain('location_id from the location of an earlier');
    });
  });

  describe('area neighbourhood', () => {
    const NEIGHBOURHOOD = {
      area: 'neighbourhood',
      force: 'leicestershire',
      neighbourhood_id: 'NX01',
      month: '2026-07',
    } as const;

    it('reads the boundary, POSTs it as the polygon, and echoes the force, id and boundary size', async () => {
      h.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      const out = data(await call({ ...NEIGHBOURHOOD }));
      expect(out.area).toEqual({
        type: 'neighbourhood',
        force: 'leicestershire',
        neighbourhood_id: 'NX01',
        vertex_count: 5,
      });
      expect(out.total).toBe(7);
      expect(
        h.upstream.calls
          .filter(
            (c) =>
              c.path !== '/crimes-street-dates' &&
              c.path !== '/forces' &&
              c.path !== '/crime-categories',
          )
          .map((c) => `${c.method} ${c.path}`),
      ).toEqual(['GET /leicestershire/NX01/boundary', 'POST /crimes-street/all-crime']);
      expect(h.upstream.count('/locate-neighbourhood')).toBe(0);
    });

    it('fails unknown_neighbourhood (NotFound) on a boundary 404, before any crime request', async () => {
      h.upstream.route('GET', '/leicestershire/neighbourhoods', jsonOk([]));
      h.upstream.route('GET', '/leicestershire/zz99/boundary', plainNotFound);
      const error = errorOf(await call({ ...NEIGHBOURHOOD, neighbourhood_id: 'zz99' }));
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.data.reason).toBe('unknown_neighbourhood');
      expect(error.message).toBe("Force 'leicestershire' has no neighbourhood 'zz99'.");
      expect(error.data.recovery?.hint).toContain("topic 'neighbourhoods'");
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(0);
    });

    it('takes a display name, reading the boundary by the matched id and echoing that id on both surfaces', async () => {
      h.upstream.route('GET', '/devon-and-cornwall/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      const result = await call({ ...NEIGHBOURHOOD, force: 'Devon & Cornwall Police' });
      const out = data(result);
      expect(out.area).toEqual({
        type: 'neighbourhood',
        force: 'devon-and-cornwall',
        neighbourhood_id: 'NX01',
        vertex_count: 5,
      });
      expect(
        h.upstream.calls
          .filter((c) => c.path !== '/crimes-street-dates' && c.path !== '/crime-categories')
          .map((c) => `${c.method} ${c.path}`),
      ).toEqual([
        'GET /forces',
        'GET /devon-and-cornwall/NX01/boundary',
        'POST /crimes-street/all-crime',
      ]);
      expect(text(result)).toContain('force devon-and-cornwall · neighbourhood_id NX01');
      expect(JSON.stringify(result)).not.toContain('cornwall-police');
    });

    it('names the matched id, not the display name sent, when the neighbourhood is unknown', async () => {
      h.upstream.route('GET', '/metropolitan/neighbourhoods', jsonOk([]));
      h.upstream.route('GET', '/metropolitan/zz99/boundary', plainNotFound);
      const error = errorOf(
        await call({ ...NEIGHBOURHOOD, force: 'Metropolitan Police', neighbourhood_id: 'zz99' }),
      );
      expect(error.data.reason).toBe('unknown_neighbourhood');
      expect(error.message).toBe("Force 'metropolitan' has no neighbourhood 'zz99'.");
    });

    it('refuses British Transport Police here with the btp message, before reading a boundary', async () => {
      const error = errorOf(await call({ ...NEIGHBOURHOOD, force: 'British Transport Police' }));
      expect(error.data.reason).toBe('unknown_force');
      expect(error.message).toBe('British Transport Police has no neighbourhoods.');
      expect(h.upstream.calls.some((c) => c.path.endsWith('/boundary'))).toBe(false);
    });

    it('path-encodes an id with a space (a Northern Ireland neighbourhood)', async () => {
      h.upstream.route('GET', '/northern-ireland/Belfast%20City/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(
        await call({
          ...NEIGHBOURHOOD,
          force: 'northern-ireland',
          neighbourhood_id: 'Belfast City',
        }),
      );
      expect(out.area.neighbourhood_id).toBe('Belfast City');
    });

    it('trims the id but keeps its case', async () => {
      h.upstream.route('GET', '/leicestershire/Nx01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(await call({ ...NEIGHBOURHOOD, neighbourhood_id: '  Nx01  ' }));
      expect(out.area.neighbourhood_id).toBe('Nx01');
    });

    it.each<[string, string, string]>([
      [
        'avon-and-somerset',
        'locations',
        'Avon and Somerset Constabulary sends some crimes each month without coordinates (since 2015-10), so area searches there undercount its crimes and their outcomes',
      ],
      ['greater-manchester', 'crime', 'Greater Manchester Police publishes no crime data'],
      [
        'northern-ireland',
        'crime',
        "Northern Ireland crimes carry the placeholder outcome 'Under investigation'",
      ],
    ])(
      'adds the %s coverage notes (%s), dated, ahead of any other fragment',
      async (force, _aspect, fragment) => {
        h.upstream.route('GET', `/${force}/NX01/boundary`, jsonOk(boundaryBody()));
        h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
        h.upstream.route('GET', '/forces', jsonOk([{ id: force, name: force }]));
        const out = data(await call({ ...NEIGHBOURHOOD, force }));
        expect(out.notice).toContain(fragment);
        expect(out.notice).toContain('(data.police.uk known issues, verified 2026-12-27)');
        expect(out.notice).toBe(
          coverageNotes(force, ['crime', 'locations', 'asb'], ['2026-07']).join(' '),
        );
      },
    );

    it('keeps notes for a force with no table facts off the notice entirely', async () => {
      h.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      expect(data(await call({ ...NEIGHBOURHOOD })).notice).toBeUndefined();
    });
  });

  describe('area force_unplaced', () => {
    const UNPLACED = { area: 'force_unplaced', force: 'leicestershire', month: '2026-07' } as const;

    it('reads /crimes-no-location with category, force and date; echoes the force; lists no busiest points', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      const result = await call({ ...UNPLACED });
      const out = data(result);
      expect(out.area).toEqual({ type: 'force_unplaced', force: 'leicestershire' });
      expect(out.total).toBe(3);
      expect(out).not.toHaveProperty('top_locations');
      expect(out).not.toHaveProperty('locations_total');
      expect(text(result)).not.toContain('Busiest anonymised map points');
      expect(out.crimes.every((crime) => crime.location === undefined)).toBe(true);
      expect(Object.fromEntries(h.upstream.callsTo('/crimes-no-location')[0]?.query ?? [])).toEqual(
        {
          category: 'all-crime',
          force: 'leicestershire',
          date: '2026-07',
        },
      );
      expect(out.crimes.map((crime) => crime.id)).toEqual(['100000070', '100000071', '100000072']);
      expect(out.crimes.find((crime) => crime.id === '100000070')).not.toHaveProperty('outcome');
    });

    it('sends a narrowed category as a parameter, not a path segment', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      await call({ ...UNPLACED, category: 'Drugs' });
      expect(h.upstream.callsTo('/crimes-no-location')[0]?.query.get('category')).toBe('drugs');
    });

    it('accepts btp, without reading the force list for it, and notes the missing ASB data (not locations)', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      const out = data(await call({ ...UNPLACED, force: 'btp' }));
      expect(out.area.force).toBe('btp');
      expect(out.notice).toBe(
        [
          'btp has not published crime data for 2026-07 in the police archive.',
          ...coverageNotes('btp', ['asb'], ['2026-07']),
        ].join(' '),
      );
      expect(out.notice).toContain(
        'British Transport Police supplies no anti-social behaviour data',
      );
      expect(out.notice).not.toContain('outcome data');
    });

    it('omits the locations note on this arm, where unplaced crimes are the result', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      h.upstream.route('GET', '/forces', jsonOk([{ id: 'avon-and-somerset', name: 'Avon' }]));
      const out = data(await call({ ...UNPLACED, force: 'avon-and-somerset' }));
      expect(out.notice).toBeUndefined();
    });

    it('lets the gap note explain an empty list for a force that publishes no crime data, without pointing at crimes it placed', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
      h.upstream.route(
        'GET',
        '/forces',
        jsonOk([{ id: 'greater-manchester', name: 'Greater Manchester Police' }]),
      );
      const out = data(await call({ ...UNPLACED, force: 'greater-manchester' }));
      expect(out.total).toBe(0);
      expect(out.notice).toBe(
        coverageNotes('greater-manchester', ['crime', 'asb'], ['2026-07']).join(' '),
      );
      expect(out.notice).toContain('Greater Manchester Police publishes no crime data');
      expect(out.notice).not.toContain('the crimes it placed');
    });

    it('says the force recorded none when the list is empty, with the missing-month caveat, on both surfaces', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
      const result = await call({ ...UNPLACED });
      const out = data(result);
      expect(out.total).toBe(0);
      expect(out.notice).toBe(
        `This force recorded no crimes without a location in 2026-07; the other areas cover the crimes it placed. ${ZERO_CAVEAT}`,
      );
      expect(text(result)).toContain(`> ${out.notice}`);
    });

    it('keeps the narrowed-category fragment ahead of the unplaced one when both could apply', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
      const out = data(await call({ ...UNPLACED, category: 'burglary' }));
      expect(out.notice).toBe('Only Burglary was searched; omit category to search all crime.');
    });

    it('rejects an unknown force', async () => {
      const error = errorOf(await call({ ...UNPLACED, force: 'atlantis' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('unknown_force');
      expect(error.message).toBe("No police force 'atlantis'.");
      expect(h.upstream.count('/crimes-no-location')).toBe(0);
    });

    it.each([
      ['Leicestershire Police', 'leicestershire'],
      ['Police Service of Northern Ireland', 'northern-ireland'],
      ['British Transport Police', 'btp'],
    ])(
      'takes the display name %j, sending force=%s and echoing it on both surfaces',
      async (name, id) => {
        h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
        const result = await call({ ...UNPLACED, force: name });
        expect(data(result).area).toEqual({ type: 'force_unplaced', force: id });
        expect(text(result)).toContain(`**Area:** force_unplaced · force ${id}`);
        expect(
          Object.fromEntries(h.upstream.callsTo('/crimes-no-location')[0]?.query ?? []),
        ).toEqual({ category: 'all-crime', force: id, date: '2026-07' });
      },
    );

    it('fails unknown_force with the declared recovery for a name that matches no force', async () => {
      const result = await call({ ...UNPLACED, force: 'Atlantis Police' });
      const error = errorOf(result);
      expect(error.data.reason).toBe('unknown_force');
      expect(error.message).toBe("No police force 'atlantis-police'.");
      expect(text(result)).toContain(
        "Recovery: Call ukcrime_list_reference with topic 'forces' for valid force ids such as 'leicestershire'.",
      );
      expect(h.upstream.count('/crimes-no-location')).toBe(0);
    });

    it('fails unknown_force naming both forces when a name matches two, sending nothing', async () => {
      h.upstream.route(
        'GET',
        '/forces',
        jsonOk([
          { id: 'northshire', name: 'Southshire Police' },
          { id: 'southshire', name: 'Southshire Constabulary' },
        ]),
      );
      const error = errorOf(await call({ ...UNPLACED, force: 'Southshire Police' }));
      expect(error.data.reason).toBe('unknown_force');
      expect(error.message).toBe(
        "'southshire-police' matches more than one police force: 'northshire', 'southshire'; send one of their ids.",
      );
      expect(h.upstream.count('/crimes-no-location')).toBe(0);
    });

    it('requires a force for the archive arm and keeps the unplaced route separate', async () => {
      const error = errorOf(await call({ area: 'force' }));
      expect(error.data.reason).toBe('invalid_area');
      expect(error.message).toContain('needs force');
      expect(h.upstream.count('/crimes-no-location')).toBe(0);
    });
  });

  describe('category', () => {
    it.each<[string, string, string, string]>([
      ['a slug', 'burglary', 'burglary', 'Burglary'],
      ['a mixed-case slug', 'BuRgLaRy', 'burglary', 'Burglary'],
      [
        'a display name',
        'Violence and sexual offences',
        'violent-crime',
        'Violence and sexual offences',
      ],
      [
        'a display name with runs of spaces',
        '  violence   AND  sexual offences ',
        'violent-crime',
        'Violence and sexual offences',
      ],
      ['the explicit all-crime slug', 'all-crime', 'all-crime', 'All crime'],
      ['the all-crime display name', 'ALL CRIME', 'all-crime', 'All crime'],
      ['a slug with underscores', 'vehicle_crime', 'vehicle-crime', 'Vehicle crime'],
      [
        'a slug with spaces',
        'anti social behaviour',
        'anti-social-behaviour',
        'Anti-social behaviour',
      ],
      [
        'a display name with hyphens',
        'violence-and-sexual-offences',
        'violent-crime',
        'Violence and sexual offences',
      ],
    ])('matches %s', async (_name, input, slug, name) => {
      pointRoutes(crimesBody(), slug);
      const out = data(await call({ ...POINT, category: input, month: '2026-07' }));
      expect(out.category).toEqual({ slug, name });
      expect(h.upstream.count(`/crimes-street/${slug}`)).toBe(1);
    });

    it('sends the slug the display name resolved to as the path segment', async () => {
      pointRoutes(crimesBody(), 'theft-from-the-person');
      await call({ ...POINT, category: 'Theft from the person', month: '2026-07' });
      expect(h.upstream.count('/crimes-street/theft-from-the-person')).toBe(1);
    });

    it('fails unknown_category for a name the vocabulary does not hold, before any area request', async () => {
      const error = errorOf(await call({ ...POINT, category: 'arson', month: '2026-07' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('unknown_category');
      expect(error.message).toBe("No crime category matches 'arson'.");
      expect(error.data.recovery?.hint).toContain("topic 'categories'");
      expect(h.upstream.count('/crimes-street/arson')).toBe(0);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(0);
    });

    it('echoes the category as the user typed it in the failure message, trimmed and lower-cased by the schema', async () => {
      const error = errorOf(await call({ ...POINT, category: '  ARSON  ', month: '2026-07' }));
      expect(error.message).toBe("No crime category matches 'arson'.");
    });

    it('reads a category list that the upstream changed (the cached vocabulary decides)', async () => {
      h.upstream.route(
        'GET',
        '/crime-categories',
        jsonOk([
          { url: 'all-crime', name: 'All crime' },
          { url: 'new-thing', name: 'New thing' },
        ]),
      );
      pointRoutes(crimesBody(), 'new-thing');
      const out = data(await call({ ...POINT, category: 'New Thing', month: '2026-07' }));
      expect(out.category).toEqual({ slug: 'new-thing', name: 'New thing' });
    });
  });

  describe('month', () => {
    it('uses a given month and writes no month fragment', async () => {
      pointRoutes();
      const out = data(await call({ ...POINT, month: '2025-01' }));
      expect(out.month).toBe('2025-01');
      expect(out.notice).toBeUndefined();
    });

    it.each(['2023-09', '2026-08'])('accepts the window edge %s', async (month) => {
      pointRoutes();
      expect(data(await call({ ...POINT, month })).month).toBe(month);
    });

    it('fails month_not_published for a month after the latest, re-checking last-updated once', async () => {
      const error = errorOf(await call({ ...POINT, month: '2026-09' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('month_not_published');
      expect(error.message).toBe(
        '2026-09 is not published yet; the latest published month is 2026-08.',
      );
      expect(error.data.recovery?.hint).toContain("topic 'availability'");
      expect(h.upstream.count('/crime-last-updated')).toBe(1);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(0);
    });

    it('searches a month that publication has caught up to since the cached window', async () => {
      h.upstream.route(
        'GET',
        '/crimes-street-dates',
        sequence(jsonOk(streetDatesBody()), jsonOk(streetDatesBody({ to: '2026-09' }))),
      );
      h.upstream.route('GET', '/crime-last-updated', jsonOk(lastUpdatedBody('2026-09-01')));
      pointRoutes();
      const out = data(await call({ ...POINT, month: '2026-09' }));
      expect(out.month).toBe('2026-09');
    });

    it('fails month_out_of_range for a month before the window', async () => {
      const error = errorOf(await call({ ...POINT, month: '2023-08' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('month_out_of_range');
      expect(error.message).toBe(
        "2023-08 is before 2023-09, the earliest month the API serves. For force-wide crime history from 2010-12, use ukcrime_search_crimes with area 'force'.",
      );
      expect(error.data.recovery?.hint).toContain('last 36 months');
    });

    it('reports the month before an unknown category or force (declared order of checks)', async () => {
      expect(
        errorOf(await call({ ...POINT, month: '2026-09', category: 'arson' })).data.reason,
      ).toBe('month_not_published');
      expect(
        errorOf(await call({ area: 'force_unplaced', force: 'atlantis', month: '2023-08' })).data
          .reason,
      ).toBe('month_out_of_range');
    });

    it('reports an unknown category before an unknown force', async () => {
      expect(
        errorOf(await call({ area: 'force_unplaced', force: 'atlantis', category: 'arson' })).data
          .reason,
      ).toBe('unknown_category');
    });

    it('reports invalid_area before any month or reference work', async () => {
      const error = errorOf(await call({ area: 'point', lat: LAT, month: '2026-09' }));
      expect(error.data.reason).toBe('invalid_area');
      expect(h.upstream.calls).toHaveLength(0);
    });
  });

  describe('paging', () => {
    it('slices the sorted records, with next_offset and the range fragment after the month fragment', async () => {
      pointRoutes();
      const result = await call({ ...POINT, limit: 3 });
      const out = data(result);
      expect(out.total).toBe(7);
      expect(out.crimes.map((crime) => crime.id)).toEqual(['100000050', '100000051', '100000030']);
      expect(out.next_offset).toBe(3);
      expect(out.truncated).toBe(true);
      expect(out.shown).toBe(3);
      expect(out.cap).toBe(3);
      expect(out.notice).toBe(`${MONTH_NOTE} Showing 1–3 of 7; call again with offset 3 for more.`);
      expect(text(result)).toContain('**Next offset:** 3');
    });

    it('walks every crime once by following next_offset, reading the upstream once', async () => {
      pointRoutes();
      const seen: string[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const out = data(await call({ ...POINT, limit: 3, offset }));
        seen.push(...out.crimes.map((crime) => crime.id));
        expect(out.total).toBe(7);
        offset = out.next_offset;
      }
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });

    it('returns the last partial page with no next_offset, no truncation and no range fragment', async () => {
      pointRoutes();
      const out = data(await call({ ...POINT, limit: 3, offset: 6, month: '2026-07' }));
      expect(out.crimes).toHaveLength(1);
      expect(out.next_offset).toBeUndefined();
      expect(out.truncated).toBe(false);
      expect(out.shown).toBe(1);
      expect(out.notice).toBeUndefined();
    });

    it.each([7, 8, 500])(
      'says an offset of %i is past the last of 7 crimes, with an empty page',
      async (offset) => {
        pointRoutes();
        const result = await call({ ...POINT, offset, month: '2026-07' });
        const out = data(result);
        expect(out.crimes).toEqual([]);
        expect(out.shown).toBe(0);
        expect(out.truncated).toBe(false);
        expect(out.next_offset).toBeUndefined();
        expect(out.total).toBe(7);
        expect(out.notice).toBe(
          `offset ${offset} is past the last of 7 crimes; omit offset to start from the first.`,
        );
        expect(text(result)).toContain('### Crimes on this page (0)');
      },
    );

    it.each([2000, 2001, 10000])(
      'applies limit %d as cap 2000 and pages a large area, with full-match breakdowns',
      async (limit) => {
        pointRoutes(manyCrimes(2500));
        const result = await call({ ...POINT, limit, month: '2026-07' });
        const out = data(result);
        expect(out.total).toBe(2500);
        expect(out.crimes).toHaveLength(2000);
        expect(out.next_offset).toBe(2000);
        expect(out.cap).toBe(2000);
        expect(out.by_category.reduce((sum, row) => sum + row.count, 0)).toBe(2500);
        expect(out.locations_total).toBe(25);
        expect(out.top_locations).toHaveLength(10);
        expect(out.top_locations?.every((spot) => spot.count === 100)).toBe(true);
        expect(out.notice).toContain(
          'Showing 1–2000 of 2500; call again with offset 2000 for more.',
        );
        expect(text(result)).toContain('**Next offset:** 2000');
        expect(text(result)).toContain('10 of 25');
        const last = await call({ ...POINT, limit, month: '2026-07', offset: 2000 });
        expect(data(last)).toMatchObject({ shown: 500, truncated: false, locations_total: 25 });
        expect(text(last)).toContain('**Page limit:** 2000');
      },
    );

    it('uses a default page of 25', async () => {
      pointRoutes(manyCrimes(120));
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.crimes).toHaveLength(25);
      expect(out.cap).toBe(25);
      expect(out.next_offset).toBe(25);
    });

    it.each<[string, Record<string, unknown>]>([
      ['limit 0', { limit: 0 }],
      ['limit 10001', { limit: 10001 }],
      ['a fractional limit', { limit: 1.5 }],
      ['a non-numeric string limit', { limit: 'five' }],
      ['a negative offset', { offset: -1 }],
      ['a fractional offset', { offset: 0.5 }],
    ])('rejects %s as invalid_arguments, before any request', async (_name, extra) => {
      const error = errorOf(await callRaw({ ...POINT, ...extra }));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(h.upstream.calls).toHaveLength(0);
    });

    it('repairs a numeric string limit before paging', async () => {
      pointRoutes(manyCrimes(10));
      const out = data(await callRaw({ ...POINT, month: '2026-07', limit: '5' }));
      expect(out.crimes).toHaveLength(5);
      expect(out.cap).toBe(5);
      expect(out.next_offset).toBe(5);
    });

    it('caps points independently of rows and discloses the applied limit on both surfaces', async () => {
      pointRoutes(manyCrimes(4001, 4001));
      const result = await call({
        ...POINT,
        month: '2026-07',
        limit: 10000,
        locations_limit: 5000,
      });
      const out = data(result);
      expect(out).toMatchObject({ cap: 2000, shown: 2000, truncated: true, locations_total: 4001 });
      expect(out.top_locations).toHaveLength(4000);
      expect(out.notice).toContain('locations_limit');
      expect(out.notice).toContain('4000 of 4001');
      expect(text(result)).toContain('4000 of 4001');
      expect(text(result)).toContain('2003999');
      expect(text(result)).not.toContain('2004000');
    });

    it('defaults to 10 map points, most crimes first, then by id', async () => {
      const body = Array.from({ length: 12 }, (_, i) =>
        crimeRecord({
          id: 300_000 + i,
          location: wireLocation(5_000_000 + i, `On or near Street ${i}`),
        }),
      );
      body.push(
        crimeRecord({ id: 300_100, location: wireLocation(5_000_011, 'On or near Street 11') }),
      );
      pointRoutes(body);
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.top_locations).toHaveLength(10);
      expect(out.top_locations?.[0]).toMatchObject({ location_id: '5000011', count: 2 });
      expect(out.top_locations?.[1]).toMatchObject({ location_id: '5000000' });
      expect(out.top_locations?.at(-1)).toMatchObject({ location_id: '5000008' });
    });

    it('orders map points of equal count by id length first', async () => {
      pointRoutes([
        crimeRecord({ id: 1, location: wireLocation(1_000_000) }),
        crimeRecord({ id: 2, location: wireLocation(999) }),
      ]);
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.top_locations).toMatchObject([{ location_id: '999' }, { location_id: '1000000' }]);
    });

    it('lists a map point with no usable coordinates without a map_point', async () => {
      pointRoutes([
        crimeRecord({
          id: 1,
          location: wireLocation(1_000_001, 'On or near Zero', '0.000000', '0.000000'),
        }),
      ]);
      const result = await call({ ...POINT, month: '2026-07' });
      const out = data(result);
      expect(out.top_locations).toEqual([
        { location_id: '1000001', street_name: 'On or near Zero', count: 1 },
      ]);
      expect(text(result)).toContain('| 1000001 | On or near Zero | 1 | — |');
    });

    it('counts a record that carries no location in the total but not in top_locations', async () => {
      pointRoutes([crimeRecord({ id: 1 }), crimeRecord({ id: 2, location: null })]);
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.total).toBe(2);
      expect(out.top_locations).toHaveLength(1);
      expect(out.top_locations?.[0]?.count).toBe(1);
    });
  });

  describe('zero-hit notices', () => {
    it('outside coverage: a point whose locate answered 404', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', plainNotFound);
      const out = data(await call({ ...POINT }));
      expect(out.total).toBe(0);
      expect(out.area).toEqual({ type: 'point', lat: LAT, lng: LNG });
      expect(out.notice).toBe(
        `${MONTH_NOTE} This point is outside data.police.uk coverage (England, Wales and Northern Ireland; Scotland only through British Transport Police); check that lat and lng are not swapped.`,
      );
    });

    it('does not claim outside coverage when the point has hits', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', plainNotFound);
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.total).toBe(7);
      expect(out.notice).toBeUndefined();
    });

    it('generic: a located point with nothing recorded', async () => {
      pointRoutes([]);
      const out = data(await call({ ...POINT }));
      expect(out.notice).toBe(`${MONTH_NOTE} ${ZERO_GENERIC}`);
    });

    it('generic when the locate failed (no located force, no outside-coverage claim)', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', status(500));
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.area).toEqual({ type: 'point', lat: LAT, lng: LNG });
      expect(out.notice).toContain(ZERO_GENERIC.replace('2026-08', '2026-07'));
      expect(out.notice).toContain('Coverage could not be checked');
    });

    it('polygon outside the coverage box', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(
        await call({
          area: 'polygon',
          polygon: [
            { lat: 48.85, lng: 2.35 },
            { lat: 48.86, lng: 2.36 },
            { lat: 48.84, lng: 2.34 },
          ],
          month: '2026-07',
        }),
      );
      expect(out.notice).toBe(
        'This polygon lies outside data.police.uk coverage; each vertex is {lat, lng}, so check the two were not swapped.',
      );
    });

    it('polygon with swapped coordinates reads as outside coverage', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(
        await call({
          area: 'polygon',
          polygon: RING.map(({ lat, lng }) => ({ lat: lng, lng: lat })),
          month: '2026-07',
        }),
      );
      expect(out.notice).toContain('This polygon lies outside data.police.uk coverage');
    });

    it('polygon inside the box is generic', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(await call({ area: 'polygon', polygon: RING, month: '2026-07' }));
      expect(out.area.located_forces).toEqual(['leicestershire']);
      expect(out.notice).toBe(ZERO_GENERIC.replace('2026-08', '2026-07'));
    });

    it('narrowed category names the category as published and suggests all crime', async () => {
      pointRoutes([], 'burglary');
      const out = data(await call({ ...POINT, category: 'burglary', month: '2026-07' }));
      expect(out.notice).toBe('Only Burglary was searched; omit category to search all crime.');
    });

    it('narrowed category keeps outside coverage first when the point is outside', async () => {
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', plainNotFound);
      const out = data(await call({ ...POINT, category: 'burglary', month: '2026-07' }));
      expect(out.notice).toContain('outside data.police.uk coverage');
      expect(out.notice).not.toContain('Only Burglary');
    });

    it('keeps CR/LF and markdown in an upstream category name out of the notice', async () => {
      h.upstream.route(
        'GET',
        '/crime-categories',
        jsonOk([
          { url: 'all-crime', name: 'All crime' },
          { url: 'odd', name: 'Odd <b>name\r\nline [x](y)' },
        ]),
      );
      pointRoutes([], 'odd');
      const out = data(await call({ ...POINT, category: 'odd', month: '2026-07' }));
      expect(out.notice).toBe(
        'Only Odd \\<b\\>name line \\[x\\](y) was searched; omit category to search all crime.',
      );
      expect(out.category.name).toBe('Odd <b>name\r\nline [x](y)');
    });

    it('places known-gap notes between the month fragment and the zero-hit fragment', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        jsonOk(locateBody({ force: 'avon-and-somerset' })),
      );
      const out = data(await call({ ...POINT }));
      expect(out.area.located_force).toBe('avon-and-somerset');
      expect(out.notice).toBe(
        [
          MONTH_NOTE,
          ...coverageNotes('avon-and-somerset', ['crime', 'locations', 'asb'], ['2026-08']),
          ZERO_GENERIC,
        ].join(' '),
      );
    });

    it('lets the coverage note alone explain a zero at a point in a force that publishes no crime data', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        jsonOk(locateBody({ force: 'greater-manchester' })),
      );
      const result = await call({ ...POINT });
      const out = data(result);
      expect(out.area.located_force).toBe('greater-manchester');
      expect(out.notice).toBe(
        [
          MONTH_NOTE,
          ...coverageNotes('greater-manchester', ['crime', 'locations', 'asb'], ['2026-08']),
        ].join(' '),
      );
      expect(text(result)).toContain(`> ${out.notice}`);
    });

    it('does the same on the neighbourhood arm of a force that publishes no crime data', async () => {
      h.upstream.route('GET', '/greater-manchester/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(
        await call({
          area: 'neighbourhood',
          force: 'greater-manchester',
          neighbourhood_id: 'NX01',
          month: '2026-07',
        }),
      );
      expect(out.notice).toBe(
        coverageNotes('greater-manchester', ['crime', 'locations', 'asb'], ['2026-07']).join(' '),
      );
    });

    it('keeps the narrowed-category fragment in a force that publishes no crime data', async () => {
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        jsonOk(locateBody({ force: 'greater-manchester' })),
      );
      const out = data(await call({ ...POINT, category: 'burglary', month: '2026-07' }));
      expect(out.notice).toBe(
        [
          ...coverageNotes('greater-manchester', ['crime', 'locations', 'asb'], ['2026-07']),
          'Only Burglary was searched; omit category to search all crime.',
        ].join(' '),
      );
    });

    it('for a located BTP force notes the ASB gap (point arms read crime, locations and asb)', async () => {
      pointRoutes();
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody({ force: 'btp' })));
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.notice).toBe(
        [
          'btp has not published crime data for 2026-07 in the police archive.',
          ...coverageNotes('btp', ['asb'], ['2026-07']),
        ].join(' '),
      );
    });
  });

  describe('coverage facts that start at a month', () => {
    const BTP_UNPLACED = { area: 'force_unplaced', force: 'btp' } as const;
    const BTP_CRIME = 'btp has not published crime data for 2025-02';
    const DERBY_CRIME =
      'derbyshire has not published crime data for 2026-02 in the police archive.';
    const unplacedZero = (span: string) =>
      `This force recorded no crimes without a location in ${span}; the other areas cover the crimes it placed. ${ZERO_CAVEAT}`;
    const zeroHere = (span: string) => ZERO_GENERIC.replace('2026-08', span);

    describe('a named single force (force_unplaced, British Transport Police from 2025-02)', () => {
      it('the month before: no crime-gap note, and the zero line with its caveat on both surfaces', async () => {
        h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
        const result = await call({ ...BTP_UNPLACED, month: '2025-01' });
        const out = data(result);
        expect(out.total).toBe(0);
        expect(out.notice).toBe(
          [...coverageNotes('btp', ['asb'], ['2025-01']), unplacedZero('2025-01')].join(' '),
        );
        expect(out.notice).not.toContain(BTP_CRIME);
        expect(text(result)).toContain(`> ${out.notice}`);
      });

      it('the from-month itself: the dated note explains the zero, with no zero line', async () => {
        h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
        const result = await call({ ...BTP_UNPLACED, month: '2025-02' });
        const out = data(result);
        expect(out.total).toBe(0);
        expect(out.notice).toBe(
          [
            `${BTP_CRIME} in the police archive.`,
            ...coverageNotes('btp', ['asb'], ['2025-02']),
          ].join(' '),
        );
        expect(out.force_published).toBe(false);
        expect(out.notice).toContain(BTP_CRIME);
        expect(out.notice).not.toContain('without a location');
        expect(text(result)).toContain(BTP_CRIME);
      });

      it('a range spanning the from-month: the dated note, and the zero line for the range', async () => {
        h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
        const out = data(await call({ ...BTP_UNPLACED, month_from: '2024-12', month: '2025-03' }));
        expect(out.by_month?.map((row) => row.total)).toEqual([0, 0, 0, 0]);
        expect(out.notice).toBe(
          [
            `${BTP_CRIME}, 2025-03 in the police archive.`,
            ...coverageNotes('btp', ['asb'], ['2025-02']),
            unplacedZero('2024-12–2025-03'),
          ].join(' '),
        );
        expect(out.notice).toContain(BTP_CRIME);
      });

      it('a range wholly after the from-month: the dated note alone', async () => {
        h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
        const out = data(await call({ ...BTP_UNPLACED, month_from: '2025-02', month: '2025-04' }));
        expect(out.notice).toBe(
          [
            `${BTP_CRIME}, 2025-03, 2025-04 in the police archive.`,
            ...coverageNotes('btp', ['asb'], ['2025-02']),
          ].join(' '),
        );
      });
    });

    describe('a located single force (point, synthetic Derbyshire gap in 2026-02)', () => {
      const locatedIn = (body: Responder) => {
        h.upstream.route('GET', '/crimes-street/all-crime', body);
        h.upstream.route(
          'GET',
          '/locate-neighbourhood',
          jsonOk(locateBody({ force: 'derbyshire' })),
        );
      };

      it('the month before: no note, and the generic zero line', async () => {
        locatedIn(jsonOk([]));
        const out = data(await call({ ...POINT, month: '2026-01' }));
        expect(out.area.located_force).toBe('derbyshire');
        expect(out.notice).toBe(zeroHere('2026-01'));
      });

      it('the from-month itself: the dated note alone', async () => {
        locatedIn(jsonOk([]));
        const out = data(await call({ ...POINT, month: '2026-02' }));
        expect(out.notice).toBe(DERBY_CRIME);
        expect(out.notice).toContain(DERBY_CRIME);
      });

      it('a range spanning it with hits before it: the missing file explains the zero', async () => {
        locatedIn(perMonth({ '2026-01': jsonOk([crimeRecord({ month: '2026-01' })]) }));
        const out = data(await call({ ...POINT, month_from: '2026-01', month: '2026-02' }));
        expect(out.total).toBe(1);
        expect(out.notice).toBe([DERBY_CRIME].join(' '));
        expect(out.notice).toContain(DERBY_CRIME);
      });
    });

    describe('a polygon locating more than one force', () => {
      const located = (answers: Record<string, string>) => {
        h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
        h.upstream.route('GET', '/locate-neighbourhood', locateBy(answers));
      };
      const DERBY_GMP = {
        [STRADDLE_SAMPLES.centre]: 'derbyshire',
        [STRADDLE_SAMPLES.north]: 'greater-manchester',
        [STRADDLE_SAMPLES.south]: 'derbyshire',
        [STRADDLE_SAMPLES.east]: 'greater-manchester',
      };
      const STRADDLE = { area: 'polygon', polygon: [...STRADDLE_RING] } as const;
      const notesFor = (force: string, month: string) =>
        coverageNotes(force, ['crime', 'locations', 'asb'], [month]);

      it("the month before: the undated force's note and the generic zero line", async () => {
        located(DERBY_GMP);
        const out = data(await call({ ...STRADDLE, month: '2026-01' }));
        expect(out.area.located_forces).toEqual(['derbyshire', 'greater-manchester']);
        expect(out.notice).toBe(
          [...notesFor('greater-manchester', '2026-01'), zeroHere('2026-01')].join(' '),
        );
        expect(out.notice).not.toContain(DERBY_CRIME);
      });

      it('the from-month itself: both notes, in force-id order, and no zero line', async () => {
        located(DERBY_GMP);
        const out = data(await call({ ...STRADDLE, month: '2026-02' }));
        expect(out.notice).toBe(
          [DERBY_CRIME, ...notesFor('greater-manchester', '2026-02')].join(' '),
        );
        expect(out.notice).toContain(DERBY_CRIME);
        expect(out.notice).not.toContain('Nothing recorded here');
      });

      it('a range spanning it: both notes and the generic zero line for the range', async () => {
        located(DERBY_GMP);
        const out = data(await call({ ...STRADDLE, month_from: '2026-01', month: '2026-02' }));
        expect(out.notice).toBe(
          [
            DERBY_CRIME,
            ...coverageNotes('greater-manchester', ['crime'], ['2026-01', '2026-02']),
            zeroHere('2026-01–2026-02'),
          ].join(' '),
        );
        expect(out.notice).toContain(DERBY_CRIME);
      });

      it('a dated silent force beside one that publishes: its note, and the generic zero line', async () => {
        located({
          ...DERBY_GMP,
          [STRADDLE_SAMPLES.north]: 'leicestershire',
          [STRADDLE_SAMPLES.east]: 'leicestershire',
        });
        const out = data(await call({ ...STRADDLE, month: '2026-02' }));
        expect(out.area.located_forces).toEqual(['derbyshire', 'leicestershire']);
        expect(out.notice).toBe([DERBY_CRIME, zeroHere('2026-02')].join(' '));
        expect(out.notice).toContain(DERBY_CRIME);
      });
    });
  });

  describe('enrichment: the zero-result page and the under-cap page', () => {
    it('zero-result page: attribution, data_note, truncated false, shown 0, cap and the notice', async () => {
      pointRoutes([]);
      const result = await call({ ...POINT, limit: 20 });
      const out = data(result);
      expect(out.attribution).toBe(ATTRIBUTION);
      expect(out.data_note).toMatch(
        /^Locations are anonymised map points that each cover at least eight addresses/,
      );
      expect(out.truncated).toBe(false);
      expect(out.shown).toBe(0);
      expect(out.cap).toBe(20);
      expect(out.notice).toBe(`${MONTH_NOTE} ${ZERO_GENERIC}`);
      expect(out.total).toBe(0);
      expect(out.by_category).toEqual([]);
      expect(out.by_outcome).toEqual([]);
      expect(out.top_locations).toEqual([]);
      expect(out.crimes).toEqual([]);
      const rendered = text(result);
      expect(rendered).toContain('**Attribution:**');
      expect(rendered).toContain('**Data note:**');
      expect(rendered).toContain('**More rows:**');
      expect(rendered).toContain('**Rows shown:**');
      expect(rendered).toContain('**Page limit:**');
    });

    it('under-cap page: shown is the page length, below the cap, with truncated false', async () => {
      pointRoutes();
      const result = await call({ ...POINT, limit: 50, month: '2026-07' });
      const out = data(result);
      expect(out.attribution).toBe(ATTRIBUTION);
      expect(out.data_note).toContain('Area searches exclude crimes the force could not place');
      expect(out.shown).toBe(7);
      expect(out.cap).toBe(50);
      expect(out.shown).toBeLessThan(out.cap);
      expect(out.truncated).toBe(false);
      expect(out.notice).toBeUndefined();
      expect(text(result)).toContain('**Rows shown:** 7');
      expect(text(result)).toContain('**Page limit:** 50');
    });

    it('zero-result page on every other arm still carries the required fields', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/crimes-at-location', jsonOk([]));
      h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
      h.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const inputs: Input[] = [
        { area: 'polygon', polygon: RING, month: '2026-07' },
        { area: 'location', location_id: '1000001', month: '2026-07' },
        { area: 'force_unplaced', force: 'leicestershire', month: '2026-07' },
        {
          area: 'neighbourhood',
          force: 'leicestershire',
          neighbourhood_id: 'NX01',
          month: '2026-07',
        },
      ];
      for (const input of inputs) {
        const out = data(await call(input));
        expect(out.attribution, input.area).toBe(ATTRIBUTION);
        expect(out.data_note, input.area).toBeTruthy();
        expect(out.truncated, input.area).toBe(false);
        expect(out.shown, input.area).toBe(0);
        expect(out.cap, input.area).toBe(25);
        expect(out.notice, input.area).toBeTruthy();
      }
    });

    it('under-cap page on a narrowed category and a short page', async () => {
      h.upstream.route('GET', '/crimes-at-location', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(
        await call({
          area: 'location',
          location_id: '1',
          category: 'vehicle-crime',
          month: '2026-07',
          limit: 5,
        }),
      );
      expect(out.shown).toBe(1);
      expect(out.cap).toBe(5);
      expect(out.truncated).toBe(false);
    });
  });

  describe('enrichment write order (direct handler)', () => {
    const run = async (raw: Input) => {
      const ctx = createMockContext({ errors: searchCrimesTool.errors });
      const input = searchCrimesTool.input.parse(raw);
      const output = await settle(Promise.resolve(searchCrimesTool.handler(input, ctx))).catch(
        (e: unknown) => e,
      );
      return { ctx, output };
    };

    it('writes the five required fields first, then notice last, overwriting truncated and shown in place', async () => {
      pointRoutes();
      const { ctx, output } = await run({ ...POINT, limit: 3 });
      expect(output).toMatchObject({ total: 7, next_offset: 3 });
      const enrichment = getEnrichment(ctx);
      expect(Object.keys(enrichment)).toEqual([
        'attribution',
        'data_note',
        'truncated',
        'shown',
        'cap',
        'notice',
      ]);
      expect(enrichment).toMatchObject({
        truncated: true,
        shown: 3,
        cap: 3,
        attribution: ATTRIBUTION,
      });
    });

    it('writes no notice when there is nothing to say', async () => {
      pointRoutes();
      const { ctx } = await run({ ...POINT, month: '2026-07' });
      expect(Object.keys(getEnrichment(ctx))).toEqual([
        'attribution',
        'data_note',
        'truncated',
        'shown',
        'cap',
      ]);
      expect(getEnrichment(ctx)).toMatchObject({ truncated: false, shown: 7 });
    });

    it('has the five required fields in place before the first thing that can fail', async () => {
      const { ctx, output } = await run({ area: 'point', lat: LAT });
      expect(output).toMatchObject({ data: { reason: 'invalid_area' } });
      expect(getEnrichment(ctx)).toEqual({
        attribution: ATTRIBUTION,
        data_note: expect.any(String),
        truncated: false,
        shown: 0,
        cap: 25,
      });
    });

    it('leaves truncated false and shown 0 when a later step fails', async () => {
      const { ctx, output } = await run({ ...POINT, month: '2026-09' });
      expect(output).toMatchObject({ data: { reason: 'month_not_published' } });
      expect(getEnrichment(ctx)).toMatchObject({ truncated: false, shown: 0, cap: 25 });
      expect(getEnrichment(ctx)).not.toHaveProperty('notice');
    });

    it('logs a quiet warning, not an error, when only the locate fails', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', status(500));
      const { ctx, output } = await run({ ...POINT, month: '2026-07' });
      expect(output).toMatchObject({ total: 7 });
      const log = ctx.log as MockContextLogger;
      expect(log.calls.filter((c) => c.level === 'warning')).toHaveLength(5);
      expect(log.calls.some((c) => c.level === 'error')).toBe(false);
    });
  });

  describe('invalid_area', () => {
    it.each<[string, Record<string, unknown>, string]>([
      [
        'point without lng',
        { area: 'point', lat: LAT },
        "area 'point' needs lat and lng; lng is missing.",
      ],
      [
        'point with nothing',
        { area: 'point' },
        "area 'point' needs lat and lng; lat and lng are missing.",
      ],
      [
        'polygon with nothing',
        { area: 'polygon' },
        "area 'polygon' needs polygon; polygon is missing.",
      ],
      [
        'location with nothing',
        { area: 'location' },
        "area 'location' needs location_id; location_id is missing.",
      ],
      [
        'neighbourhood without an id',
        { area: 'neighbourhood', force: 'leicestershire' },
        "area 'neighbourhood' needs force and neighbourhood_id; neighbourhood_id is missing.",
      ],
      [
        'neighbourhood without a force',
        { area: 'neighbourhood', neighbourhood_id: 'NX01' },
        "area 'neighbourhood' needs force and neighbourhood_id; force is missing.",
      ],
      [
        'force_unplaced without a force',
        { area: 'force_unplaced' },
        "area 'force_unplaced' needs force; force is missing.",
      ],
      [
        'point with a force',
        { area: 'point', lat: LAT, lng: LNG, force: 'leicestershire' },
        "area 'point' does not use force; remove it or choose the area that takes it.",
      ],
      [
        'polygon with coordinates',
        { area: 'polygon', polygon: RING, lat: LAT, lng: LNG },
        "area 'polygon' does not use lat and lng; remove them or choose the area that takes them.",
      ],
      [
        'location with a neighbourhood id',
        { area: 'location', location_id: '1', neighbourhood_id: 'NX01' },
        "area 'location' does not use neighbourhood_id; remove it or choose the area that takes it.",
      ],
      [
        'force_unplaced with a neighbourhood id',
        { area: 'force_unplaced', force: 'leicestershire', neighbourhood_id: 'NX01' },
        "area 'force_unplaced' does not use neighbourhood_id; remove it or choose the area that takes it.",
      ],
    ])('rejects %s', async (_name, input, message) => {
      const error = errorOf(await callRaw(input));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_area');
      expect(error.message).toBe(message);
      expect(error.data.recovery?.hint).toContain("Send lat and lng for area 'point'");
      expect(h.upstream.calls).toHaveLength(0);
    });

    it('rejects a missing and an unknown area as invalid_arguments', async () => {
      expect(errorOf(await callRaw({ lat: LAT, lng: LNG })).data.reason).toBe('invalid_arguments');
      expect(errorOf(await callRaw({ area: 'country' })).data.reason).toBe('invalid_arguments');
    });
  });

  describe('blank values read as unset (form clients)', () => {
    it('accepts empty strings on every optional input the point arm does not use', async () => {
      pointRoutes();
      const out = data(
        await callRaw({
          ...POINT,
          polygon: '',
          location_id: '',
          force: '  ',
          neighbourhood_id: '\t',
          month: '',
          category: '',
        }),
      );
      expect(out.total).toBe(7);
      expect(out.category.slug).toBe('all-crime');
      expect(out.notice).toBe(MONTH_NOTE);
    });

    it('reads null the same way', async () => {
      pointRoutes();
      const out = data(
        await callRaw({
          ...POINT,
          polygon: null,
          location_id: null,
          force: null,
          neighbourhood_id: null,
          month: null,
          category: null,
        }),
      );
      expect(out.total).toBe(7);
    });

    it('reads an empty list for polygon as unset', async () => {
      pointRoutes();
      expect(data(await callRaw({ ...POINT, polygon: [] })).total).toBe(7);
    });

    it('reads blank coordinates as unset on an arm that does not use them', async () => {
      h.upstream.route('GET', '/crimes-at-location', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const out = data(
        await callRaw({
          area: 'location',
          location_id: '1000001',
          lat: '',
          lng: ' ',
          month: '2026-07',
        }),
      );
      expect(out.area).toEqual({
        type: 'location',
        location_id: '1000001',
        located_force: 'leicestershire',
        located_neighbourhood: 'NX01',
      });
    });

    it('treats a blank required field as missing (invalid_area), not as a value', async () => {
      const error = errorOf(await callRaw({ area: 'location', location_id: ' ' }));
      expect(error.data.reason).toBe('invalid_area');
      expect(error.message).toBe("area 'location' needs location_id; location_id is missing.");
      const error2 = errorOf(await callRaw({ area: 'point', lat: '', lng: '' }));
      expect(error2.data.reason).toBe('invalid_area');
    });
  });

  describe('input validation', () => {
    it.each<[string, unknown]>([
      ['a latitude of 91', { ...POINT, lat: 91 }],
      ['a longitude of -181', { ...POINT, lng: -181 }],
      ['a numeric string latitude', { ...POINT, lat: '52.63' }],
      ['a month 2026-13', { ...POINT, month: '2026-13' }],
      ['a month 2026-8', { ...POINT, month: '2026-8' }],
      ['a month with a day', { ...POINT, month: '2026-07-15' }],
      ['a force with a path in it', { area: 'force_unplaced', force: '../forces' }],
      ['a force with digits', { area: 'force_unplaced', force: 'force1' }],
      [
        'a neighbourhood id with a slash',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a/b' },
      ],
      [
        'a neighbourhood id of ..',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: '..' },
      ],
      [
        'a neighbourhood id of .',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: '.' },
      ],
      [
        'a neighbourhood id with ?',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a?b' },
      ],
      [
        'a neighbourhood id with #',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a#b' },
      ],
      [
        'a neighbourhood id with a control character',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a\u0007b' },
      ],
      [
        'a neighbourhood id over 100 characters',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a'.repeat(101) },
      ],
      ['a location_id with letters', { area: 'location', location_id: '12ab' }],
      ['a location_id of 13 digits', { area: 'location', location_id: '1'.repeat(13) }],
      ['a polygon of two vertices', { area: 'polygon', polygon: RING.slice(0, 2) }],
      [
        'a polygon of [lng, lat] pairs',
        {
          area: 'polygon',
          polygon: [
            [-1.14, 52.63],
            [-1.12, 52.63],
            [-1.12, 52.64],
          ],
        },
      ],
      [
        'a polygon with a vertex out of range',
        { area: 'polygon', polygon: [...RING.slice(0, 2), { lat: 95, lng: 0 }] },
      ],
      [
        'a polygon string with a bad vertex',
        { area: 'polygon', polygon: '52.63,-1.14:oops:52.64,-1.12' },
      ],
      [
        'a polygon of 2,501 vertices',
        { area: 'polygon', polygon: Array.from({ length: 2501 }, () => ({ lat: 52, lng: -1 })) },
      ],
      ['a category of 101 characters', { ...POINT, category: 'a'.repeat(101) }],
      ['a non-object input', 'point'],
    ])('rejects %s as invalid_arguments, before any request', async (_name, input) => {
      const error = errorOf(await callRaw(input));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(h.upstream.calls).toHaveLength(0);
    });

    it.each<[string, unknown, string]>([
      [
        'month',
        { ...POINT, month: '2026-7' },
        'month: Expected a month as YYYY-MM, such as 2026-07.',
      ],
      [
        'force',
        { area: 'force_unplaced', force: 'st. albans' },
        "force: Expected a force id or name such as 'leicestershire' or 'Devon & Cornwall Police': letters, with words joined by spaces, hyphens, underscores or '&'.",
      ],
      [
        'location_id',
        { area: 'location', location_id: '12ab' },
        'location_id: Expected 1–12 digits: the location.location_id of an earlier result.',
      ],
      [
        'neighbourhood_id',
        { area: 'neighbourhood', force: 'leicestershire', neighbourhood_id: 'a/b' },
        "neighbourhood_id: Expected a neighbourhood id such as 'NX01' from ukcrime_list_reference topic 'neighbourhoods'; it cannot contain /, \\, ? or #.",
      ],
    ])('names the expected shape of %s rather than its pattern', async (_name, input, line) => {
      const result = await callRaw(input);
      expect(errorOf(result).message).toContain(line);
      expect(text(result)).not.toContain('must match pattern');
    });

    it('normalizes a spoken force name', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
      h.upstream.route(
        'GET',
        '/forces',
        jsonOk([{ id: 'greater-manchester', name: 'Greater Manchester Police' }]),
      );
      const out = data(
        await call({ area: 'force_unplaced', force: ' Greater_Manchester ', month: '2026-07' }),
      );
      expect(out.area.force).toBe('greater-manchester');
    });

    it('cuts a 1000-vertex polygon string at its first bad vertex, so the error carries one issue, not one per vertex', async () => {
      const ring = Array.from({ length: 1000 }, (_, i) => `${95 + i / 1000},-1`).join(':');
      const error = errorOf(await callRaw({ area: 'polygon', polygon: ring }));
      expect(error.data.reason).toBe('invalid_arguments');
      expect((error.data.issues as unknown[]).length).toBeLessThanOrEqual(3);
    });

    it('answers a polygon of coordinate pairs by saying vertices are { lat, lng } objects, with no vertex count', async () => {
      const result = await callRaw({
        area: 'polygon',
        polygon: [
          [52.634, -1.136],
          [52.64, -1.13],
          [52.63, -1.12],
        ],
      });
      const error = errorOf(result);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.message).toContain('polygon.0: Each polygon vertex is a { lat, lng } object');
      expect(text(result)).not.toContain('>=3');
      expect(text(result)).not.toContain('Too small');
      expect(h.upstream.calls).toHaveLength(0);
    });

    it('treats a number where the category text goes as the text it prints as (unknown_category)', async () => {
      const error = errorOf(await callRaw({ ...POINT, category: 5 }));
      expect(error.data.reason).toBe('unknown_category');
      expect(error.message).toBe("No crime category matches '5'.");
    });
  });

  describe('upstream failures on the area query', () => {
    it.each<[string, () => void, number, string | undefined]>([
      [
        'a persistent 500',
        () => h.upstream.route('GET', '/crimes-street/all-crime', status(500)),
        JsonRpcErrorCode.ServiceUnavailable,
        undefined,
      ],
      [
        'a 502',
        () => h.upstream.route('GET', '/crimes-street/all-crime', status(502)),
        JsonRpcErrorCode.ServiceUnavailable,
        undefined,
      ],
      [
        'a 429 with a long Retry-After',
        () => h.upstream.route('GET', '/crimes-street/all-crime', rateLimited('60')),
        JsonRpcErrorCode.RateLimited,
        undefined,
      ],
      [
        'an HTML 200 body',
        () => h.upstream.route('GET', '/crimes-street/all-crime', htmlOk),
        JsonRpcErrorCode.ServiceUnavailable,
        'unreadable_response',
      ],
      [
        'an object where an array was expected',
        () => h.upstream.route('GET', '/crimes-street/all-crime', jsonOk({ crimes: [] })),
        JsonRpcErrorCode.ServiceUnavailable,
        'unexpected_response',
      ],
      [
        'a crime missing its category',
        () =>
          h.upstream.route(
            'GET',
            '/crimes-street/all-crime',
            jsonOk([{ id: 1, month: '2026-08' }]),
          ),
        JsonRpcErrorCode.ServiceUnavailable,
        'unexpected_response',
      ],
      [
        'a crime with a street-less location',
        () =>
          h.upstream.route(
            'GET',
            '/crimes-street/all-crime',
            jsonOk([crimeRecord({ location: { latitude: '1', longitude: '2' } })]),
          ),
        JsonRpcErrorCode.ServiceUnavailable,
        'unexpected_response',
      ],
      [
        'an upstream that never answers',
        () => h.upstream.route('GET', '/crimes-street/all-crime', hang),
        JsonRpcErrorCode.Timeout,
        undefined,
      ],
      [
        'a 400 the server built',
        () => h.upstream.route('GET', '/crimes-street/all-crime', htmlBadRequest),
        JsonRpcErrorCode.InvalidParams,
        undefined,
      ],
      [
        'a 404 on the street route (not a miss there)',
        () => h.upstream.route('GET', '/crimes-street/all-crime', plainNotFound),
        JsonRpcErrorCode.NotFound,
        undefined,
      ],
    ])('surfaces %s as a classified error', async (_name, arrange, code, reason) => {
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      arrange();
      const error = errorOf(await call({ ...POINT, month: '2026-07' }));
      expect(error.code).toBe(code);
      if (reason) expect(error.data.reason).toBe(reason);
    });

    it('names the route, never the upstream body, in an unexpected_response', async () => {
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk({ secret: 'upstream-only-text' }));
      const result = await call({ ...POINT, month: '2026-07' });
      expect(errorOf(result).message).toContain('/crimes-street/all-crime');
      expect(JSON.stringify(result)).not.toContain('upstream-only-text');
    });

    it('fails a month read that fails (reference data) without touching the area route', async () => {
      h.upstream.route('GET', '/crimes-street-dates', status(500));
      expect(errorOf(await call({ ...POINT })).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(0);
    });

    it('fails a category vocabulary read that fails', async () => {
      h.upstream.route('GET', '/crime-categories', status(500));
      expect(errorOf(await call({ ...POINT })).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });

    it('fails a force list read that fails for a force arm', async () => {
      h.upstream.route('GET', '/forces', status(500));
      expect(errorOf(await call({ area: 'force_unplaced', force: 'leicestershire' })).code).toBe(
        JsonRpcErrorCode.ServiceUnavailable,
      );
    });

    it('does not retry a body it could not use as a crime list', async () => {
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk('nope'));
      await call({ ...POINT, month: '2026-07' });
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });
  });

  describe('503 on the area query (area_too_large vs upstream_unavailable)', () => {
    it('point: area_too_large with the point wording as the recovery hint', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', overloaded);
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const error = errorOf(await call({ ...POINT, month: '2026-07' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('area_too_large');
      expect(error.data.recovery?.hint).toBe(
        "A 1-mile circle here holds too many crimes for data.police.uk to answer (it can refuse an area holding more than about 10,000); search area 'polygon' with a smaller ring around the point.",
      );
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
      expect(h.upstream.count('/crime-last-updated')).toBe(1);
    });

    it('states the 10,000-crime refusal as one data.police.uk can make, not one it always makes', () => {
      expect(searchCrimesTool.description).toContain(
        'data.police.uk can refuse an area holding more than about 10,000 crimes',
      );
      expect(searchCrimesTool.description).not.toContain('is refused upstream');
      const entry = searchCrimesTool.errors?.find((e) => e.reason === 'area_too_large');
      expect(entry?.when).toBe(
        'the area is too large to answer: data.police.uk can refuse one holding more than about 10,000 crimes',
      );
      expect(entry?.recovery).not.toContain('cap');
    });

    it.each<[string, Input, string, () => void]>([
      [
        'polygon',
        { area: 'polygon', polygon: RING, month: '2026-07' },
        '/crimes-street/all-crime',
        () => {
          h.upstream.route('POST', '/crimes-street/all-crime', overloaded);
          h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
        },
      ],
      [
        'neighbourhood',
        {
          area: 'neighbourhood',
          force: 'leicestershire',
          neighbourhood_id: 'NX01',
          month: '2026-07',
        },
        '/crimes-street/all-crime',
        () => {
          h.upstream.route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()));
          h.upstream.route('POST', '/crimes-street/all-crime', overloaded);
        },
      ],
    ])('%s: area_too_large with the declared recovery', async (_name, input, _path, arrange) => {
      arrange();
      const error = errorOf(await call(input));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('area_too_large');
      expect(error.data.recovery?.hint).toContain('split the polygon into smaller polygons');
      expect(error.data.recovery?.hint).toContain(
        'The limit of about 10,000 crimes counts every category',
      );
    });

    it('does not read a narrower category as the way out (the limit counts every category)', async () => {
      h.upstream.route('GET', '/crimes-street/burglary', overloaded);
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const error = errorOf(await call({ ...POINT, category: 'burglary', month: '2026-07' }));
      expect(error.data.reason).toBe('area_too_large');
    });

    it.each<[string, () => void]>([
      ['a failing probe', () => h.upstream.route('GET', '/crime-last-updated', status(500))],
      ['a probe 503', () => h.upstream.route('GET', '/crime-last-updated', overloaded)],
      ['a hung probe', () => h.upstream.route('GET', '/crime-last-updated', hang)],
    ])('is upstream_unavailable, retryable, with %s', async (_name, arrange) => {
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      h.upstream.route('GET', '/crimes-street/all-crime', overloaded);
      arrange();
      const error = errorOf(await call({ ...POINT, month: '2026-07' }));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data.reason).toBe('upstream_unavailable');
      expect(error.data.retryable).toBe(true);
      expect(error.data.recovery?.hint).toContain('call this tool again in a few minutes');
    });
  });

  describe('an area answer over the 32 MiB body ceiling', () => {
    const oversized = () => streamOfBytes(64 * 1024 * 1024).respond;

    it('polygon: area_too_large with the declared split-the-area recovery, not retried', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', oversized());
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const result = await call({ area: 'polygon', polygon: RING, month: '2026-07' });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toContain('too large to answer');
      expect(error.data.reason).toBe('area_too_large');
      expect(error.data.recovery?.hint).toContain('split the polygon into smaller polygons');
      expect(text(result)).toContain('split the polygon into smaller polygons');
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
      expect(h.upstream.count('/crime-last-updated')).toBe(0);
    });

    it('point: area_too_large with the point wording as the recovery hint', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', oversized());
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const error = errorOf(await call({ ...POINT, month: '2026-07' }));
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('area_too_large');
      expect(error.data.recovery?.hint).toContain(
        "search area 'polygon' with a smaller ring around the point",
      );
    });
  });

  describe('the locate beside a point search', () => {
    it('degrades to an unlocated echo and still returns the crimes when the locate fails', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', status(500));
      const out = data(await call({ ...POINT, month: '2026-07' }));
      expect(out.total).toBe(7);
      expect(out.area).toEqual({ type: 'point', lat: LAT, lng: LNG });
      expect(out.notice).toContain('Coverage could not be checked');
    });

    it('degrades the same way for a locate body of the wrong shape and for a hung locate', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk({ nope: true }));
      expect(data(await call({ ...POINT, month: '2026-07' })).total).toBe(7);
      h.upstream.route('GET', '/locate-neighbourhood', hang);
      expect(data(await call({ ...POINT, lat: 52.7, month: '2026-07' })).total).toBe(7);
    });

    it('reads a numeric neighbourhood id from the locate as a string', async () => {
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        jsonOk({ force: 'leicestershire', neighbourhood: 4 }),
      );
      expect(data(await call({ ...POINT, month: '2026-07' })).area.located_neighbourhood).toBe('4');
    });

    it('caches the locate across searches of the same point', async () => {
      pointRoutes();
      await call({ ...POINT, month: '2026-07' });
      await call({ ...POINT, month: '2026-06' });
      expect(h.upstream.count('/locate-neighbourhood')).toBe(5);
    });
  });

  describe('forces located for a polygon or a location', () => {
    /** Central Manchester, all inside Greater Manchester Police. */
    const GMP_RING = [
      { lat: 53.49, lng: -2.26 },
      { lat: 53.49, lng: -2.22 },
      { lat: 53.47, lng: -2.22 },
      { lat: 53.47, lng: -2.26 },
    ];
    /** Its sample points: the bounding-box centre, then the N, S and E vertices (W repeats N). */
    const GMP_SAMPLES = [
      '53.480000,-2.240000',
      '53.490000,-2.260000',
      '53.470000,-2.220000',
      '53.490000,-2.220000',
    ];
    const every = (samples: readonly string[], answer: string | Responder) =>
      Object.fromEntries(samples.map((q) => [q, answer]));
    const GMP_NOTES = coverageNotes(
      'greater-manchester',
      ['crime', 'locations', 'asb'],
      ['2026-07'],
    );
    const NI_NOTES = coverageNotes('northern-ireland', ['crime', 'locations', 'asb'], ['2026-07']);
    const ZERO_JULY = ZERO_GENERIC.replace('2026-08', '2026-07');

    it('locates a polygon beside the area query and adds the located force’s coverage notes on both surfaces', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return jsonOk(crimesBody())(request);
      });
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy(every(GMP_SAMPLES, 'greater-manchester')),
      );
      const result = await call({ area: 'polygon', polygon: GMP_RING, month: '2026-07' });
      const out = data(result);
      expect(out.total).toBe(7);
      expect(out.area).toEqual({
        type: 'polygon',
        vertex_count: 4,
        located_forces: ['greater-manchester'],
      });
      expect(out.notice).toBe(GMP_NOTES.join(' '));
      const locates = h.upstream.callsTo('/locate-neighbourhood');
      expect(locates.map((c) => c.query.get('q')).sort()).toEqual([...GMP_SAMPLES].sort());
      const [area] = h.upstream.callsTo('/crimes-street/all-crime');
      const areaAt = area?.at ?? Number.NaN;
      // Beside, neither before nor after: the query goes out with lookups still to send, and every lookup before the query answers 5 s on.
      expect(locates.some((c) => c.at > areaAt)).toBe(true);
      expect(locates.every((c) => c.at < areaAt + 5000)).toBe(true);
      const rendered = text(result);
      expect(rendered).toContain(
        '**Area:** polygon · 4 polygon vertices · located forces greater-manchester',
      );
      expect(rendered).toContain(`> ${out.notice}`);
    });

    it('notes each located force of a straddling polygon in force-id order, and keeps the generic line for a mixed area', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({
          [STRADDLE_SAMPLES.centre]: 'greater-manchester',
          [STRADDLE_SAMPLES.north]: 'northern-ireland',
          [STRADDLE_SAMPLES.south]: 'greater-manchester',
          [STRADDLE_SAMPLES.east]: 'northern-ireland',
        }),
      );
      const out = data(
        await call({ area: 'polygon', polygon: [...STRADDLE_RING], month: '2026-07' }),
      );
      expect(out.area.located_forces).toEqual(['greater-manchester', 'northern-ireland']);
      expect(out.notice).toBe([...GMP_NOTES, ...NI_NOTES, ZERO_JULY].join(' '));
    });

    it('drops the generic retry line for a polygon whose every located force publishes no crime data', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy(every(GMP_SAMPLES, 'greater-manchester')),
      );
      const out = data(await call({ area: 'polygon', polygon: GMP_RING, month: '2026-07' }));
      expect(out.total).toBe(0);
      expect(out.notice).toBe(GMP_NOTES.join(' '));
    });

    it('reads a polygon whose every sample point answered 404 as outside coverage, though its vertices are in the box', async () => {
      // The Highlands: inside the coverage box, outside every force.
      const highlands = [
        { lat: 57.5, lng: -4.3 },
        { lat: 57.5, lng: -4.1 },
        { lat: 57.4, lng: -4.1 },
      ];
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route('GET', '/locate-neighbourhood', plainNotFound);
      const out = data(await call({ area: 'polygon', polygon: highlands, month: '2026-07' }));
      expect(out.area).toEqual({ type: 'polygon', vertex_count: 3 });
      expect(out.notice).toBe(
        'This polygon lies outside data.police.uk coverage; each vertex is {lat, lng}, so check the two were not swapped.',
      );
      expect(h.upstream.count('/locate-neighbourhood')).toBe(4);
    });

    it('skips a sample point whose locate failed and locates the polygon from the rest, logging a warning', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({
          ...every(GMP_SAMPLES, 'greater-manchester'),
          [GMP_SAMPLES[1] as string]: status(500),
        }),
      );
      const out = data(await call({ area: 'polygon', polygon: GMP_RING, month: '2026-07' }));
      expect(out.area.located_forces).toEqual(['greater-manchester']);
      // A failed sample leaves the force set possibly short, so the zero keeps its generic line.
      expect(out.notice).toBe(
        [
          ...GMP_NOTES,
          "The force at 1 of this polygon's 4 sample points could not be looked up, so the forces named here may not be all it falls in; search again to retry the lookup.",
          ZERO_JULY,
        ].join(' '),
      );
      // The direct handler exposes the context's log; one warning for the one failed sample.
      const ctx = createMockContext({ errors: searchCrimesTool.errors });
      const input = searchCrimesTool.input.parse({
        area: 'polygon',
        polygon: GMP_RING,
        month: '2026-06',
      });
      await settle(Promise.resolve(searchCrimesTool.handler(input, ctx)));
      const warnings = (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'warning');
      expect(warnings.map((c) => c.msg)).toEqual([
        'Point lookup failed; searching without the located force',
      ]);
    });

    it('keeps the generic line when a failed sample leaves the rest all 404 (not every point answered 404)', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({ ...every(GMP_SAMPLES, plainNotFound), [GMP_SAMPLES[0] as string]: status(500) }),
      );
      const out = data(await call({ area: 'polygon', polygon: GMP_RING, month: '2026-07' }));
      expect(out.area).not.toHaveProperty('located_forces');
      expect(out.notice).toContain(ZERO_JULY);
      expect(out.notice).toContain('Coverage could not be checked');
    });

    it('says a straddle’s lookups were partial and keeps the generic line when the publishing side failed, on both surfaces', async () => {
      // Greater Manchester (no crime data) to the north answers; the Cheshire side fails.
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({
          [STRADDLE_SAMPLES.centre]: status(500),
          [STRADDLE_SAMPLES.north]: 'greater-manchester',
          [STRADDLE_SAMPLES.south]: status(500),
          [STRADDLE_SAMPLES.east]: 'greater-manchester',
        }),
      );
      const result = await call({ area: 'polygon', polygon: [...STRADDLE_RING], month: '2026-07' });
      const out = data(result);
      expect(out.total).toBe(0);
      expect(out.area.located_forces).toEqual(['greater-manchester']);
      expect(out.notice).toBe(
        [
          ...GMP_NOTES,
          "The force at 2 of this polygon's 4 sample points could not be looked up, so the forces named here may not be all it falls in; search again to retry the lookup.",
          ZERO_JULY,
        ].join(' '),
      );
      expect(text(result)).toContain(`> ${out.notice}`);
    });

    it('sends no locate for a polygon with no vertex in the coverage box', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk([]));
      const out = data(
        await call({
          area: 'polygon',
          polygon: RING.map(({ lat, lng }) => ({ lat: lng, lng: lat })),
          month: '2026-07',
        }),
      );
      expect(out.notice).toContain('This polygon lies outside data.police.uk coverage');
      expect(h.upstream.count('/locate-neighbourhood')).toBe(0);
    });

    it('pages and repeats a located polygon with no further locate or area request', async () => {
      h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy(every(GMP_SAMPLES, 'greater-manchester')),
      );
      const input = { area: 'polygon', polygon: GMP_RING, month: '2026-07', limit: 3 } as const;
      const first = data(await call(input));
      const second = data(await call({ ...input, offset: first.next_offset }));
      const again = data(await call(input));
      expect(second.crimes.map((c) => c.id)).not.toEqual(first.crimes.map((c) => c.id));
      expect(again).toEqual(first);
      expect(second.area).toEqual(first.area);
      expect(h.upstream.count('/locate-neighbourhood')).toBe(4);
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });

    it('answers a polygon the same on a fresh service and on one other areas have primed', async () => {
      const routes = () => {
        h.upstream.route('POST', '/crimes-street/all-crime', jsonOk(crimesBody()));
        h.upstream.route('GET', '/crimes-street/all-crime', jsonOk(crimesBody()));
        h.upstream.route('GET', '/crimes-at-location', jsonOk([crimeRecord()]));
        h.upstream.route(
          'GET',
          '/locate-neighbourhood',
          locateBy({
            [STRADDLE_SAMPLES.centre]: 'greater-manchester',
            [STRADDLE_SAMPLES.north]: 'northern-ireland',
            [STRADDLE_SAMPLES.south]: 'greater-manchester',
            [STRADDLE_SAMPLES.east]: 'northern-ireland',
            ...every(GMP_SAMPLES, 'metropolitan'),
            '52.630000,-1.130000': 'leicestershire',
          }),
        );
      };
      routes();
      const straddle = { area: 'polygon', polygon: [...STRADDLE_RING], month: '2026-07' } as const;
      const fresh = await call(straddle);
      const primedService = initPoliceApiService({
        fetch: h.upstream.fetch,
        now: () => Date.now(),
      });
      try {
        await call({ area: 'polygon', polygon: GMP_RING, month: '2026-07' });
        await call({ ...POINT, month: '2026-07' });
        await call({ area: 'location', location_id: '1000001', month: '2026-07' });
        const primed = await call(straddle);
        expect(primed.structuredContent).toEqual(fresh.structuredContent);
        expect(text(primed)).toBe(text(fresh));
      } finally {
        primedService.dispose();
      }
    });

    it('locates a location by its records’ map point once the area has answered', async () => {
      h.upstream.route('GET', '/crimes-at-location', async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        return jsonOk([crimeRecord({ id: 2 }), crimeRecord({ id: 1 })])(request);
      });
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        jsonOk(locateBody({ force: 'greater-manchester', neighbourhood: 'AC29' })),
      );
      const result = await call({ area: 'location', location_id: '1000001', month: '2026-07' });
      const out = data(result);
      expect(out.area).toEqual({
        type: 'location',
        location_id: '1000001',
        located_force: 'greater-manchester',
        located_neighbourhood: 'AC29',
      });
      expect(out.notice).toBe(GMP_NOTES.join(' '));
      const [area] = h.upstream.callsTo('/crimes-at-location');
      const locates = h.upstream.callsTo('/locate-neighbourhood');
      expect(locates).toHaveLength(1);
      expect(locates[0]?.query.get('q')).toBe('52.630000,-1.130000');
      expect(locates[0]?.at).toBeGreaterThanOrEqual((area?.at ?? 0) + 5000);
      expect(text(result)).toContain(
        '**Area:** location · location_id 1000001 · located force greater-manchester · located neighbourhood AC29',
      );
    });

    it('sends no locate for a location with no records, or whose records carry no map point', async () => {
      h.upstream.route('GET', '/crimes-at-location', jsonOk([]));
      const empty = data(
        await call({ area: 'location', location_id: '1000001', month: '2026-07' }),
      );
      expect(empty.area).toEqual({ type: 'location', location_id: '1000001' });
      expect(empty.notice).toBe(ZERO_JULY);
      h.upstream.route(
        'GET',
        '/crimes-at-location',
        jsonOk([
          crimeRecord({ location: wireLocation(1_000_002, 'On or near Nowhere', '0', '0') }),
        ]),
      );
      const pointless = data(
        await call({ area: 'location', location_id: '1000002', month: '2026-07' }),
      );
      expect(pointless.total).toBe(1);
      expect(pointless.area).toEqual({ type: 'location', location_id: '1000002' });
      expect(h.upstream.count('/locate-neighbourhood')).toBe(0);
    });
  });

  describe('format() matches structuredContent', () => {
    it('renders every crime, breakdown row and busiest map point', async () => {
      pointRoutes();
      const result = await call({ ...POINT });
      const out = data(result);
      const rendered = text(result);
      expect(rendered).toContain('## Street-level crimes — 2026-08');
      expect(rendered).toContain(
        '**Area:** point · lat 52.63 · lng -1.13 · located force leicestershire · located neighbourhood NX01',
      );
      expect(rendered).toContain('**Category:** All crime (all-crime)');
      expect(rendered).toContain('**Crimes matched:** 7');
      for (const row of [...out.by_category, ...out.by_outcome]) {
        expect(rendered).toContain(`| ${row.value} | ${row.count} |`);
      }
      for (const spot of out.top_locations ?? []) {
        if (!('location_id' in spot)) throw new Error('API point missing its id');
        expect(rendered).toContain(
          `| ${spot.location_id} | ${spot.street_name} | ${spot.count} | ${spot.map_point?.latitude}, ${spot.map_point?.longitude} |`,
        );
      }
      for (const crime of out.crimes) {
        expect(rendered).toContain(`id ${crime.id}`);
        if (crime.persistent_id) expect(rendered).toContain(`persistent_id ${crime.persistent_id}`);
        if (crime.location) expect(rendered).toContain(`location_id ${crime.location.location_id}`);
        if (crime.outcome)
          expect(rendered).toContain(
            `Latest outcome: ${crime.outcome.name} (${crime.outcome.month})`,
          );
      }
      expect(rendered).toContain('### Crimes on this page (7)');
      expect(rendered).toContain('anonymised map point 52.63, -1.13');
      expect(rendered).toContain('BTP (station) · Railway Station');
      expect(rendered).toContain(`> ${out.notice}`);
    });

    it('quotes crime context line by line', async () => {
      pointRoutes();
      const rendered = text(await call({ ...POINT }));
      expect(rendered).toContain('  - Context:\n    > Line one\n    > Line two');
    });

    it('ends every quoted context with a blank line, so no server line renders inside it', async () => {
      pointRoutes([1, 2, 3].map((id) => crimeRecord({ id, context: `Context ${id}` })));
      const rendered = text(await call({ ...POINT, limit: 2 }));
      expect(quoteRunOns(rendered)).toEqual([]);
      expect(rendered).toContain('    > Context 1\n\n- **');
      expect(rendered).toContain('    > Context 2\n\n**Next offset:** 2');
    });

    it('renders none markers for an empty result', async () => {
      pointRoutes([]);
      const rendered = text(await call({ ...POINT }));
      expect(rendered).toContain('### By category\n\n_None._');
      expect(rendered).toContain('### By latest police outcome\n\n_None._');
      expect(rendered).toContain('### Busiest anonymised map points\n\n_None._');
      expect(rendered).toContain('### Crimes on this page (0)\n\n_None._');
      expect(rendered).not.toContain('Next offset');
    });

    it('renders the next offset', async () => {
      pointRoutes();
      expect(text(await call({ ...POINT, limit: 2 }))).toContain('**Next offset:** 2');
    });

    it('keeps upstream text verbatim in structuredContent and inert in the markdown', async () => {
      const hostile =
        'On or near Evil\r\n# Injected | cell [x](https://evil.test) <b>\u202Etxt\u2028tail\u0085end';
      pointRoutes([
        crimeRecord({
          id: 1,
          category: 'burglary',
          location: wireLocation(7, hostile),
          outcome_status: { category: 'Out\r\ncome | [y](z)', date: '2026-08' },
          context: 'ctx line\r\n# not a heading\u2029after',
          location_subtype: 'Sub\r\ntype',
        }),
      ]);
      const result = await call({ ...POINT, month: '2026-07' });
      const out = data(result);
      expect(out.crimes[0]?.location?.street_name).toBe(hostile);
      expect(out.crimes[0]?.outcome?.name).toBe('Out\r\ncome | [y](z)');
      expect(out.crimes[0]?.context).toBe('ctx line\r\n# not a heading\u2029after');
      const rendered = text(result);
      expect(rendered).not.toMatch(/[\r\u202E\u2028\u2029\u0085]/);
      expect(rendered.split('\n').some((line) => line.startsWith('# Injected'))).toBe(false);
      expect(rendered.split('\n').some((line) => line.startsWith('# not a heading'))).toBe(false);
      expect(rendered).toContain(
        'On or near Evil # Injected \\| cell \\[x\\](https://evil.test) \\<b\\>txt tail end',
      );
      expect(rendered).toContain('| Out come \\| \\[y\\](z) | 1 |');
      expect(rendered).toContain('> # not a heading');
      expect(rendered).toContain('Sub type');
    });

    it('keeps CR/LF in a street name out of the busiest-points table row', async () => {
      pointRoutes([crimeRecord({ id: 1, location: wireLocation(9, 'On or near A\r\nB | C') })]);
      const rendered = text(await call({ ...POINT, month: '2026-07' }));
      const row = rendered.split('\n').find((line) => line.startsWith('| 9 |'));
      expect(row).toBe('| 9 | On or near A B \\| C | 1 | 52.63, -1.13 |');
    });

    it('renders a crime with no location and no outcome as a bare line', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk([sparseCrimeRecord({ id: 5 })]));
      const rendered = text(
        await call({ area: 'force_unplaced', force: 'leicestershire', month: '2026-07' }),
      );
      expect(rendered).toContain('- **anti-social-behaviour** · id 5 · 2026-08');
      expect(rendered).not.toContain('Location:');
      expect(rendered).not.toContain('Latest outcome:');
    });

    it('format() of a minimal output renders without top_locations', () => {
      const blocks = searchCrimesTool.format?.({
        month: '2026-08',
        area: { type: 'force_unplaced', force: 'btp' },
        category: { slug: 'all-crime', name: 'All crime' },
        total: 0,
        by_category: [],
        by_outcome: [],
        crimes: [],
      });
      const rendered =
        blocks?.map((block) => (block.type === 'text' ? block.text : '')).join('') ?? '';
      expect(rendered).toContain('**Crimes matched:** 0');
      expect(rendered).not.toContain('Busiest');
    });
  });

  describe('caching across calls', () => {
    it('reads the reference lists once for repeat calls', async () => {
      pointRoutes();
      await call({ ...POINT, month: '2026-07' });
      await call({ ...POINT, month: '2026-06' });
      expect(h.upstream.count('/crimes-street-dates')).toBe(1);
      expect(h.upstream.count('/crime-categories')).toBe(1);
    });

    it('does not read the force list for arms that name no force', async () => {
      pointRoutes();
      await call({ ...POINT, month: '2026-07' });
      expect(h.upstream.count('/forces')).toBe(0);
    });

    it('serves a repeated search from the area cache', async () => {
      pointRoutes();
      await call({ ...POINT, month: '2026-07' });
      await call({ ...POINT, month: '2026-07', limit: 10 });
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });
  });

  describe('one month (no month_from): the result shape and the requests sent', () => {
    const requests = () =>
      h.upstream.calls.map(({ method, path, query }) => `${method} ${path} ${query}`).sort();

    it('point: the same keys on structuredContent, one area request for the month, five point samples', async () => {
      pointRoutes();
      const result = await call({ ...POINT, month: '2026-07' });
      expect(Object.keys(result.structuredContent ?? {}).sort()).toEqual([
        'area',
        'attribution',
        'by_category',
        'by_outcome',
        'cap',
        'category',
        'crimes',
        'data_note',
        'force_published',
        'locations_total',
        'month',
        'shown',
        'top_locations',
        'total',
        'truncated',
      ]);
      expect(requests()).toEqual([
        'GET /crime-categories ',
        'GET /crimes-street-dates ',
        'GET /crimes-street/all-crime lat=52.630000&lng=-1.130000&date=2026-07',
        'GET /locate-neighbourhood q=52.615527%2C-1.130000',
        'GET /locate-neighbourhood q=52.629998%2C-1.106155',
        'GET /locate-neighbourhood q=52.629998%2C-1.153845',
        'GET /locate-neighbourhood q=52.630000%2C-1.130000',
        'GET /locate-neighbourhood q=52.644473%2C-1.130000',
      ]);
      expect(text(result)).toContain('## Street-level crimes — 2026-07\n');
      expect(text(result)).not.toContain('By month');
    });

    it('force_unplaced: no top_locations, one crimes-no-location request for the month', async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      const result = await call({ area: 'force_unplaced', force: 'leicestershire' });
      expect(Object.keys(result.structuredContent ?? {}).sort()).toEqual([
        'area',
        'attribution',
        'by_category',
        'by_outcome',
        'cap',
        'category',
        'crimes',
        'data_note',
        'force_published',
        'month',
        'notice',
        'shown',
        'total',
        'truncated',
      ]);
      expect(requests()).toEqual([
        'GET /crime-categories ',
        'GET /crimes-no-location category=all-crime&force=leicestershire&date=2026-08',
        'GET /crimes-street-dates ',
        'GET /forces ',
      ]);
    });
  });

  describe('outcome and street_name_contains left blank', () => {
    it.each<[string, unknown]>([
      ['outcome', ''],
      ['outcome', '  \t '],
      ['outcome', null],
      ['street_name_contains', ''],
      ['street_name_contains', '  \t '],
      ['street_name_contains', null],
    ])(
      'reads %s %j as unset: output and notices byte-identical to leaving it out',
      async (field, value) => {
        pointRoutes();
        const absent = await call({ ...POINT });
        const blank = await callRaw({ ...POINT, [field]: value });
        expect(JSON.stringify(blank.structuredContent)).toBe(
          JSON.stringify(absent.structuredContent),
        );
        expect(text(blank)).toBe(text(absent));
      },
    );
  });

  describe('outcome', () => {
    /**
     * crimesBody() plus two cautions, nine crimes: Under investigation 4,
     * Offender given a caution 2, (not recorded) 2 (the anti-social behaviour),
     * Unable to prosecute suspect 1.
     */
    const cautionCrimes = () => [
      ...crimesBody(),
      crimeRecord({
        id: 100_000_090,
        category: 'shoplifting',
        location: wireLocation(1_000_002, 'On or near Example Road', '52.631000', '-1.131000'),
        outcome_status: { category: 'Offender given a caution', date: '2026-08' },
        persistent_id: '9'.repeat(64),
      }),
      crimeRecord({
        id: 100_000_091,
        outcome_status: { category: 'Offender given a caution', date: '2026-08' },
        persistent_id: '8'.repeat(64),
      }),
    ];
    const PRESENT_OUTCOMES =
      'values present for outcome: "Under investigation", "(not recorded)", "Offender given a caution", "Unable to prosecute suspect"';
    const withOutcome = (outcome: unknown, extra: Record<string, unknown> = {}) =>
      callRaw({ ...POINT, month: '2026-07', outcome, ...extra });

    it('keeps the crimes whose latest outcome name matches, narrowing the total, breakdowns, map points and page together; unfiltered_total and the echo on both surfaces', async () => {
      pointRoutes(cautionCrimes());
      const absent = data(await call({ ...POINT, month: '2026-07' }));
      expect(absent.total).toBe(9);
      expect(absent).not.toHaveProperty('outcome');
      expect(absent).not.toHaveProperty('unfiltered_total');

      const result = await withOutcome('Offender given a caution');
      const out = data(result);
      expect(out.outcome).toBe('Offender given a caution');
      expect([out.total, out.unfiltered_total]).toEqual([2, 9]);
      expect(out.by_category).toEqual([
        { value: 'burglary', count: 1 },
        { value: 'shoplifting', count: 1 },
      ]);
      expect(out.by_outcome).toEqual([{ value: 'Offender given a caution', count: 2 }]);
      expect(out.top_locations).toMatchObject([
        { location_id: '1000001', count: 1 },
        { location_id: '1000002', count: 1 },
      ]);
      expect(out.crimes.map((crime) => crime.id)).toEqual(['100000091', '100000090']);
      expect(out.notice).toBeUndefined();
      const markdown = text(result);
      expect(markdown).toContain('**Outcome:** "Offender given a caution"');
      expect(markdown).toContain('**Crimes matched:** 2 of 9');
      expect(markdown).toContain('| Offender given a caution | 2 |');
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });

    it('reads case and runs of spaces, underscores and hyphens alike, echoing the value as sent', async () => {
      pointRoutes(cautionCrimes());
      const out = data(await withOutcome('  OFFENDER_given-a   caution '));
      expect(out.outcome).toBe('OFFENDER_given-a   caution');
      expect(out.total).toBe(2);
    });

    it("matches '(not recorded)' to exactly the crimes with no outcome", async () => {
      pointRoutes(cautionCrimes());
      const out = data(await withOutcome('(not recorded)'));
      expect(out.total).toBe(2);
      expect(out.crimes.map((crime) => crime.id)).toEqual(['100000050', '100000051']);
      expect(out.crimes.every((crime) => crime.outcome === undefined)).toBe(true);
      expect(out.by_outcome).toEqual([{ value: '(not recorded)', count: 2 }]);
    });

    it('matches nothing by an outcome code, which crime records do not carry: zero, with the names present, on both surfaces', async () => {
      pointRoutes(cautionCrimes());
      const result = await withOutcome('cautioned');
      const out = data(result);
      expect([out.total, out.unfiltered_total]).toEqual([0, 9]);
      expect(out.by_outcome).toEqual([]);
      expect(out.top_locations).toEqual([]);
      expect(out.crimes).toEqual([]);
      expect(out.notice).toBe(`No crimes matched the filters; ${PRESENT_OUTCOMES}.`);
      const markdown = text(result);
      expect(markdown).toContain(`> No crimes matched the filters; ${PRESENT_OUTCOMES}.`);
      expect(markdown).toContain('**Crimes matched:** 0 of 9');
    });

    it('keeps the empty-area notice when there was nothing to filter', async () => {
      pointRoutes([]);
      const absent = data(await call({ ...POINT }));
      const out = data(await callRaw({ ...POINT, outcome: 'Offender given a caution' }));
      expect([out.total, out.unfiltered_total]).toEqual([0, 0]);
      expect(out.notice).toBe(`${MONTH_NOTE} ${ZERO_GENERIC}`);
      expect(out.notice).toBe(absent.notice);
    });

    it('ANDs with category: the category fragment alone when the category matched nothing, the outcome clause alone otherwise', async () => {
      pointRoutes([], 'burglary');
      const empty = data(await withOutcome('cautioned', { category: 'burglary' }));
      expect(empty.notice).toBe('Only Burglary was searched; omit category to search all crime.');

      const burglaries = cautionCrimes().filter((crime) => crime.category === 'burglary');
      h.upstream.route('GET', '/crimes-street/burglary', jsonOk(burglaries));
      const both = data(
        await withOutcome('Offender given a caution', { category: 'burglary', month: '2026-06' }),
      );
      expect([both.total, both.unfiltered_total]).toEqual([1, 4]);
      expect(both.crimes.map((crime) => crime.id)).toEqual(['100000091']);
      const missed = data(
        await withOutcome('cautioned', { category: 'burglary', month: '2026-06' }),
      );
      expect(missed.notice).toBe(
        'No crimes matched the filters; values present for outcome: "Under investigation", "Offender given a caution", "Unable to prosecute suspect".',
      );
    });

    it('rejects an outcome over 100 characters as invalid_arguments before any request', async () => {
      const error = errorOf(await withOutcome('a'.repeat(101)));
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.issues).toMatchObject([
        { path: ['outcome'], message: 'Too big: expected string to have <=100 characters' },
      ]);
      expect(h.upstream.calls).toHaveLength(0);
    });
  });

  describe('street_name_contains', () => {
    const onStreet = (street: unknown, extra: Record<string, unknown> = {}) =>
      callRaw({ ...POINT, month: '2026-07', street_name_contains: street, ...extra });
    const GRANBY = {
      location_id: '1000101',
      street_name: 'On or near Granby Street',
      count: 16,
      map_point: { latitude: 52.63, longitude: -1.1316 },
    };
    const PRESENT_STREETS =
      'street names present: "Granby Street", "Highcross Street", "Granby Place", "Theatre/concert Hall", "Belgrave-Gate", "Siemen\'S Street", "Highfield Street"';

    it.each([
      'granby street',
      'Granby St',
      'GRANBY STREET',
      'granby-street',
      'On or near Granby Street',
    ])(
      '%s returns the 16 Granby Street crimes and nothing else, every count narrowed; unfiltered_total and the echo on both surfaces',
      async (street) => {
        pointRoutes(streetCrimesBody());
        const result = await onStreet(street);
        const out = data(result);
        expect(out.street_name_contains).toBe(street);
        expect([out.total, out.unfiltered_total]).toEqual([16, 43]);
        expect(out.top_locations).toEqual([GRANBY]);
        expect(out.by_category).toEqual([
          { value: 'burglary', count: 6 },
          { value: 'shoplifting', count: 5 },
          { value: 'violent-crime', count: 5 },
        ]);
        expect(out.by_outcome).toEqual([{ value: 'Under investigation', count: 16 }]);
        expect(out.crimes).toHaveLength(16);
        expect(new Set(out.crimes.map((crime) => crime.location?.street_name))).toEqual(
          new Set(['On or near Granby Street']),
        );
        expect(out.notice).toBeUndefined();
        const markdown = text(result);
        expect(markdown).toContain(`**Street name contains:** "${street}"`);
        expect(markdown).toContain('**Crimes matched:** 16 of 43');
        expect(markdown).toContain('| 1000101 | On or near Granby Street | 16 | 52.63, -1.1316 |');
      },
    );

    it('high street counts Highcross Street and Highfield Street, and the notice names both', async () => {
      pointRoutes(streetCrimesBody());
      const result = await onStreet('high street');
      const out = data(result);
      expect(out.total).toBe(14);
      expect(out.top_locations?.map(({ street_name, count }) => [street_name, count])).toEqual([
        ['On or near Highcross Street', 13],
        ['On or near Highfield Street', 1],
      ]);
      expect(out.notice).toBe(
        'street_name_contains matched 2 street names: "Highcross Street", "Highfield Street".',
      );
      expect(text(result)).toContain(`> ${out.notice}`);
    });

    it("on a zero from a non-empty area, lists the street names present, read before the filter ('near' matches no street once 'On or near' is dropped)", async () => {
      pointRoutes(streetCrimesBody());
      const result = await onStreet('near');
      const out = data(result);
      expect([out.total, out.unfiltered_total]).toEqual([0, 43]);
      expect(out.top_locations).toEqual([]);
      expect(out.notice).toBe(`No crimes matched the filters; ${PRESENT_STREETS}.`);
      expect(text(result)).toContain(`> No crimes matched the filters; ${PRESENT_STREETS}.`);
    });

    it('keeps the empty-area notice when there was nothing to filter', async () => {
      pointRoutes([]);
      const absent = data(await call({ ...POINT }));
      const out = data(await callRaw({ ...POINT, street_name_contains: 'granby' }));
      expect(out.notice).toBe(`${MONTH_NOTE} ${ZERO_GENERIC}`);
      expect(out.notice).toBe(absent.notice);
    });

    it("fails invalid_area on area 'force_unplaced', whose crimes have no location, before any request", async () => {
      const error = errorOf(
        await callRaw({
          area: 'force_unplaced',
          force: 'leicestershire',
          street_name_contains: 'granby',
        }),
      );
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_area');
      expect(error.message).toBe(
        "area 'force_unplaced' holds only crimes with no location, so street_name_contains can match none; remove it, or search an area with locations.",
      );
      expect(h.upstream.calls).toHaveLength(0);
    });

    it("reads a blank street_name_contains on area 'force_unplaced' as unset, not as a rejection", async () => {
      h.upstream.route('GET', '/crimes-no-location', jsonOk(unplacedCrimesBody()));
      const unplaced = { area: 'force_unplaced', force: 'leicestershire', month: '2026-07' };
      const absent = data(await callRaw(unplaced));
      for (const blank of ['', '   ', null]) {
        const out = data(await callRaw({ ...unplaced, street_name_contains: blank }));
        expect(out).toEqual(absent);
        expect(out).not.toHaveProperty('street_name_contains');
      }
    });

    it("keeps all of a location's crimes or none, the location being one map point", async () => {
      const spot = wireLocation(1_000_101, 'On or near Granby Street', '52.634400', '-1.131600');
      h.upstream.route(
        'GET',
        '/crimes-at-location',
        jsonOk([1, 2, 3].map((id) => crimeRecord({ id, location: spot }))),
      );
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const at = (street: string) =>
        callRaw({
          area: 'location',
          location_id: '1000101',
          month: '2026-07',
          street_name_contains: street,
        });
      expect(data(await at('granby')).total).toBe(3);
      const none = data(await at('highcross'));
      expect([none.total, none.unfiltered_total]).toEqual([0, 3]);
      expect(none.notice).toBe(
        'No crimes matched the filters; street names present: "Granby Street".',
      );
    });

    it('pages the filtered set in its own index space, and says when offset is past the filtered end', async () => {
      pointRoutes(streetCrimesBody());
      const first = data(await onStreet('granby street', { limit: 5 }));
      expect([first.shown, first.truncated, first.cap, first.next_offset]).toEqual([5, true, 5, 5]);
      expect(first.notice).toBe('Showing 1–5 of 16; call again with offset 5 for more.');
      const second = data(await onStreet('granby street', { limit: 5, offset: 5 }));
      expect(second.crimes.map((crime) => crime.id)).not.toContain(first.crimes[0]?.id);
      expect(second.next_offset).toBe(10);
      const last = data(await onStreet('granby street', { offset: 15 }));
      expect(last.crimes).toHaveLength(1);
      expect(last).not.toHaveProperty('next_offset');
      expect(last.notice).toBeUndefined();
      expect(data(await onStreet('granby street', { offset: 16 })).notice).toBe(
        'offset 16 is past the last of 16 crimes; omit offset to start from the first.',
      );
      expect(h.upstream.count('/crimes-street/all-crime')).toBe(1);
    });

    it('applies a requested filtered page of 200 rows', async () => {
      pointRoutes(manyCrimes(500, 2));
      const out = data(await onStreet('Street 1', { limit: 200 }));
      expect([out.total, out.unfiltered_total]).toEqual([250, 500]);
      expect([out.cap, out.shown, out.truncated, out.next_offset]).toEqual([200, 200, true, 200]);
      expect(out.notice).toBe('Showing 1–200 of 250; call again with offset 200 for more.');
    });

    it.each<[string, unknown, string]>([
      [
        'nothing but On or near',
        'on or near',
        "Needs a letter or digit besides 'On or near', which every street name starts with and matching drops.",
      ],
      [
        'punctuation alone',
        '--',
        "Needs a letter or digit besides 'On or near', which every street name starts with and matching drops.",
      ],
      ['over 100 characters', 'a'.repeat(101), 'Too big: expected string to have <=100 characters'],
    ])(
      'rejects a value of %s as invalid_arguments before any request',
      async (_name, street, message) => {
        const error = errorOf(await onStreet(street));
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.reason).toBe('invalid_arguments');
        expect(error.data.issues).toMatchObject([{ path: ['street_name_contains'], message }]);
        expect(h.upstream.calls).toHaveLength(0);
      },
    );
  });

  describe('category, outcome and street_name_contains together', () => {
    /** The 15 burglaries of streetCrimesBody(), alternately cautioned and without an outcome: 8 cautions, 7 not recorded. */
    const mixedBurglaries = () =>
      streetCrimesBody()
        .filter((crime) => crime.category === 'burglary')
        .map((crime, i) => ({
          ...crime,
          outcome_status:
            i % 2 === 0 ? { category: 'Offender given a caution', date: '2026-08' } : null,
        }));
    const together = (outcome: string, extra: Record<string, unknown> = {}) =>
      callRaw({
        ...POINT,
        category: 'burglary',
        outcome,
        street_name_contains: 'granby',
        ...extra,
      });

    it('ANDs all three, and one notice carries every fragment', async () => {
      pointRoutes(mixedBurglaries(), 'burglary');
      const result = await together('offender given a caution', { limit: 2 });
      const out = data(result);
      expect([out.total, out.unfiltered_total]).toEqual([4, 15]);
      expect(out.by_category).toEqual([{ value: 'burglary', count: 4 }]);
      expect(out.by_outcome).toEqual([{ value: 'Offender given a caution', count: 4 }]);
      expect(out.top_locations?.map(({ street_name, count }) => [street_name, count])).toEqual([
        ['On or near Granby Street', 3],
        ['On or near Granby Place', 1],
      ]);
      expect(out.notice).toBe(
        `${MONTH_NOTE} street_name_contains matched 2 street names: "Granby Street", "Granby Place". Showing 1–2 of 4; call again with offset 2 for more.`,
      );
      const markdown = text(result);
      expect(markdown).toContain(
        '**Category:** Burglary (burglary)\n**Outcome:** "offender given a caution"\n**Street name contains:** "granby"\n**Crimes matched:** 4 of 15\n',
      );
      expect(markdown).toContain(`> ${out.notice}`);
    });

    it('on a zero, one sentence carries the outcome values and the street names present after the category', async () => {
      pointRoutes(mixedBurglaries(), 'burglary');
      const out = data(await together('Unable to prosecute suspect'));
      expect([out.total, out.unfiltered_total]).toEqual([0, 15]);
      expect(out.notice).toBe(
        `${MONTH_NOTE} No crimes matched the filters; values present for outcome: "Offender given a caution", "(not recorded)"; street names present: "Granby Street", "Highcross Street", "Belgrave-Gate", "Granby Place", "Siemen'S Street", "Theatre/concert Hall".`,
      );
    });

    it('format() renders the echoes and the unfiltered count only when present, caller text kept inert', () => {
      const render = (extra: Partial<z.output<typeof searchCrimesTool.output>>) =>
        (
          searchCrimesTool.format?.({
            month: '2026-08',
            area: { type: 'point', lat: LAT, lng: LNG },
            category: { slug: 'all-crime', name: 'All crime' },
            total: 0,
            by_category: [],
            by_outcome: [],
            top_locations: [],
            crimes: [],
            ...extra,
          }) ?? []
        )
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('');
      const bare = render({});
      expect(bare).toContain('**Category:** All crime (all-crime)\n**Crimes matched:** 0\n');
      expect(bare).not.toContain('Outcome:**');
      expect(bare).not.toContain('Street name contains');
      expect(
        render({
          outcome: 'x\r\n# [y](z)',
          street_name_contains: 'a <b>',
          unfiltered_total: 3,
        }),
      ).toContain(
        '**Outcome:** "x # \\[y\\](z)"\n**Street name contains:** "a \\<b\\>"\n**Crimes matched:** 0 of 3\n',
      );
    });
  });

  describe('persistent_id_shared', () => {
    it('flags a real Bristol 2-crime pair and 3-crime burglary triple on both surfaces, while omitting the key on unique and absent ids', async () => {
      pointRoutes([
        ...bristolShopliftingPairBody(),
        ...bristolBurglaryTripleBody(),
        sparseCrimeRecord({ id: 999_001, month: '2026-04', location: wireLocation() }),
        sparseCrimeRecord({ id: 999_002, month: '2026-04', location: wireLocation() }),
      ]);
      const result = await call({ ...POINT, month: '2026-04' });
      const out = data(result);
      const byId = new Map(out.crimes.map((crime) => [crime.id, crime]));

      // Pair and triple are flagged true.
      for (const id of ['134798143', '134798144', '134787678', '134787679', '134787680']) {
        expect(byId.get(id)?.persistent_id_shared, id).toBe(true);
      }
      // Unique and absent/empty persistent_ids omit the key completely (never false).
      for (const id of ['134787049', '999001', '999002']) {
        expect(byId.get(id), id).toBeDefined();
        expect('persistent_id_shared' in (byId.get(id) ?? {}), id).toBe(false);
      }

      const rendered = text(result);
      expect(rendered).toContain(
        `id 134798143 · 2026-04 · persistent_id ${BRISTOL_SHOPLIFTING_SHARED_PID} (shared)`,
      );
      expect(rendered).toContain(
        `id 134798144 · 2026-04 · persistent_id ${BRISTOL_SHOPLIFTING_SHARED_PID} (shared)`,
      );
      expect(rendered).toContain(
        `id 134787680 · 2026-04 · persistent_id ${BRISTOL_BURGLARY_TRIPLE_PID} (shared)`,
      );
      // Non-shared row stays byte-identical without (shared).
      expect(rendered).toContain(
        `id 134787049 · 2026-04 · persistent_id ${BRISTOL_SHOPLIFTING_UNIQUE_PID}\n`,
      );
    });

    it('detects mixed-case persistent_id collisions across distinct crime ids, and ignores duplicate rows with the same crime id', async () => {
      const mixedUpper = BRISTOL_SHOPLIFTING_SHARED_PID.toUpperCase();
      pointRoutes([
        crimeRecord({
          id: 500_001,
          persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
          month: '2026-04',
        }),
        crimeRecord({ id: 500_002, persistent_id: mixedUpper, month: '2026-04' }),
        // Same crime.id repeated twice must not trigger persistent_id_shared.
        crimeRecord({
          id: 500_003,
          persistent_id: BRISTOL_SHOPLIFTING_UNIQUE_PID,
          month: '2026-04',
        }),
        crimeRecord({
          id: 500_003,
          persistent_id: BRISTOL_SHOPLIFTING_UNIQUE_PID,
          month: '2026-04',
        }),
      ]);
      const result = await call({ ...POINT, month: '2026-04' });
      const out = data(result);
      expect(out.crimes.find((c) => c.id === '500001')?.persistent_id_shared).toBe(true);
      expect(out.crimes.find((c) => c.id === '500002')?.persistent_id_shared).toBe(true);
      const sameIdRows = out.crimes.filter((c) => c.id === '500003');
      expect(sameIdRows).toHaveLength(2);
      for (const row of sameIdRows) expect('persistent_id_shared' in row).toBe(false);
    });

    it('preserves persistent_id_shared when street_name_contains, outcome, or paging leaves only one crime of the pair visible', async () => {
      pointRoutes(bristolShopliftingPairBody(), 'shoplifting');
      // street_name_contains leaves only 134798144 (Tucker Street)
      const byStreet = await call({
        ...POINT,
        category: 'shoplifting',
        month: '2026-04',
        street_name_contains: 'Tucker',
      });
      expect(data(byStreet).crimes.map((c) => c.id)).toEqual(['134798144']);
      expect(data(byStreet).crimes[0]?.persistent_id_shared).toBe(true);
      expect(text(byStreet)).toContain(`persistent_id ${BRISTOL_SHOPLIFTING_SHARED_PID} (shared)`);

      // outcome leaves only 134798144 (Court result unavailable)
      const byOutcome = await call({
        ...POINT,
        category: 'shoplifting',
        month: '2026-04',
        outcome: 'Court result unavailable',
      });
      expect(data(byOutcome).crimes.map((c) => c.id)).toEqual(['134798144']);
      expect(data(byOutcome).crimes[0]?.persistent_id_shared).toBe(true);

      // offset/limit shows only the single row 134798144
      const paged = await call({
        ...POINT,
        category: 'shoplifting',
        month: '2026-04',
        limit: 1,
        offset: 1,
      });
      expect(data(paged).crimes).toHaveLength(1);
      expect(data(paged).crimes[0]?.persistent_id_shared).toBe(true);

      // offset past end returns empty page cleanly
      const pastEnd = data(
        await call({ ...POINT, category: 'shoplifting', month: '2026-04', offset: 99 }),
      );
      expect(pastEnd.crimes).toEqual([]);
      expect(h.upstream.count('/crimes-street/shoplifting')).toBe(1);
    });

    it("detects cross-category shared persistent_id before local category filtering on area 'location'", async () => {
      const spot = wireLocation(2_279_437, 'On or near Tucker Street', '51.458521', '-2.583090');
      h.upstream.route(
        'GET',
        '/crimes-at-location',
        jsonOk([
          crimeRecord({
            id: 600_001,
            category: 'shoplifting',
            location: spot,
            persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
            month: '2026-04',
          }),
          crimeRecord({
            id: 600_002,
            category: 'burglary',
            location: spot,
            persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
            month: '2026-04',
          }),
        ]),
      );
      h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
      const result = await call({
        area: 'location',
        location_id: '2279437',
        month: '2026-04',
        category: 'shoplifting',
      });
      const out = data(result);
      expect(out.total).toBe(1);
      expect(out.crimes.map((c) => c.id)).toEqual(['600001']);
      expect(out.crimes[0]?.persistent_id_shared).toBe(true);
      expect(text(result)).toContain(`persistent_id ${BRISTOL_SHOPLIFTING_SHARED_PID} (shared)`);
    });

    it('never mutates cached CrimeRecord objects when attaching persistent_id_shared', async () => {
      pointRoutes(bristolShopliftingPairBody(), 'shoplifting');
      // Warm and freeze the cached records directly so any mutation throws immediately.
      const cached = await settle(
        h.service.queryArea(
          crimesQuery({ kind: 'point', lat: LAT, lng: LNG }, 'shoplifting', '2026-04'),
          createMockContext(),
          h.service.openBudget(),
        ),
      );
      if (cached.kind !== 'found') throw new Error('expected cached crimes');
      for (const record of cached.value) Object.freeze(record);

      const first = data(await call({ ...POINT, category: 'shoplifting', month: '2026-04' }));
      const second = data(
        await call({
          ...POINT,
          category: 'shoplifting',
          month: '2026-04',
          street_name_contains: 'Tucker',
        }),
      );
      expect(first.crimes.find((c) => c.id === '134798144')?.persistent_id_shared).toBe(true);
      expect(second.crimes[0]?.persistent_id_shared).toBe(true);
      for (const record of cached.value) {
        expect('persistent_id_shared' in record).toBe(false);
      }
    });
  });
});
