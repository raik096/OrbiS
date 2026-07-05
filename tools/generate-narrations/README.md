# OrbiS — Offline Narration Generator

Pre-generates the Italian narrations the app ships as static data
(`public/narrations/pack-<region>.json`). Runs on **your** computer, once per
region — never in the app. The app only looks narrations up by Wikidata Q-id.

## Env vars (nothing is hardcoded)

| Var | Required | Example |
|---|---|---|
| `NARRATION_API_URL` | yes | `https://api.openai.com/v1/chat/completions` — any OpenAI-compatible endpoint, including a local server (`http://localhost:11434/v1/chat/completions` for Ollama, LM Studio, llama.cpp) |
| `NARRATION_MODEL` | yes | `gpt-4o`, `claude-sonnet-5` (via a compat proxy), `llama3.1:70b`, … |
| `NARRATION_API_KEY` | no (local servers) | your key |

## Run

```bash
# Generate the Florence pack (skips places already in the pack — resumable)
NARRATION_API_URL=... NARRATION_API_KEY=... NARRATION_MODEL=... \
  npm run narrations firenze

# Regenerate everything from scratch
npm run narrations firenze -- --force

# Just fetch and inspect the Wikidata facts, zero LLM calls
npm run narrations firenze -- --facts-only
```

The pack is written after **every** place, so a crashed or interrupted run
resumes where it left off. Failures are logged and skipped; re-run to retry.

## Add a city

Add an entry to `regions.mjs` (center, radius, place limit), then run the
script with the new region id. The `public/narrations/index.json` manifest is
updated automatically — the app discovers packs through it.

## The anti-hallucination system prompt

Each place is generated with a genre persona (`personas.mjs`) plus these
binding rules — this is the fix for on-device models inventing dates:

> 1. Scrivi in italiano UN SOLO paragrafo di 2-3 frasi (massimo 70 parole), senza titoli né elenchi.
> 2. Usa ESCLUSIVAMENTE i fatti forniti nei dati del luogo (nome, anno, descrizione, classe, "parte di").
> 3. NON inventare MAI date, nomi, numeri, eventi o aneddoti non presenti nei dati. Se l'anno non è indicato, non citare alcuna data. Se un dettaglio non c'è, non colmarlo.
> 4. Puoi usare linguaggio evocativo e d'atmosfera (è narrazione, non una scheda), ma ogni affermazione fattuale deve derivare dai dati.
> 5. Non usare formule come "secondo i dati": scrivi come se raccontassi a un viandante.
> 6. Rispondi SOLO con il paragrafo, nient'altro.

**Review the output before shipping.** The rules constrain the model; a human
skim of `pack-<region>.json` (each entry carries `name` for exactly this) is
the final gate.
