#!/usr/bin/env node
/**
 * OrbiS — Offline Narration Generator
 *
 * Standalone Node tool (NOT part of the app bundle or runtime). Fetches every
 * historical place in a region from Wikidata — reusing the app's own SPARQL
 * builder and parser so fields and genre classification match exactly — and
 * writes one short, genre-toned, fact-bound Italian narration per place into
 * public/narrations/pack-<region>.json, which the app ships as static data.
 *
 * Usage:
 *   node tools/generate-narrations/generate.mjs <region> [--force] [--facts-only] [--limit N]
 *
 * Env (see README.md):
 *   NARRATION_API_URL  — OpenAI-compatible /chat/completions endpoint
 *   NARRATION_API_KEY  — bearer token (optional for local servers)
 *   NARRATION_MODEL    — model name at that endpoint
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REGIONS } from './regions.mjs';
import { systemPromptFor, userPromptFor } from './personas.mjs';
// Reuse the APP's query builder + parser: same fields, same genre classifier.
import { buildQuery, parseBindings } from '../../js/api/wikidata-radar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');
const PACK_DIR = join(PROJECT_ROOT, 'public', 'narrations');

const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
const USER_AGENT = 'OrbiS-NarrationGenerator/1.0 (offline tool; https://github.com/raik096/OrbiS)';

/** Gentle pacing between LLM calls — most APIs rate-limit bursts. */
const LLM_DELAY_MS = 500;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const regionId = args.find((a) => !a.startsWith('--'));
const FORCE = args.includes('--force');
const FACTS_ONLY = args.includes('--facts-only');
const limitArg = args.indexOf('--limit');
const LIMIT_OVERRIDE = limitArg !== -1 ? parseInt(args[limitArg + 1], 10) : null;

if (!regionId || !REGIONS[regionId]) {
  console.error(`Usage: node tools/generate-narrations/generate.mjs <region> [--force] [--facts-only] [--limit N]`);
  console.error(`Known regions: ${Object.keys(REGIONS).join(', ')}`);
  process.exit(1);
}
const region = REGIONS[regionId];

// ---------------------------------------------------------------------------
// Wikidata fetch (same shape as the app)
// ---------------------------------------------------------------------------

async function fetchRegionFacts() {
  const limit = LIMIT_OVERRIDE ?? region.limit;
  const sparql = buildQuery(region.lat, region.lng, region.radiusKm, limit);
  console.log(`[fetch] ${region.label} — r=${region.radiusKm} km, limit=${limit}`);

  const res = await fetch(`${SPARQL_ENDPOINT}?query=${encodeURIComponent(sparql)}`, {
    headers: {
      Accept: 'application/sparql-results+json',
      'User-Agent': USER_AGENT,
    },
  });
  if (!res.ok) throw new Error(`Wikidata HTTP ${res.status}`);

  const facts = parseBindings(await res.json());
  console.log(`[fetch] ${facts.length} places with labels`);
  return facts;
}

// ---------------------------------------------------------------------------
// LLM call (OpenAI-compatible chat completions; works with local servers too)
// ---------------------------------------------------------------------------

function llmConfig() {
  const url = process.env.NARRATION_API_URL;
  const model = process.env.NARRATION_MODEL;
  if (!url || !model) {
    console.error('Missing env: NARRATION_API_URL and NARRATION_MODEL are required (see README.md).');
    process.exit(1);
  }
  return { url, model, key: process.env.NARRATION_API_KEY || null };
}

async function generateNarration(cfg, fact) {
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: systemPromptFor(fact.genre) },
      { role: 'user', content: userPromptFor(fact) },
    ],
    temperature: 0.7,   // evocative variety in TONE; facts are pinned by the rules
    max_tokens: 220,
  };

  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text || text.length < 30) throw new Error(`Degenerate LLM output: "${text}"`);
  return text;
}

// ---------------------------------------------------------------------------
// Pack I/O — incremental writes make the run resumable at any point
// ---------------------------------------------------------------------------

function packPath() {
  return join(PACK_DIR, `pack-${regionId}.json`);
}

function loadPack() {
  if (!existsSync(packPath())) return {};
  try {
    return JSON.parse(readFileSync(packPath(), 'utf8'));
  } catch {
    console.warn('[pack] existing pack unreadable — starting fresh');
    return {};
  }
}

function savePack(pack) {
  mkdirSync(PACK_DIR, { recursive: true });
  writeFileSync(packPath(), JSON.stringify(pack, null, 2) + '\n');
}

/** Keep the region manifest in sync so the app can discover packs. */
function updateManifest(count) {
  const manifestPath = join(PACK_DIR, 'index.json');
  let manifest = { regions: [] };
  if (existsSync(manifestPath)) {
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { /* rebuild */ }
  }
  manifest.regions = manifest.regions.filter((r) => r.id !== regionId);
  manifest.regions.push({
    id: regionId,
    label: region.label,
    lat: region.lat,
    lng: region.lng,
    radiusKm: region.radiusKm,
    places: count,
    updatedAt: new Date().toISOString(),
  });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const facts = await fetchRegionFacts();

if (FACTS_ONLY) {
  const outDir = join(__dirname, 'out');
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `facts-${regionId}.json`);
  writeFileSync(outFile, JSON.stringify(facts, null, 2) + '\n');
  console.log(`[facts-only] ${facts.length} places written to ${outFile} — no LLM calls made`);
  process.exit(0);
}

const cfg = llmConfig();
const pack = loadPack();
let generated = 0;
let skipped = 0;
let failed = 0;

for (const fact of facts) {
  if (pack[fact.qid] && !FORCE) {
    skipped++;
    continue;
  }

  try {
    const text = await generateNarration(cfg, fact);
    pack[fact.qid] = {
      text,
      genre: fact.genre,
      name: fact.name,          // for human review of the pack file
      generatedAt: new Date().toISOString(),
    };
    savePack(pack); // write after EVERY item → crash-resumable
    generated++;
    console.log(`[ok] ${fact.qid} ${fact.name}`);
    await new Promise((r) => setTimeout(r, LLM_DELAY_MS));
  } catch (err) {
    failed++;
    console.error(`[fail] ${fact.qid} ${fact.name}: ${err.message}`);
  }
}

updateManifest(Object.keys(pack).length);
console.log(`\nDone: ${generated} generated, ${skipped} skipped (already in pack), ${failed} failed.`);
console.log(`Pack: ${packPath()} (${Object.keys(pack).length} places)`);
console.log('Review the narrations before shipping — the model is constrained, not infallible.');
