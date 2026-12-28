/**
 * @fileoverview Parse one force's street CSV without inventing API-only IDs or outcome dates.
 * @module services/police-api/archive-crimes
 */
import { checkArchive } from './archive-zip.js';
import type { Category, CrimeRecord, MapPoint } from './types.js';

/** The publisher's street file carries a persistent Crime ID and a census district when known. */
export interface ArchiveCrime extends Omit<CrimeRecord, 'id' | 'location' | 'outcome'> {
  readonly district?: string;
  readonly location?: { readonly map_point: MapPoint; readonly street_name: string };
  readonly outcome?: { readonly name: string };
}

/** Historical category split into public order and possession of weapons in May 2013. */
export const DISORDER: Category = {
  name: 'Public disorder and weapons',
  slug: 'public-disorder-weapons',
};

const COLUMNS = [
  'Crime ID',
  'Month',
  'Reported by',
  'Falls within',
  'Longitude',
  'Latitude',
  'Location',
  'LSOA code',
  'LSOA name',
  'Crime type',
  'Last outcome category',
  'Context',
];

/** Walk quoted fields once. Doubled quotes escape a quote, line breaks inside quotes belong to the field. */
function* rows(csv: string) {
  let i = 0;
  while (i < csv.length) {
    const fields: string[] = [];
    for (;;) {
      checkArchive(fields.length < COLUMNS.length);
      if (csv[i] === '"') {
        const start = ++i;
        for (;;) {
          const quote = csv.indexOf('"', i);
          checkArchive(quote >= 0);
          i = quote + 1;
          if (csv[i] !== '"') break;
          i++;
        }
        fields.push(csv.slice(start, i - 1).replaceAll('""', '"'));
      } else {
        const start = i;
        while (i < csv.length && csv[i] !== ',' && csv[i] !== '\r' && csv[i] !== '\n') {
          checkArchive(csv[i] !== '"');
          i++;
        }
        fields.push(csv.slice(start, i));
      }
      if (csv[i] !== ',') break;
      i++;
    }
    if (csv[i] === '\r') i++;
    if (i < csv.length) checkArchive(csv[i++] === '\n');
    checkArchive(fields.length === COLUMNS.length);
    yield fields;
  }
}

/** Parse the published schema strictly, accepting blank optional values and preserving source order. */
export function parseStreetCsv(
  csv: string,
  month: string,
  categories: readonly Category[],
): readonly ArchiveCrime[] {
  const slugs = new Map(categories.map(({ name, slug }) => [name, slug]));
  slugs.set('Violent crime', 'violent-crime');
  slugs.set(DISORDER.name, DISORDER.slug);
  const records: ArchiveCrime[] = [];
  const input = rows(csv.replace(/[\u{E0000}-\u{E007F}]/gu, ''));
  const header = input.next().value;
  checkArchive(header && COLUMNS.every((column, i) => header[i] === column));
  for (const fields of input) {
    const [pid, recorded, , , lng, lat, street, , lsoa, label, outcome, context] = fields;
    const category = label && slugs.get(label);
    checkArchive(recorded === month && category && (!pid || /^[0-9a-f]{64}$/i.test(pid)));
    const latitude = Number(lat);
    const longitude = Number(lng);
    checkArchive(
      Boolean(lat) === Boolean(lng) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180,
    );
    const mapped = latitude !== 0 || longitude !== 0;
    const district = lsoa?.replace(/ \d{3}[A-Z]$/, '').trim();
    records.push({
      category,
      month,
      ...(district ? { district } : {}),
      ...(pid ? { persistent_id: pid } : {}),
      ...(mapped
        ? {
            location: {
              street_name: street?.trim() ? street : '(not recorded)',
              map_point: { latitude, longitude },
            },
          }
        : {}),
      ...(outcome?.trim() ? { outcome: { name: outcome } } : {}),
      ...(context?.trim() ? { context } : {}),
    });
  }
  return records;
}
