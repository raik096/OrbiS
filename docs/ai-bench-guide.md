# OrbiS — On-device AI Benchmark: run it, read it, pick the gate

## How to run on a physical Android device

```bash
VITE_AI_BENCH=1 npm run build         # measurement build (~46 MB; default builds stay lean)
npx cap sync android
npx cap open android                  # Run ▶ on the device from Android Studio
```

(The ONNX wasm is bundled automatically by the `ortAssetsPlugin` in
vite.config.js — only in these measurement builds.)

On the device: open the app → tap the **DEV** pill (bottom corner) → **🧪 AI
Bench** → **▶ Esegui benchmark**. Keep the app foregrounded and the screen on.
Use Wi-Fi: the first run downloads **~750 MB** of model weights (cached by the
WebView afterwards — a second run tells you cache-read speed instead).

Results appear on-screen row by row; **📋 Copia JSON** puts the whole result
object on the clipboard for reporting.

## How to read each row

| Row | Meaning | What "good" looks like |
|---|---|---|
| Init worker | `new Worker` → module evaluated (JS parse of transformers+ORT) | < 1 s |
| Modello (download) | Bytes actually transferred vs total; "dalla cache" = Cache API hit | one-time cost; matters for UX, not for the gate |
| Caricamento modello | Download/cache read + WASM session build | < 60 s cold, < 20 s from cache |
| Prima narrazione (cold) | First generation incl. warm-up | see gate below |
| Seconda narrazione (warm) | Steady-state generation — **the number that matters** | see gate below |
| Velocità (token/s) | Streamer-counted decode speed | ≥ 8 tok/s is comfortable |
| Segnale memoria | Whatever the WebView exposes (see honesty section) | no OOM is the real signal |
| FAIL card | OOM / crash, classified | any OOM ⇒ device is below the gate, full stop |

## Picking the gate (suggested starting point — adjust with your data)

A narration is ~60–90 tokens. For the radar's "reveal while you're still
standing there" UX, warm latency is the product experience:

- **PASS** — warm ≤ 4 s (≈ ≥ 20 tok/s) *and* no OOM *and* model load (cached) ≤ 20 s.
- **MARGINAL** — warm 4–10 s: viable only with predictive pre-generation (generate for
  places *ahead* of the walker, reveal from cache).
- **FAIL** — warm > 10 s, or any OOM, or `deviceMemory < 4`.

Reference point: a desktop-class VM (single-thread WASM SIMD, this same
harness config) measured ~63–72 s per narration at ~1.3 tok/s — deep FAIL.
Phone big cores can be faster than a shared VM core, which is exactly why
this needs real-device numbers before committing.

## What the WebView genuinely cannot measure (honesty section)

- **Total device RAM** — not exposed. `navigator.deviceMemory` is the only
  RAM-adjacent signal: coarse buckets, **capped at 8**, sometimes absent.
- **Process RSS / native memory** — invisible to JS. The ~750 MB of model
  weights live in WASM linear memory (ArrayBuffer backing stores), which
  `performance.memory.usedJSHeapSize` does **not** reliably include.
- **Worker heap** — `performance.memory` is usually undefined inside workers;
  the harness reports it when present and says "non esposto" when not.
- Least-bad proxies, in order of usefulness:
  1. **Survival**: did the load + two generations complete without OOM? This
     is the ground truth the gate should trust — measure, don't predict.
  2. `navigator.deviceMemory` (≥ 6 as a cheap pre-filter before even offering
     the download).
  3. `performance.memory.jsHeapSizeLimit` on the page (~4 GB on healthy
     devices; low limits correlate with constrained WebViews).
  For a real RAM number you'd need a tiny Capacitor plugin reading
  `ActivityManager.MemoryInfo` — worth it if the gate needs precision.

## Scope guard

The bench ships **only** in `VITE_AI_BENCH=1` builds (config alias swaps in a
stub otherwise — verified: lean build is ~188 KB). The shipped narration flow
(pre-generated packs) is untouched by any of this.
