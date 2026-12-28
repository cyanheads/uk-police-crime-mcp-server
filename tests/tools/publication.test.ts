/**
 * @fileoverview Archive publication and cross-boundary coverage through the tool contracts.
 * @module tests/tools/publication.test
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { findNeighbourhoodTool } from '@/mcp-server/tools/definitions/find-neighbourhood.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { searchOutcomesTool } from '@/mcp-server/tools/definitions/search-outcomes.tool.js';
import { searchStopsTool } from '@/mcp-server/tools/definitions/search-stops.tool.js';
import { publicationIndex, searchPublication } from '@/mcp-server/tools/publication.js';
import { archiveFetch } from '../fixtures/archive.js';
import {
  crimeRecord,
  jsonOk,
  locateBody,
  locateBy,
  plainNotFound,
  status,
  streetDatesBody,
} from '../fixtures/police-api-upstream.js';
import { neighbourhoodRoutes } from '../fixtures/police-api-upstream-w3.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';

const bank = { area: 'point', lat: 51.5133, lng: -0.0886 } as const;
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

describe('publication checks', () => {
  const h = useToolHarness();
  it('keeps a nonzero crime count but flags an absent force file on both surfaces', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody({ force: 'south-wales' })));
    h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([crimeRecord()]));
    const out = await settle(runToolContract(searchCrimesTool, bank));
    expect(out.structuredContent).toMatchObject({
      total: 1,
      force_published: false,
      notice: expect.stringMatching(/south-wales.*2026-08/),
    });
    expect(text(out)).toMatch(/south-wales.*2026-08/);
    expect(text(out)).toContain('** no');
  });
  it('keeps the centre echo and checks the four edges once for the entire stop range', async () => {
    h.upstream.route(
      'GET',
      '/crimes-street-dates',
      jsonOk(
        streetDatesBody({
          stopSearch: (month) =>
            month === '2026-08' ? ['city-of-london'] : ['city-of-london', 'metropolitan'],
        }),
      ),
    );
    h.upstream.route(
      'GET',
      '/locate-neighbourhood',
      locateBy({
        '51.513300,-0.088600': 'city-of-london',
        '51.527773,-0.088600': 'metropolitan',
        '51.498827,-0.088600': 'metropolitan',
        '51.513298,-0.065344': 'metropolitan',
        '51.513298,-0.111856': 'metropolitan',
      }),
    );
    h.upstream.route('GET', '/stops-street', jsonOk([]));
    const out = await settle(runToolContract(searchStopsTool, { ...bank, month_from: '2026-07' }));
    expect(out.structuredContent).toMatchObject({
      area: { located_force: 'city-of-london', located_neighbourhood: 'NX01' },
      force_published: false,
      by_month: [{ force_published: true }, { force_published: false }],
    });
    expect(text(out)).toMatch(/Metropolitan Police Service.*2026-08/);
    expect(h.upstream.count('/locate-neighbourhood')).toBe(5);
  });
  it.each([
    ['sea', plainNotFound, true],
    ['failure', status(502), undefined],
    ['known gap', 'south-wales', false],
  ] as const)(
    'checks every edge independently of a centre hit (%s)',
    async (_name, east, expected) => {
      h.upstream.route(
        'GET',
        '/locate-neighbourhood',
        locateBy({
          '51.513300,-0.088600': 'city-of-london',
          '51.527773,-0.088600': 'city-of-london',
          '51.498827,-0.088600': plainNotFound,
          '51.513298,-0.065344': east,
          '51.513298,-0.111856': east === 'south-wales' ? status(502) : plainNotFound,
        }),
      );
      h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([crimeRecord()]));
      const result = await settle(runToolContract(searchCrimesTool, bank));
      expect(result.structuredContent).toMatchObject({
        total: 1,
        area: { located_force: 'city-of-london' },
      });
      if (expected === undefined)
        expect(result.structuredContent).not.toHaveProperty('force_published');
      else expect(result.structuredContent).toMatchObject({ force_published: expected });
      if (expected) expect(text(result)).not.toContain('could not be looked up');
      else expect(text(result)).toContain("circle's 5 sample points");
    },
  );
  it('keeps the centre miss distinct from an edge hit', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', (request) =>
      new URL(request.url).searchParams.get('q') === '51.513300,-0.088600'
        ? plainNotFound(request)
        : jsonOk(locateBody())(request),
    );
    h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
    const result = await settle(runToolContract(searchCrimesTool, bank));
    expect(result.structuredContent).toMatchObject({
      total: 0,
      notice: expect.stringContaining('outside data.police.uk coverage'),
    });
    expect(result.structuredContent).not.toHaveProperty('area.located_force');
    expect(text(result)).toContain('outside data.police.uk coverage');
  });
  it('drops the stale Gloucestershire warning after the backfill', async () => {
    h.upstream.route(
      'GET',
      '/locate-neighbourhood',
      jsonOk(locateBody({ force: 'gloucestershire' })),
    );
    h.upstream.route('GET', '/outcomes-at-location', jsonOk([]));
    const out = await settle(runToolContract(searchOutcomesTool, { ...bank, month: '2026-06' }));
    expect(out.structuredContent).toMatchObject({
      total: 0,
      notice: expect.stringContaining('try another month'),
    });
    expect(text(out)).not.toContain('Gloucestershire');
  });
  it('distinguishes publication from a very small file', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody({ force: 'dyfed-powys' })));
    h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([]));
    const out = await settle(runToolContract(searchCrimesTool, { ...bank, month: '2024-03' }));
    expect(out.structuredContent).toMatchObject({
      total: 0,
      force_published: true,
      notice: expect.stringMatching(/dyfed-powys.*2024-03.*3%/),
    });
    expect(text(out)).toMatch(/dyfed-powys.*2024-03.*3%/);
  });
  it('reports the archive release and scopes per-force checks to the selected month', async () => {
    const out = await settle(
      runToolContract(listReferenceTool, {
        topic: 'availability',
        force: 'British Transport Police',
        month: '2025-02',
      }),
    );
    expect(out.structuredContent).toMatchObject({
      availability: {
        publication_as_of: '2026-08',
        force_crime_missing_months: ['2025-02'],
        force_outcomes_missing_months: ['2025-02'],
      },
    });
    expect(text(out)).toMatch(/Crime files missing.*2025-02/);
  });
});

/** October 2026 directory. Preserve the two central values and the tested file. */
it.each([
  ['dyfed-powys', '2024-01', 236009, 815557, 815713, '28.94%'],
  ['dyfed-powys', '2024-02', 50678, 815557, 815713, '6.213%'],
  ['dyfed-powys', '2024-03', 27588, 815557, 815713, '3.382%'],
  ['dyfed-powys', '2024-04', 43103, 815557, 815713, '5.285%'],
  ['northumbria', '2026-01', 919135, 3151372, 3173158, '29.07%'],
  ['devon-and-cornwall', '2023-11', 1563206, 2835089, 2835838, undefined],
] as const)(
  'reports an unusually small file only below half the median: %s %s',
  (force, month, sizeBytes, lower, upper, share) => {
    const files = new Map([
      [month, { sizeBytes }],
      ['2026-06', { sizeBytes: lower }],
      ['2026-07', { sizeBytes: upper }],
      ['2026-08', { sizeBytes: upper + 1 }],
    ]);
    const index = {
      release: '2026-10',
      months: new Set(files.keys()),
      street: new Map([[force, files]]),
      outcomes: new Map(),
    };
    const result = searchPublication(
      'crime',
      [force],
      [month],
      false,
      new Map([[month, index]]),
      'point',
    );
    expect(result.published).toBe(true);
    if (share) expect(result.notes).toEqual([expect.stringContaining(share)]);
    else expect(result.notes).toEqual([]);
  },
);

