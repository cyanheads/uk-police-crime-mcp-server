/**
 * @fileoverview Shared link policy for force profiles and embedded anchors.
 * @module services/police-api/web-url
 */

/** Only absolute HTTP(S) destinations can reach a link a client might open. */
export function webUrl(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return;
  const protocol = URL.parse(trimmed)?.protocol;
  return protocol === 'http:' || protocol === 'https:' ? trimmed : undefined;
}
