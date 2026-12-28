/**
 * @fileoverview Whole-force crime search, from ZIP byte ranges to both tool surfaces.
 * @module tests/tools/force-crimes.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { archiveFetch } from '../fixtures/archive.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';

const header =
  'Crime ID,Month,Reported by,Falls within,Longitude,Latitude,Location,LSOA code,LSOA name,Crime type,Last outcome category,Context\n';
const pid = 'a'.repeat(64);
const file = (month: string, force = 'leicestershire') => `${month}/${month}-${force}-street.csv`;
const newer = archiveFetch(
  '2026-08',
  new Map([
    [
      file('2026-08'),
      `${header}${pid},2026-08,A,A,0.1,52.1,On or near High Street,E1,North East 001A,Burglary,Under investigation,\n,2026-08,A,A,,,No Location,,,Burglary,,\n,2026-08,A,A,0.10,52.10,On or near High Street,E1,North East 001A,Anti-social behaviour,,`,
    ],
    [
      file('2026-07'),
      `${header}${pid.toUpperCase()},2026-07,A,A,-1,52,On or near South Road,E2,South 002B,Vehicle crime,Local resolution,`,
    ],
    [file('2026-06', 'btp'), `${header},2026-06,B,B,0.1,52,,,,"Other crime",,`],
    [file('2023-09'), `${header},2023-09,A,A,0.1,52,On or near Road,,,Other crime,,`],
    [file('2026-05'), header + ',2026-05,A,A,,,No Location,,,Other crime,,\n'.repeat(2001)],
    [
      file('2026-08', 'northern-ireland'),
      `${header},2026-08,N,N,-5,54,On or near Road,,,Burglary,,`,
    ],
  ]),
);
const older = archiveFetch(
  '2017-04',
  new Map([
    [
      file('2010-12'),
      `${header},2010-12,A,A,0.1,52,On or near Road,E1,North East 001A,Violent crime,,\n,2010-12,A,A,,,No Location,,,Other crime,,`,
    ],
    [file('2013-04'), `${header},2013-04,A,A,,,No Location,,,Public disorder and weapons,,`],
  ]),
);
const boundary = archiveFetch(
  '2026-07',
  new Map([[file('2023-08'), `${header},2023-08,A,A,,,No Location,,,Other crime,,`]]),
);
const base = { area: 'force', force: 'Leicestershire Police' } as const;
const call = (extra: Record<string, unknown> = {}) =>
  settle(runToolContract(searchCrimesTool, { ...base, ...extra }));
const text = (r: Awaited<ReturnType<typeof call>>) =>
  r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');

describe('whole-force archive', () => {
  const h = useToolHarness({
    archive: (url, init) =>
      (url.endsWith('2017-04.zip') ? older : url.endsWith('2026-07.zip') ? boundary : newer)(
        url,
        init,
      ),
  });
  it('includes unplaced rows, groups by map point, and preserves missing fields', async () => {
    const r = await call();
    expect(r.structuredContent).toMatchObject({
      area: { type: 'force', force: 'leicestershire' },
      month: '2026-08',
      total: 3,
      locations_total: 1,
      force_published: true,
      top_locations: [{ count: 2, street_name: 'On or near High Street' }],
      by_district: [
        { value: 'North East', count: 2 },
        { value: '(not recorded)', count: 1 },
      ],
      crimes: [
        { district: 'North East', persistent_id: pid },
        { district: '(not recorded)' },
        { category: 'anti-social-behaviour' },
      ],
    });
    expect(searchCrimesTool.output.parse(r.structuredContent).crimes).toEqual([
      {
        district: 'North East',
        persistent_id: pid,
        category: 'burglary',
        month: '2026-08',
        location: {
          street_name: 'On or near High Street',
          map_point: { latitude: 52.1, longitude: 0.1 },
        },
        outcome: { name: 'Under investigation' },
      },
      { district: '(not recorded)', month: '2026-08', category: 'burglary' },
      {
        district: 'North East',
        category: 'anti-social-behaviour',
        month: '2026-08',
        location: {
          street_name: 'On or near High Street',
          map_point: { latitude: 52.1, longitude: 0.1 },
        },
      },
    ]);
    expect(text(r)).toContain('| North East | 2 |');
    expect(text(r)).toContain('Latest outcome: Under investigation');
    expect(text(r)).not.toMatch(/undefined|location_id |Under investigation \(/);
    expect(h.upstream.count('/crimes-no-location')).toBe(0);
  });
  it('detects sharing across months before every filter without mutating the cache', async () => {
    const r = await call({
      month_from: '2026-07',
      district: 'nORTH eAST',
      street_name_contains: 'High',
      category: 'burglary',
      outcome: 'under–investigation',
      limit: 1,
    });
    expect(r.structuredContent).toMatchObject({
      total: 1,
      district: 'nORTH eAST',
      unfiltered_total: 2,
      crimes: [{ persistent_id_shared: true }],
      by_month: [
        { total: 0, force_published: true },
        { total: 1, force_published: true },
      ],
    });
    expect(text(r)).toContain('(shared)');
    expect(text(r)).toContain('**District:** nORTH eAST');
    expect(text(await call())).not.toContain('(shared)');
  });
  it('separates missing publication from filter misses and provides district choices', async () => {
    const r = await call({ month_from: '2026-06', district: 'unlisted' });
    expect(r.structuredContent).toMatchObject({
      force_published: false,
      total: 0,
      by_month: [{ force_published: false }, { force_published: true }, { force_published: true }],
      by_district: [],
      notice: expect.stringContaining('districts present: North East, (not recorded), South'),
    });
    expect(text(r)).toContain('2026-06');
    expect(text(r)).toContain('districts present: North East');
    expect((await call({ district: '(not recorded)' })).structuredContent).toMatchObject({
      total: 1,
      locations_total: 0,
    });
  });
  it('covers exact paging, the cap and past-end offsets', async () => {
    const opts = { month: '2026-05', limit: 10000 };
    const first = await call(opts);
    expect(first.structuredContent).toMatchObject({
      cap: 2000,
      total: 2001,
      shown: 2000,
      next_offset: 2000,
      truncated: true,
    });
    expect(text(first)).toContain('**Next offset:** 2000');
    expect((await call({ ...opts, offset: 2000 })).structuredContent).toMatchObject({
      shown: 1,
      truncated: false,
    });
    const end = await call({ ...opts, offset: 2001 });
    expect(end.structuredContent).toMatchObject({
      shown: 0,
      truncated: false,
      total: 2001,
      crimes: [],
    });
    expect(text(end)).toContain('past the last');
  });
  it('keeps a BTP point without a named street and explains Northern Ireland sparsity', async () => {
    const btp = await call({ force: 'btp', month: '2026-06' });
    expect(btp.structuredContent).toMatchObject({
      locations_total: 1,
      crimes: [{ location: { map_point: { latitude: 52, longitude: 0.1 } } }],
    });
    const ni = await call({ force: 'northern-ireland' });
    expect(ni.structuredContent).toMatchObject({
      by_district: [{ value: '(not recorded)', count: 1 }],
      notice: expect.stringContaining('Northern Ireland'),
    });
    expect(text(ni)).not.toContain('Under investigation');
  });
  it.each([
    ['2010-12', 'Violent crime', 'violent-crime'],
    ['2010-12', 'other-crime', 'other-crime'],
    ['2013-04', 'Public disorder and weapons', 'public-disorder-weapons'],
    ['2013-04', 'public-disorder-weapons', 'public-disorder-weapons'],
  ])('matches %s %s', async (month, category, slug) => {
    const r = await call({ month, category });
    expect(r.structuredContent).toMatchObject({
      total: 1,
      category: { slug },
      crimes: [{ category: slug }],
      notice: expect.stringContaining('fewer, broader'),
    });
    expect(text(r)).toContain('No crime IDs or outcomes');
    expect(text(r)).toContain(slug);
  });
  it('crosses the API boundary, checks the right releases and pages in month order', async () => {
    const r = await call({ month_from: '2023-08', month: '2023-09', limit: 1, offset: 1 });
    expect(r.structuredContent).toMatchObject({
      total: 2,
      force_published: true,
      by_month: [{ total: 1 }, { total: 1 }],
      crimes: [{ month: '2023-09' }],
    });
    expect(text(r)).toContain('2023-08 | 1 | yes');
  });
  it('fails the whole range on an unreadable month, rather than reporting an unpublished zero', async () => {
    const r = await call({ month: '2026-05', month_from: '2026-04' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_unavailable', recovery: { hint: expect.any(String) } } },
    });
    expect(text(r)).toContain('upstream_unavailable');
    expect(r.structuredContent).not.toHaveProperty('total');
  });
  it.each([
    [{ month: '2010-11' }, 'month_out_of_range'],
    [{ month: '2010-12', month_from: '2010-11' }, 'month_out_of_range'],
    [{ month: '2011-12', month_from: '2010-12' }, 'invalid_month_range'],
    [{ month: '2026-09' }, 'month_not_published'],
    [{ area: 'force_unplaced', district: 'North East' }, 'invalid_area'],
    [{ area: 'force_unplaced', month: '2010-12' }, 'month_out_of_range'],
    [{ area: 'force_unplaced', category: 'public-disorder-weapons' }, 'unknown_category'],
  ] as const)('rejects %j before reading any area data', async (params, reason) => {
    const r = await call(params);
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(text(r)).toContain(reason);
    expect(h.upstream.count('/crimes-no-location')).toBe(0);
  });
});
