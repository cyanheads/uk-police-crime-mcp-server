/**
 * @fileoverview Optional archive evidence for API results, and publication
 * checks shared with searches that read historical street files directly.
 * @module mcp-server/tools/publication
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { AreaKind } from '@/services/police-api/area.js';
import { coverageNotes, forceGaps, publishesNothing } from '@/services/police-api/known-gaps.js';
import type { PoliceApiService } from '@/services/police-api/police-api-service.js';
import type { ArchiveIndex } from '@/services/police-api/police-archive.js';
import type { Availability, CallBudget } from '@/services/police-api/types.js';
import { inline } from './format-helpers.js';

const UNAVAILABLE =
  'Crime and outcome publication could not be checked against the archive. Try again later.';

/** Keep the primary API result when a supplemental read fails. Never swallow cancellation. */
export async function publicationIndex(
  service: PoliceApiService,
  ctx: Context,
  budget: CallBudget,
  availability?: Availability,
) {
  const limit = service.narrowBudget(budget, 10_000);
  try {
    const window = availability ?? (await service.getAvailability(ctx, limit));
    const index = await service.archive.latest(window.latest, ctx, limit);
    ctx.signal.throwIfAborted();
    return { ...index, apiMonths: window.months.map((row) => row.month) };
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    // An HTTP refusal on these fixed URLs says nothing about the requested force or profile.
    if (
      typeof error.data?.status !== 'number' &&
      ![
        JsonRpcErrorCode.ServiceUnavailable,
        JsonRpcErrorCode.Timeout,
        JsonRpcErrorCode.RateLimited,
        JsonRpcErrorCode.SerializationError,
      ].includes(error.code)
    )
      throw error;
    ctx.log.warning('Publication check unavailable', { code: error.code });
    return;
  }
}

/** Disclose unverified months even when the previous release could be read. */
export function publicationNotice(
  index: Awaited<ReturnType<typeof publicationIndex>>,
  months?: readonly string[],
) {
  if (!index) return UNAVAILABLE;
  const unknown = (months ?? index.apiMonths).filter((month) => !index.months.has(month));
  if (unknown.length)
    return `The ${index.release} archive does not cover ${unknown.join(', ')}. Crime and outcome publication could not be checked for those months.`;
  return;
}

/** Static limitations plus missing files in the release, excluding gaps already explained by a standing limitation. */
export function referenceGaps(force: string, index: ArchiveIndex | undefined) {
  const notes = [forceGaps(force, index)];
  if (index) {
    const months = [...index.months].sort();
    for (const aspect of ['crime', 'outcomes'] as const) {
      const files = (aspect === 'crime' ? index.street : index.outcomes).get(force);
      const absent = months.filter(
        (month) =>
          !files?.has(month) && (files?.size || !publishesNothing([force], aspect, [month])),
      );
      if (absent.length)
        notes.push(`No ${aspect} file for ${absent.join(', ')} in the ${index.release} archive.`);
    }
  }
  return notes.filter(Boolean).join(' ') || undefined;
}

/** Only present files contribute to a force's baseline. Compare bytes before rounding the displayed percentage. */
function smallFileNote(index: ArchiveIndex, force: string, month: string) {
  const files = index.street.get(force);
  const file = files?.get(month);
  if (!files || !file) return;
  const sizes = [...files.values()].map((entry) => entry.sizeBytes).sort((a, b) => a - b);
  const lower = sizes[Math.floor((sizes.length - 1) / 2)];
  const upper = sizes[Math.floor(sizes.length / 2)];
  if (lower === undefined || upper === undefined) return;
  const median = (lower + upper) / 2;
  if (file.sizeBytes >= median / 2) return;
  const percent = Number(((file.sizeBytes * 100) / median).toPrecision(4));
  return `The ${inline(force)} crime file for ${month} is ${percent}% of its median uncompressed monthly size in the ${index.release} archive. Coverage may be incomplete.`;
}

/** Check the exact release used for each month. A known omission outweighs any unknowns. */
export function searchPublication(
  aspect: 'crime' | 'outcomes',
  forces: readonly string[],
  months: readonly string[],
  incomplete: boolean,
  indexes: ReadonlyMap<string, ArchiveIndex>,
  area: AreaKind,
) {
  const flags = new Map<string, boolean | undefined>();
  const notes: string[] = [];
  const silentMonths = new Set<string>();
  const unknown: string[] = [];
  const listing = aspect === 'crime' ? 'street' : 'outcomes';
  for (const month of months) {
    const index = indexes.get(month);
    if (!index?.months.has(month)) {
      flags.set(month, undefined);
      if (forces.length) unknown.push(month);
      if (!incomplete && publishesNothing(forces, aspect, [month])) silentMonths.add(month);
      continue;
    }
    const missing = forces.filter((force) => !index[listing].get(force)?.has(month));
    flags.set(month, missing.length ? false : forces.length && !incomplete ? true : undefined);
    if (!incomplete && forces.length && missing.length === forces.length) silentMonths.add(month);
  }
  for (const force of forces) {
    const missing: string[] = [];
    const applicable: string[] = [];
    for (const month of months) {
      const index = indexes.get(month);
      if (index?.months.has(month)) {
        if (!index[listing].get(force)?.has(month)) missing.push(month);
        else if (publishesNothing([force], aspect, [month])) continue;
      }
      applicable.push(month);
    }
    if (missing.length && !publishesNothing([force], aspect, missing))
      notes.push(
        `${inline(force)} has not published ${aspect} data for ${missing.join(', ')} in the police archive.`,
      );
    if (area === 'force' && force === 'northern-ireland') {
      notes.push(
        'Northern Ireland archive records can lack LSOA and outcome information. Their persistent IDs do not reliably resolve in ukcrime_get_crime_outcomes.',
      );
    } else if (applicable.length) notes.push(...coverageNotes(force, [aspect], applicable));
    if (area !== 'force_unplaced' && area !== 'force')
      notes.push(...coverageNotes(force, ['locations'], months));
    if (
      area === 'force' &&
      force === 'avon-and-somerset' &&
      coverageNotes(force, ['locations'], months).length
    )
      notes.push(
        'Some Avon and Somerset crimes lack coordinates from 2015-10. The force count includes unplaced records.',
      );
    if (aspect === 'crime') {
      notes.push(...coverageNotes(force, ['asb'], months));
      for (const month of months) {
        const index = indexes.get(month);
        if (!index?.months.has(month)) continue;
        const note = smallFileNote(index, force, month);
        if (note) notes.push(note);
      }
    }
  }
  if (unknown.length)
    notes.push(`Publication could not be checked for ${unknown.join(', ')}. Try again later.`);
  const values = [...flags.values()];
  const published = values.includes(false)
    ? false
    : values.every((value) => value === true)
      ? true
      : undefined;
  return { notes, flags, published, silentMonths, silent: silentMonths.size === months.length };
}
