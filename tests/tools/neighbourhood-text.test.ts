/**
 * @fileoverview Decoded names and web destinations through both neighbourhood tools.
 * @module tests/tools/neighbourhood-text.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { findNeighbourhoodTool } from '@/mcp-server/tools/definitions/find-neighbourhood.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { jsonOk, neighbourhoodDetailBody } from '../fixtures/police-api-upstream.js';
import { neighbourhoodRoutes } from '../fixtures/police-api-upstream-w3.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';

describe('force-written neighbourhood text', () => {
  const h = useToolHarness();
  it.each(['Bon-y-maen', 'Bôn-y-maen'])(
    'matches %s before paging and renders the decoded name',
    async (name_contains) => {
      h.upstream.route(
        'GET',
        '/leicestershire/neighbourhoods',
        jsonOk([{ id: 'NX01', name: 'B&ocirc;n-y-maen' }]),
      );
      const result = await settle(
        runToolContract(listReferenceTool, {
          topic: 'neighbourhoods',
          force: 'leicestershire',
          name_contains,
        }),
      );
      expect(result.structuredContent).toMatchObject({
        neighbourhoods: [{ id: 'NX01', name: 'Bôn-y-maen' }],
      });
      expect(JSON.stringify(result.content)).toContain('Bôn');
    },
  );

  it('returns profile text and link targets together', async () => {
    neighbourhoodRoutes(h.upstream).route(
      'GET',
      '/leicestershire/NX01',
      jsonOk(
        neighbourhoodDetailBody({
          name: 'B&ocirc;n-y-maen',
          description: '<p>See <a href="https://example.test/map">the map</a>.</p>',
        }),
      ),
    );
    const result = await settle(
      runToolContract(findNeighbourhoodTool, {
        force: 'leicestershire',
        neighbourhood_id: 'NX01',
        include: [],
      }),
    );
    expect(result.structuredContent).toMatchObject({
      neighbourhood: { name: 'Bôn-y-maen', description: 'See the map (https://example.test/map).' },
    });
    expect(JSON.stringify(result.content)).toContain('Bôn');
    expect(JSON.stringify(result.content)).toContain('example.test/map');
  });
});
