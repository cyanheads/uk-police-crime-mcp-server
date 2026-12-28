/**
 * @fileoverview Fetch crime rows and the corresponding publication evidence. Whole-force
 * queries must branch before the API target collapses both force arms to one.
 * @module mcp-server/tools/crime-window
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import type { ArchiveCrime } from '@/services/police-api/archive-crimes.js';
import { type AreaSpec, type AreaTarget, crimesQuery } from '@/services/police-api/area.js';
import type { PoliceApiService } from '@/services/police-api/police-api-service.js';
import type { ArchiveIndex } from '@/services/police-api/police-archive.js';
import type { CallBudget, CrimeRecord } from '@/services/police-api/types.js';
import { fetchMonths, type MonthWindow, type RangeRun, runAreaWindow } from './area-search.js';
import { publicationIndex } from './publication.js';

const POINT_TOO_LARGE =
  "A 1-mile circle here holds too many crimes for data.police.uk to answer (it can refuse an area holding more than about 10,000); search area 'polygon' with a smaller ring around the point.";

/** A single search reads either API rows or archive rows. */
export type Crime = CrimeRecord | ArchiveCrime;

/** Keep the API area requests and archive reads under the same month and budget checks. */
export async function crimeWindow(
  spec: AreaSpec,
  window: MonthWindow,
  slug: string,
  service: PoliceApiService,
  ctx: Context,
  budget: CallBudget,
): Promise<{ run: RangeRun<Crime>; indexes: ReadonlyMap<string, ArchiveIndex> }> {
  const indexes = new Map<string, ArchiveIndex>();
  if (spec.kind !== 'force') {
    const query = (target: AreaTarget, queried: string) => ({
      ...crimesQuery(target, slug, queried),
      ...(spec.kind === 'point' ? { tooLargeHint: POINT_TOO_LARGE } : {}),
    });
    const [run, index] = await Promise.all([
      runAreaWindow(
        spec,
        window,
        query,
        (crime) => crime.location?.map_point,
        service,
        ctx,
        budget,
      ),
      publicationIndex(service, ctx, budget, window.availability),
    ]);
    if (index) for (const month of window.months) indexes.set(month, index);
    return { run, indexes };
  }
  const force = spec.force;
  const categories = await service.getCategories(ctx, budget);
  const load = async (month: string) => {
    const { index, value, weight } = await service.archive.crimes(
      force,
      month,
      window.availability,
      categories,
      ctx,
      budget,
    );
    indexes.set(month, index);
    return { kind: 'found' as const, value, weight };
  };
  const result =
    window.from === undefined
      ? {
          kind: 'ok' as const,
          months: [{ month: window.month, records: (await load(window.month)).value }],
        }
      : await fetchMonths(window.months, load, service, budget);
  if (result.kind !== 'ok') return { run: result, indexes };
  return { run: { ...result, forces: [force], target: { kind: 'force', force } }, indexes };
}
