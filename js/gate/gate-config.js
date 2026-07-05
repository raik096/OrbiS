/**
 * OrbiS — Device Gate configuration. THE single tuning point.
 *
 * ⚠️ PROVISIONAL, CONSERVATIVE ESTIMATES — NOT yet measured on real hardware.
 * These values target MID-RANGE phones and are deliberately pessimistic.
 * Retune them here (and nowhere else) once real device numbers exist from
 * the AI Bench (docs/ai-bench-guide.md → "Copia JSON" on physical devices).
 */
export const GATE_CONFIG = {
  // ---- Verdict thresholds, expressed in FULL-MODEL warm-narration seconds ----
  PASS_MAX_FULL_S: 8,    // ≤ 8 s estimated warm narration → PASS
  WARN_MAX_FULL_S: 20,   // 8–20 s → WARN (playable but slow, user decides)
  //                        > 20 s, OOM, or crash → FAIL (degraded mode)

  // ---- The empirical probe (canary model) ----
  // We probe with a small model of the SAME family of workloads (decoder-only,
  // q4 MatMulNBits weights, WASM SIMD single-thread) and scale the measured
  // latency up. Decode speed at these sizes is memory-bandwidth-bound, so it
  // scales ≈ linearly with parameter count: 494M / 135M ≈ 3.7.
  CANARY_MODEL: 'HuggingFaceTB/SmolLM2-135M-Instruct',
  CANARY_DTYPE: 'q4',            // must match the full model's quant scheme
  CANARY_DOWNLOAD_MB: 175,       // shown to the user before they consent
  // SAFETY-MARGIN ESTIMATE, deliberately pessimistic. The naive parameter
  // ratio is 494M/135M ≈ 3.7, but paired measurements in a memory-starved VM
  // showed the real canary→full ratio landing at 5–15× (the 494M model
  // thrashes caches superlinearly on weak hardware). 8 errs toward sending
  // borderline phones to Modalità Archivio rather than admitting devices
  // that would crawl. Replace with the real per-device-class ratio once the
  // AI Bench (full model) and this gate (canary) have run on the same
  // physical phones: ratio = bench warm seconds ÷ gate canaryWarmS.
  CANARY_TO_FULL_SCALE: 8,       // measured-canary-seconds × this = estimate

  // What the probe CAN predict: generation speed (good correlation — same
  // runtime, same kernels), runtime viability (wasm SIMD works, worker
  // survives a real inference). What it CANNOT predict: whether the full
  // model's ~1 GB working set fits in RAM — the canary peaks near ~300 MB.
  // The runtime OOM fallback (template narrations) remains the safety net
  // for devices that pass the gate but fail the full load later.

  // ---- Probe bounds ----
  PROBE_TIMEOUT_MS: 5 * 60 * 1000, // hard cap: download + load + 2 generations
  PROBE_MAX_NEW_TOKENS: 48,        // short generation keeps the probe brisk

  // Cheap pre-filter shown alongside the verdict; deviceMemory is coarse
  // (0.25–8, capped at 8) and sometimes absent — informational, not decisive.
  MIN_DEVICE_MEMORY_GB: 4,
};

/** Storage key for the persisted verdict (see device-gate.js). */
export const GATE_STORAGE_KEY = 'device-gate';