describe('unavailable publication dates', () => {
  const h = useToolHarness();

  it.each([400, 401, 403, 404, 409, 422, 501])(
    'preserves profiles and force lists on dates HTTP %i',
    async (code) => {
      neighbourhoodRoutes(h.upstream).route('GET', '/crimes-street-dates', status(code));
      const forces = await settle(runToolContract(listReferenceTool, { topic: 'forces' }));
      const profile = await settle(
        runToolContract(findNeighbourhoodTool, {
          force: 'leicestershire',
          neighbourhood_id: 'NX01',
          include: [],
        }),
      );
      expect(forces.structuredContent).toMatchObject({
        forces: expect.arrayContaining([expect.objectContaining({ id: 'leicestershire' })]),
      });
      expect(profile.structuredContent).toMatchObject({
        found: true,
        neighbourhood: { id: 'NX01' },
      });
      for (const response of [forces, profile]) {
        expect(response.isError).toBeFalsy();
        expect(response.structuredContent).toMatchObject({
          notice: expect.stringContaining('could not be checked'),
        });
        expect(text(response)).toContain('could not be checked');
      }
      // Here the same dates are the primary answer.
      const availability = await settle(
        runToolContract(listReferenceTool, { topic: 'availability' }),
      );
      expect(availability.isError).toBe(true);
      expect(availability.structuredContent).not.toHaveProperty('availability');
    },
  );
});

