/**
 * @fileoverview Cache and range limits shared by API and archive searches.
 * @module services/police-api/area-limits
 */

/** Maximum weight held by a range or a single cached month, one quarter of the area cache. */
export const RANGE_MAX_WEIGHT = 32 * 1024 * 1024;
