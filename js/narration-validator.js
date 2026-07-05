/**
 * OrbiS — Narration Validator (the automatic reviewer)
 *
 * Runs on every on-device generation BEFORE it is shown or cached. There is
 * no human in this loop: a rejected text falls back to the place's Wikidata
 * description (or template) and is NEVER cached, so a later attempt retries.
 *
 * Detection strategy — whitelist, not blacklist. The source facts for the
 * place (name, year, description, partOf, genre labels) define the universe
 * of allowed factual tokens:
 *
 *   1. NUMBERS & DATES: every digit-run in the text (incl. years, "a.C.",
 *      centuries in Roman numerals) must literally appear in the source
 *      facts. "1299" allowed if year=1299; "martedì 30 agosto" rejected
 *      because "30" isn't in the facts.
 *   2. PROPER NAMES: every capitalized token NOT at sentence start must
 *      appear in the source facts (case-insensitive, accent-normalized,
 *      with a small stemming tolerance for Italian inflections). Sentence-
 *      initial capitals are exempt (Italian capitalizes them regardless).
 *
 * KNOWN RISKS, stated honestly:
 *   - False positives (good text rejected): true-but-unsourced entities
 *     ("l'Arno" near Ponte Vecchio when facts don't mention the river),
 *     spelled-out numbers ("settecento anni") are NOT flagged but their
 *     digit forms are, so the model citing a correct derived digit ("oltre
 *     700 anni" from year 1299) is rejected. Cost: a description fallback —
 *     acceptable for a history app.
 *   - False negatives (bad text passes): inventions carrying no capitals or
 *     digits ("l'orologio più grande del mondo"), wrong RELATIONSHIPS
 *     between whitelisted entities ("X costruì Y"), and spelled-out invented
 *     numbers ("trecento soldati"). The validator guards identifiers, not
 *     semantics — that residual risk is inherent to automatic checking.
 */

/** Italian words that are capitalized mid-sentence without being names. */
const CAP_STOPWORDS = new Set([
  // Months / weekdays sometimes capitalized by models
  'gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio',
  'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre',
  'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato', 'domenica',
  // Frequent sentence-ish connectors models capitalize spuriously
  'chi', 'qui', 'ogni', 'oggi', 'inoltre', 'infine', 'tuttavia',
  // DELIBERATE false-positive whitelist: nation-level context the model
  // appends to almost every Italian place ("…, Italia"). True-but-unsourced
  // at this granularity is not an invented fact; without this exemption the
  // validator rejected the majority of otherwise-compliant generations
  // (measured live: repeated "invented-name:Italia" rejections).
  'italia', 'italiano', 'italiana',
]);

const strip = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Tolerant containment: token appears in the source text, allowing a short
 * Italian inflection tail (palazzo/palazzi, fiorentina/fiorentino).
 */
function inSource(token, sourceNorm) {
  const t = strip(token);
  if (t.length <= 2) return true;
  if (sourceNorm.includes(t)) return true;
  const stem = t.slice(0, Math.max(4, t.length - 2));
  return sourceNorm.includes(stem);
}

/**
 * Validate a generated narration against its place's source facts.
 *
 * @param {string} text - generated narration
 * @param {{name:string, description?:string, year?:string|null, partOf?:string|null}} fact
 * @returns {{ok: boolean, reasons: string[]}}
 */
export function validateNarration(text, fact) {
  const reasons = [];
  if (!text || text.trim().length < 20) {
    return { ok: false, reasons: ['too-short'] };
  }

  // The whitelist universe: everything the model was given.
  const source = [fact.name, fact.description, fact.year, fact.partOf, 'a.C.', 'd.C.']
    .filter(Boolean).join(' ');
  const sourceNorm = strip(source);
  const sourceDigits = new Set((source.match(/\d+/g) || []));

  // ---- Rule 1: numbers & dates ----
  for (const num of text.match(/\d+/g) || []) {
    // Normalize leading zeros ("0082" in facts vs "82" in text and vice versa)
    const canonical = String(parseInt(num, 10));
    const allowed = [...sourceDigits].some((d) => String(parseInt(d, 10)) === canonical);
    if (!allowed) reasons.push(`invented-number:${num}`);
  }
  // Roman-numeral centuries ("XIII secolo") count as dates too.
  for (const m of text.matchAll(/\b([IVXLCDM]{2,})\s+secolo/gi)) {
    if (!sourceNorm.includes(strip(m[1]))) reasons.push(`invented-century:${m[1]}`);
  }

  // ---- Rule 2: proper names (capitalized tokens not at sentence start) ----
  // Sentence starts: beginning of text or after . ! ? … followed by spaces.
  const sentenceStartIdx = new Set([0]);
  for (const m of text.matchAll(/[.!?…]\s+/g)) {
    sentenceStartIdx.add(m.index + m[0].length);
  }

  for (const m of text.matchAll(/\p{Lu}[\p{L}'’-]+/gu)) {
    if (sentenceStartIdx.has(m.index)) continue;          // sentence-initial
    const word = m[0];
    if (CAP_STOPWORDS.has(strip(word))) continue;
    if (!inSource(word, sourceNorm)) reasons.push(`invented-name:${word}`);
  }

  return { ok: reasons.length === 0, reasons };
}
