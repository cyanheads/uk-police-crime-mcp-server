/**
 * @fileoverview Minimal real data.police.uk record slices captured 2026-12-23
 * for shared-`persistent_id` and multi-outcome same-`crime.id` regression tests:
 * Bristol `2026-04` shoplifting pair (`83aeb4...`), Bristol `2026-04` burglary
 * triple (`8b0eab...`), Bristol `2026-04` outcomes-at-location multi-row same
 * `crime.id` (`132050225` ×4) and lone `134798144`, and `/outcomes-for-crime`
 * for `83aeb4...` (returns only `134798143`). Public street-level crime records
 * with anonymised map points; no personal data or officer names.
 * @module tests/fixtures/shared-persistent-ids
 */

/** Shared persistent_id carried by two distinct Bristol 2026-04 shoplifting crimes. */
export const BRISTOL_SHOPLIFTING_SHARED_PID =
  '83aeb4db16e9fa3eac9e623390c805a50764c573972481580d4cba6f6f753105';

/** Unique persistent_id carried by a single Bristol 2026-04 shoplifting crime. */
export const BRISTOL_SHOPLIFTING_UNIQUE_PID =
  '494fa12184a9c7a36b9e0251c2eb1ee4f3727c2ae50e4dd0db9abd38e35455bc';

/** Shared persistent_id carried by three distinct Bristol 2026-04 burglary crimes. */
export const BRISTOL_BURGLARY_TRIPLE_PID =
  '8b0eabb1e47cf978deda09a260a504d3405061a22dabd077e5b22e3c080f7a5f';

/** persistent_id carried by four outcome rows for the same crime.id (132050225). */
export const BRISTOL_MULTI_OUTCOME_SAME_CRIME_PID =
  'b4fff8654c57a87862408f83ea8f5100bfcb1eee0705361f440902cd13024747';

/** Real Bristol 2026-04 shoplifting pair (Champion Square + Tucker Street) plus one unique shoplifting crime. */
export const bristolShopliftingPairBody = () => [
  {
    category: 'shoplifting',
    location_type: 'Force',
    location: {
      latitude: '51.457900',
      street: { id: 2_279_440, name: 'On or near Champion Square' },
      longitude: '-2.583168',
    },
    context: '',
    outcome_status: { category: 'Status update unavailable', date: '2026-08' },
    persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
    id: 134_798_143,
    location_subtype: '',
    month: '2026-04',
  },
  {
    category: 'shoplifting',
    location_type: 'Force',
    location: {
      latitude: '51.458521',
      street: { id: 2_279_437, name: 'On or near Tucker Street' },
      longitude: '-2.583090',
    },
    context: '',
    outcome_status: { category: 'Court result unavailable', date: '2026-10' },
    persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
    id: 134_798_144,
    location_subtype: '',
    month: '2026-04',
  },
  {
    category: 'shoplifting',
    location_type: 'Force',
    location: {
      latitude: '51.454404',
      street: { id: 2_278_780, name: 'On or near Shopping Area' },
      longitude: '-2.593529',
    },
    context: '',
    outcome_status: { category: 'Status update unavailable', date: '2026-08' },
    persistent_id: BRISTOL_SHOPLIFTING_UNIQUE_PID,
    id: 134_787_049,
    location_subtype: '',
    month: '2026-04',
  },
];

/** Real Bristol 2026-04 burglary triple sharing one persistent_id across two streets and two outcomes. */
export const bristolBurglaryTripleBody = () => [
  {
    category: 'burglary',
    location_type: 'Force',
    location: {
      latitude: '51.455795',
      street: { id: 2_278_491, name: 'On or near Colston Street' },
      longitude: '-2.597548',
    },
    context: '',
    outcome_status: { category: 'Status update unavailable', date: '2026-08' },
    persistent_id: BRISTOL_BURGLARY_TRIPLE_PID,
    id: 134_787_678,
    location_subtype: '',
    month: '2026-04',
  },
  {
    category: 'burglary',
    location_type: 'Force',
    location: {
      latitude: '51.455795',
      street: { id: 2_278_491, name: 'On or near Colston Street' },
      longitude: '-2.597548',
    },
    context: '',
    outcome_status: { category: 'Status update unavailable', date: '2026-08' },
    persistent_id: BRISTOL_BURGLARY_TRIPLE_PID,
    id: 134_787_679,
    location_subtype: '',
    month: '2026-04',
  },
  {
    category: 'burglary',
    location_type: 'Force',
    location: {
      latitude: '51.456219',
      street: { id: 2_278_636, name: 'On or near Christmas Street' },
      longitude: '-2.595654',
    },
    context: '',
    outcome_status: { category: 'Awaiting court outcome', date: '2026-05' },
    persistent_id: BRISTOL_BURGLARY_TRIPLE_PID,
    id: 134_787_680,
    location_subtype: '',
    month: '2026-04',
  },
];

/** Real Bristol 2026-04 outcomes-at-location rows: 4 outcome rows for the same crime.id (132050225) plus lone 134798144. */
export const bristolSameCrimeOutcomesBody = () => [
  ...Array.from({ length: 4 }, () => ({
    category: { code: 'court-result-unavailable', name: 'Court result unavailable' },
    date: '2026-10',
    person_id: null,
    crime: {
      category: 'vehicle-crime',
      location_type: 'Force',
      location: {
        latitude: '51.448129',
        street: { id: 2_279_347, name: 'On or near Parking Area' },
        longitude: '-2.584310',
      },
      context: '',
      persistent_id: BRISTOL_MULTI_OUTCOME_SAME_CRIME_PID,
      id: 132_050_225,
      location_subtype: 'PARKING',
      month: '2025-10',
    },
  })),
  {
    category: { code: 'court-result-unavailable', name: 'Court result unavailable' },
    date: '2026-10',
    person_id: null,
    crime: {
      category: 'shoplifting',
      location_type: 'Force',
      location: {
        latitude: '51.458521',
        street: { id: 2_279_437, name: 'On or near Tucker Street' },
        longitude: '-2.583090',
      },
      context: '',
      persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
      id: 134_798_144,
      location_subtype: 'ROAD',
      month: '2026-04',
    },
  },
];

/** Real `/outcomes-for-crime/83aeb4...` response: returns only 134798143 (Champion Square), hiding 134798144. */
export const bristolOutcomesForSharedPidBody = () => ({
  outcomes: [
    {
      category: { code: 'under-investigation', name: 'Under investigation' },
      date: '2026-04',
      person_id: null,
    },
    {
      category: { code: 'status-update-unavailable', name: 'Status update unavailable' },
      date: '2026-07',
      person_id: null,
    },
  ],
  crime: {
    category: 'shoplifting',
    location_type: 'Force',
    location: {
      latitude: '51.457900',
      street: { id: 2_279_440, name: 'On or near Champion Square' },
      longitude: '-2.583168',
    },
    context: '',
    persistent_id: BRISTOL_SHOPLIFTING_SHARED_PID,
    id: 134_798_143,
    location_subtype: '',
    month: '2026-04',
  },
});
