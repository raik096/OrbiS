/**
 * Region catalogue for the narration generator.
 *
 * Add a city by adding an entry here, then run:
 *   node tools/generate-narrations/generate.mjs <region-id>
 *
 * radiusKm is the Wikidata around-search radius from the center point.
 * limit caps how many places are fetched (proximity-sorted server-side),
 * which directly caps LLM cost per run.
 */
export const REGIONS = {
  firenze: {
    label: 'Firenze — centro storico',
    lat: 43.7696,
    lng: 11.2558,
    radiusKm: 1.5,
    limit: 60,
  },
  // roma:    { label: 'Roma — centro',    lat: 41.8902, lng: 12.4922, radiusKm: 2, limit: 80 },
  // bologna: { label: 'Bologna — centro', lat: 44.4938, lng: 11.3430, radiusKm: 1.5, limit: 60 },
};
