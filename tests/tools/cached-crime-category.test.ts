/**
 * @fileoverview A category range can mix a cached all-crime month and a narrower upstream response.
 * @module tests/tools/cached-crime-category.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { boundaryBody, crimeRecord, jsonOk } from '../fixtures/police-api-upstream.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';

describe('category follow-up on a neighbourhood', () => {
  const h = useToolHarness();

  it('filters both months before counting and requests only the missing month by category', async () => {
    const input = {
      area: 'neighbourhood',
      force: 'leicestershire',
      neighbourhood_id: 'NX01',
    } as const;
    const july = crimeRecord({ month: '2026-07', id: 41 });
    const august = crimeRecord({ month: '2026-08', id: 42, persistent_id: 'b'.repeat(64) });
    h.upstream
      .route('GET', '/leicestershire/NX01/boundary', jsonOk(boundaryBody()))
      .route(
        'POST',
        '/crimes-street/all-crime',
        jsonOk([july, crimeRecord({ month: '2026-07', category: 'drugs', id: 43 })]),
      )
      .route('POST', '/crimes-street/burglary', jsonOk([august]));
    const all = await settle(runToolContract(searchCrimesTool, { ...input, month: '2026-07' }));
    expect(all.structuredContent).toMatchObject({ total: 2 });
    const result = await settle(
      runToolContract(searchCrimesTool, {
        ...input,
        month_from: '2026-07',
        month: '2026-08',
        category: 'Burglary',
        street_name_contains: 'Example',
        outcome: 'Under_investigation',
        limit: 1,
        offset: 1,
      }),
    );
    expect(h.upstream.callsTo('/crimes-street/burglary')).toHaveLength(1);
    expect(h.upstream.callsTo('/crimes-street/burglary')[0]?.body).toContain('date=2026-08');
    expect(result.structuredContent).toMatchObject({
      total: 2,
      unfiltered_total: 2,
      shown: 1,
      crimes: [{ id: '42' }],
      by_month: [
        { month: '2026-07', total: 1 },
        { month: '2026-08', total: 1 },
      ],
      by_category: [{ value: 'burglary', count: 2 }],
      top_locations: [{ count: 2 }],
    });
    const text = JSON.stringify(result.content);
    expect(text).toContain('2026-07');
    expect(text).toContain('2026-08');
    expect(text).toContain('burglary');
    expect(text).not.toContain('drugs');
  });
});
