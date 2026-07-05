/**
 * OrbiS — Genre display labels (single source of truth)
 *
 * Italian icon + label for each narrative genre (see the classifier in
 * js/api/wikidata-radar.js). Shared by the radar panel, the discovery
 * notifications and the directional radar — extend HERE, nowhere else.
 */
export const GENRE_LABELS = {
  war:       { icon: '⚔️', label: 'Cronaca di guerra' },
  biography: { icon: '🖋️', label: 'Vite illustri' },
  love:      { icon: '💞', label: 'Amori e dinastie' },
  folklore:  { icon: '🌙', label: 'Miti e leggende' },
  heritage:  { icon: '🏛️', label: 'Patrimonio storico' },
};

/** Safe lookup with the heritage fallback. */
export function genreLabel(genre) {
  return GENRE_LABELS[genre] || GENRE_LABELS.heritage;
}
