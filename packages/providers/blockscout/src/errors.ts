import { isMethodNotFound, type CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Blockscout errors that PROVE the universal host cannot serve the chain
 * (recorded from live responses, 2026-12-05):
 *
 *  - `402 "Featured chain 8453 requires one of the following plans: Builder,
 *    Business, Pro"` — the chain needs a paid plan on the free tier. The item
 *    regroups to the public per-instance host for that chain (cap `"method"`:
 *    this universal instance cannot serve the method on this chain).
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - `402 "Proceed with API key or make a X402 payment to continue"` (no key)
 *    and a future `402` for exhausted credits are payment/quota gates, not
 *    proof the method is missing — the engine treats an unmatched 402 as a
 *    rate limit, so the item moves on to the next candidate.
 *  - `422` validation errors are final domain errors, never mismatches.
 *  - `404 "Network not supported"` (BSC) is a final domain error: the chain
 *    is not served by this host at all.
 */
const FEATURED_CHAIN_PATTERN = /featured chain \d+ requires one of the following plans/

export const matchBlockscoutCapability: CapabilityErrorMatcher = (error) => {
  if (isMethodNotFound(error)) return "method"
  if (FEATURED_CHAIN_PATTERN.test(error.message.toLowerCase())) return "method"
  return null
}

/* -------------------------------------------------------------------------- */
/* Chain ids                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * kiseki chain name → Blockscout numeric chain id (the `{chainId}` in the
 * universal host path). A chain with no entry makes `buildHttpRequest` return
 * `undefined` — invalid params, never a guess.
 */
