/**
 * OrbiS — Narration model + prompt template (THE future-model seam)
 *
 * ┌─────────────────────────────────────────────────────────────────────┐
 * │ FINE-TUNED MODEL DROP-IN SEAM                                       │
 * │ A future fine-tuned narrator replaces the base model by editing     │
 * │ ONLY this file: NARRATION_MODEL (id/dtype/generation params) and,   │
 * │ if the fine-tune bakes the persona in, the prompt builders below    │
 * │ (e.g. collapse systemPromptFor() to a fixed tag). Nothing else in   │
 * │ the app changes: the worker, the bus, the engine, the validator and │
 * │ the offline pack generator all import from here.                    │
 * └─────────────────────────────────────────────────────────────────────┘
 *
 * Shared by:
 *   - js/workers/ai-worker.js            (on-device generation)
 *   - js/narration-engine.js             (prompt building per place)
 *   - tools/generate-narrations/*        (offline pack generation)
 * so on-device and offline narrations can never drift apart.
 */

/** The on-device narration model and its generation envelope. */
export const NARRATION_MODEL = {
  id: 'onnx-community/Qwen2.5-0.5B-Instruct',
  dtype: 'q4',       // 4-bit MatMulNBits weights, fp32 activations (WASM-friendly)
  device: 'wasm',    // deterministic; WebGPU in Android WebViews is a lottery
  generation: {
    max_new_tokens: 90,
    do_sample: false,          // deterministic → same place, same text, cacheable
    repetition_penalty: 1.05,  // higher values push the model off source tokens
    return_full_text: false,
  },
};

/**
 * Genre personas — one narration PER PLACE (same granularity as the shipped
 * packs and the per-Q-id cache).
 */
export const GENRE_PERSONAS = {
  war:
    'Sei un cronista epico di battaglie: racconta con tono drammatico strategie,'
    + ' schieramenti e impatto degli eventi bellici legati a questo luogo.',
  biography:
    'Sei un biografo intimo e umano: racconta in stile di cronaca personale le vite,'
    + ' le lotte e l\'eredità legate a questo luogo.',
  love:
    'Sei un narratore romantico e lirico: racconta amori storici, alleanze dinastiche,'
    + ' tragedie e intrighi di corte legati a questo luogo.',
  folklore:
    'Sei un cantastorie mistico e misterioso: racconta attingendo alle tradizioni'
    + ' popolari e alle antiche leggende legate a questo luogo.',
  heritage:
    'Sei una guida turistica italiana colta ed evocativa: racconta questo luogo'
    + ' storico e ciò che rappresenta.',
};

/**
 * Binding output rules. The automatic validator (narration-validator.js) is
 * the enforcement layer; these instructions just raise the base rate of
 * compliant generations.
 */
export const ANTI_HALLUCINATION_RULES = `
Regole vincolanti:
1. Scrivi in italiano UN SOLO paragrafo di 2-3 frasi (massimo 70 parole), senza titoli né elenchi.
2. Usa ESCLUSIVAMENTE i fatti forniti nei dati del luogo (nome, anno, descrizione, classe, "parte di").
3. NON inventare MAI date, nomi, numeri, eventi o aneddoti non presenti nei dati. Se l'anno non è indicato, non citare alcuna data. Se un dettaglio non c'è, non colmarlo.
4. Puoi usare linguaggio evocativo e d'atmosfera (è narrazione, non una scheda), ma ogni affermazione fattuale deve derivare dai dati.
5. Non usare formule come "secondo i dati" o "le informazioni fornite": scrivi come se raccontassi a un viandante.
6. Rispondi SOLO con il paragrafo, nient'altro.`.trim();

/**
 * System prompt for a place's genre.
 * @param {string} genre
 * @returns {string}
 */
export function systemPromptFor(genre) {
  const persona = GENRE_PERSONAS[genre] || GENRE_PERSONAS.heritage;
  return `${persona}\n\n${ANTI_HALLUCINATION_RULES}`;
}

/**
 * User message: the place's facts as labelled key-value lines. The rigid
 * format anchors small models to the provided facts, and the validator
 * parses these same fields as its source-of-truth whitelist.
 * @param {{name:string, description:string|null, year:string|null, partOf:string|null}} fact
 * @returns {string}
 */
export function userPromptFor(fact) {
  const lines = [
    `Nome: ${fact.name}`,
    `Anno: ${fact.year || 'non indicato'}`,
    `Descrizione: ${fact.description || 'nessuna descrizione disponibile'}`,
  ];
  if (fact.partOf) lines.push(`Parte di: ${fact.partOf}`);
  return lines.join('\n');
}
