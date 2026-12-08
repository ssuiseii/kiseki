import type { CostTable } from "@kiseki/engine"

/**
 * BSCTrace — 0 per call. The REST API is keyless by design (measured
 * 2026-12-05/06) and no tariff document exists, so no number is invented.
 * The pattern is `bsctrace_*`, not a bare list, so a future BSCTrace method
 * is priced the same until measured otherwise.
 */
export const BSCTRACE_COSTS: CostTable = {
  "bsctrace_*": 0,
}

/* -------------------------------------------------------------------------- */
/* Chain                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The only kiseki chain this host serves. A chain with no entry makes
 * `buildHttpRequest` return `undefined` — invalid params, never a guess.
 * The host has no chain segment in the path: it only ever serves BSC.
 */
