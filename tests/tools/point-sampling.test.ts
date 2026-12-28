/**
 * @fileoverview Point sampling shares the API pacer and the search's lookup deadline.
 * @module tests/tools/point-sampling.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { searchCrimesTool } from '@/mcp-server/tools/definitions/search-crimes.tool.js';
import { searchOutcomesTool } from '@/mcp-server/tools/definitions/search-outcomes.tool.js';
import { searchStopsTool } from '@/mcp-server/tools/definitions/search-stops.tool.js';
import {
  emptyArrayOk,
  hang,
  jsonOk,
  locateBody,
  stopsBody,
} from '../fixtures/police-api-upstream.js';
import { settle, useToolHarness } from '../fixtures/service-harness.js';

const point = { area: 'point', lat: 52.62, lng: -1.1398, month: '2026-08' } as const;
const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

describe('point sampling under load', () => {
  const h = useToolHarness();
  it('preserves every primary response over 72 distinct points at 800 ms intervals', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
    h.upstream.route('GET', '/stops-street', jsonOk(stopsBody()));
    const jobs = Array.from({ length: 72 }, (_, i) =>
      new Promise<void>((resolve) => setTimeout(resolve, i * 800)).then(() =>
        runToolContract(searchStopsTool, { ...point, lat: point.lat + i / 1000 }),
      ),
    );
    const results = await settle(Promise.all(jobs), 100);
    expect(h.upstream.count('/stops-street')).toBe(72);
    expect(results[0]?.structuredContent).toMatchObject({ force_published: true });
    expect(results.some((row) => text(row).includes("circle's 5 sample points"))).toBe(true);
    for (const row of results) {
      expect(row.structuredContent).toMatchObject({
        total: 6,
        area: { located_force: 'leicestershire' },
      });
      if (text(row).includes("circle's 5 sample points")) {
        expect(row.structuredContent).not.toHaveProperty('force_published');
        expect(row.structuredContent).toMatchObject({
          notice: expect.stringContaining('retry the lookup'),
        });
      }
    }
  });

  it('serves complete circles on sequential searches even after repeated cache hits', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', (request) =>
      jsonOk(
        locateBody({
          force:
            new URL(request.url).searchParams.get('q') === '51.527773,-0.088600'
              ? 'metropolitan'
              : 'leicestershire',
        }),
      )(request),
    );
    h.upstream.route('GET', '/stops-street', emptyArrayOk);
    for (let i = 0; i < 5; i++) await settle(runToolContract(searchStopsTool, point));
    expect(h.upstream.count('/locate-neighbourhood')).toBe(5);
    const bank = await settle(
      runToolContract(searchStopsTool, { ...point, lat: 51.5133, lng: -0.0886 }),
    );
    expect(h.upstream.count('/locate-neighbourhood')).toBe(10);
    expect(bank.structuredContent).toMatchObject({ force_published: false });
    expect(text(bank)).toContain('Metropolitan Police Service has not published');
  });

  it('spends one ten-second budget on the samples and a hung name lookup', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', (request) =>
      jsonOk(
        locateBody({
          force:
            new URL(request.url).searchParams.get('q') === '52.620000,-1.139800'
              ? 'leicestershire'
              : 'metropolitan',
        }),
      )(request),
    );
    h.upstream.route('GET', '/stops-street', jsonOk(stopsBody()));
    h.upstream.route('GET', '/forces', hang);
    const start = Date.now();
    const result = await settle(runToolContract(searchStopsTool, point));
    expect(Date.now() - start).toBeLessThanOrEqual(10_000);
    expect(h.upstream.count('/forces')).toBe(1);
    expect(result.structuredContent).toMatchObject({
      total: 6,
      force_published: false,
      notice: expect.stringContaining('metropolitan has not published'),
    });
    expect(text(result)).toContain('metropolitan has not published');
  });

  it('propagates caller cancellation during a force-name lookup', async () => {
    const controller = new AbortController();
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody({ force: 'metropolitan' })));
    h.upstream.route('GET', '/stops-street', emptyArrayOk);
    h.upstream.route('GET', '/forces', (request) => {
      setTimeout(() => controller.abort(), 50);
      return hang(request);
    });
    const result = await settle(
      runToolContract(searchStopsTool, point, { context: { signal: controller.signal } }),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).not.toContain('has not published');
  });

  it('uses an already cached name even after a long primary read exhausts the lookup budget', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody({ force: 'metropolitan' })));
    h.upstream.route('GET', '/stops-street', async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      return emptyArrayOk(request);
    });
    const first = await settle(runToolContract(searchStopsTool, point));
    expect(text(first)).toContain('metropolitan has not published');
    expect(h.upstream.count('/forces')).toBe(0);
    h.upstream.route('GET', '/stops-force', emptyArrayOk);
    await settle(
      runToolContract(searchStopsTool, { area: 'force', force: 'metropolitan', month: '2026-08' }),
    );
    const second = await settle(runToolContract(searchStopsTool, { ...point, lat: 52.7 }));
    expect(text(second)).toContain('Metropolitan Police Service has not published');
    expect(h.upstream.count('/forces')).toBe(1);
  });

  it('joins in-flight samples of the same point even under contention', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
    h.upstream.route('GET', '/stops-street', emptyArrayOk);
    const twins = await settle(
      Promise.all([
        runToolContract(searchStopsTool, point),
        runToolContract(searchStopsTool, point),
      ]),
    );
    expect(h.upstream.count('/locate-neighbourhood')).toBe(5);
    for (const answer of twins)
      expect(answer.structuredContent).toMatchObject({ force_published: true });
  });

  it('discloses skipped edges across tools, retaining cached samples and retrying after a quiet window', async () => {
    h.upstream.route('GET', '/locate-neighbourhood', jsonOk(locateBody()));
    h.upstream.route('GET', '/stops-street', emptyArrayOk);
    h.upstream.route('GET', '/outcomes-at-location', emptyArrayOk);
    h.upstream.route('GET', '/crimes-street/all-crime', emptyArrayOk);
    const [stops, crimes, outcomes] = await settle(
      Promise.all([
        runToolContract(searchStopsTool, point),
        runToolContract(searchCrimesTool, { ...point, lat: 52.75 }),
        runToolContract(searchOutcomesTool, { ...point, lat: 52.8 }),
      ]),
    );
    const all = [stops, crimes, outcomes];
    expect(h.upstream.count('/locate-neighbourhood')).toBe(7);
    for (const row of all)
      expect(row.structuredContent).toMatchObject({
        total: 0,
        area: { located_force: 'leicestershire' },
      });
    expect(all.filter((row) => text(row).includes("circle's 5 sample points"))).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    const repeated = await settle(runToolContract(searchCrimesTool, { ...point, lat: 52.75 }));
    expect(repeated.structuredContent).toMatchObject({ force_published: true });
    expect(text(repeated)).not.toContain("circle's 5 sample points");
  });
});
