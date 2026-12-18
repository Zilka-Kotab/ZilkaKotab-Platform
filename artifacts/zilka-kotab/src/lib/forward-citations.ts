import type { ForwardCitationSummary } from './api-portal';

/** "—" means not retrieved; 0 means checked and none found. */
export function citationLabel(citations: ForwardCitationSummary | null | undefined) {
  return citations ? String(citations.count) : '—';
}

export function citationsInRange(count: number | null, minimum: number | null, maximum: number | null) {
  return (minimum === null || (count !== null && count >= minimum))
    && (maximum === null || (count !== null && count <= maximum));
}

export function compareCitations(left: number | null, right: number | null) {
  return (left ?? -1) - (right ?? -1);
}