describe('archive outages', () => {
  const h = useToolHarness({ archive: async () => new Response(null, { status: 403 }) });
  it('retains records, omits unknown flags and keeps static facts', async () => {
    h.upstream.route(
      'GET',
      '/locate-neighbourhood',
      jsonOk(locateBody({ force: 'greater-manchester' })),
    );
    h.upstream.route('GET', '/crimes-street/all-crime', jsonOk([crimeRecord()]));
    const result = await settle(runToolContract(searchCrimesTool, bank));
    expect(result.structuredContent).toMatchObject({
      total: 1,
      notice: expect.stringMatching(/Greater Manchester.*could not be checked/),
    });
    expect(result.structuredContent).not.toHaveProperty('force_published');
    expect(text(result)).toContain('could not be checked');
  });
  it('keeps stop availability and does not turn unavailable checks into empty lists', async () => {
    const result = await settle(
      runToolContract(listReferenceTool, { topic: 'availability', force: 'btp', month: '2026-08' }),
    );
    expect(result.structuredContent).toMatchObject({
      availability: { force_stop_search_published_months: ['2026-08'] },
    });
    expect(result.structuredContent).not.toHaveProperty('availability.force_crime_missing_months');
    expect(text(result)).toContain('could not be checked');
  });
  it('rethrows caller cancellation', async () => {
    const c = new AbortController();
    c.abort();
    await expect(
      publicationIndex(h.service, createMockContext({ signal: c.signal }), h.service.openBudget()),
    ).rejects.toBe(c.signal.reason);
  });
});

describe('a lagging archive', () => {
  const h = useToolHarness({
    archive: archiveFetch(
      '2026-07',
      new Map([['2026-07/2026-07-leicestershire-street.csv', 'hi']]),
    ),
  });
  it('omits uncovered rows but lists verified absences', async () => {
    const out = await settle(runToolContract(listReferenceTool, { topic: 'availability' }));
    expect(out.structuredContent).toMatchObject({
      availability: {
        publication_as_of: '2026-07',
        months: expect.arrayContaining([
          expect.objectContaining({
            month: '2026-07',
            crime_missing_forces: expect.arrayContaining(['btp']),
          }),
        ]),
      },
    });
    expect(text(out)).toContain('| 2026-08 | unknown | unknown |');
    expect(text(out)).toContain('could not be checked');
  });
  it('combines checked missing with unknown and keeps the caveat', async () => {
    h.upstream.route('GET', '/crimes-no-location', jsonOk([]));
    const out = await settle(
      runToolContract(searchCrimesTool, {
        area: 'force_unplaced',
        force: 'btp',
        month_from: '2026-07',
      }),
    );
    expect(out.structuredContent).toMatchObject({
      force_published: false,
      by_month: [{ month: '2026-07', force_published: false }, { month: '2026-08' }],
      notice: expect.stringMatching(/could not be checked for 2026-08.*can miss a month/),
    });
    expect(text(out)).toContain('| 2026-08 | 0 | unknown |');
  });
});

it('compares present uncompressed sizes to the force median before rounding', () => {
  const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08'];
  const street = new Map([
    [
      'example',
      new Map(
        [4999, 5000, 10000, 10001, 15000].map((sizeBytes, i) => [String(months[i]), { sizeBytes }]),
      ),
    ],
  ]);
  const index = { release: '2026-08', months: new Set(months), street, outcomes: new Map() };
  const coverage = searchPublication(
    'crime',
    ['example'],
    months,
    false,
    new Map(months.map((month) => [month, index])),
    'force',
  );
  expect(coverage.notes).toHaveLength(1);
  expect(coverage.notes[0]).toContain('2026-04');
  expect(coverage.published).toBe(true);
});
