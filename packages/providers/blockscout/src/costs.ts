import type { CostTable } from "@kiseki/engine"

/**
 * Blockscout — 20 credits per standard call (free tier, measured 2026-12-05
 * via the `x-credits-remaining` response header: 100000 → 99980 after one
 * call, and a call whose response was truncated client-side still cost 20).
 *
 * The pattern is `blockscout_*`, not a bare list, so a future Blockscout
 * method is priced the same until measured otherwise. The operator can still
 * override per instance — the public per-instance host has no credits, so its
 * instances override this to 0 in the example config.
 */
export const BLOCKSCOUT_COSTS: CostTable = {
  // Contract creation is two GETs when a creation record exists (the
  // address body, then the creation transaction detail) and one GET
  // when it does not. The cost is reserved before the first GET, when
  // the record's existence is not yet known, so it prices the
  // two-GET case; the no-record case over-reserves by one call, which
  // is the safe direction for a quota bucket.
  blockscout_getContractCreation: 40,
  "blockscout_*": 20,
}

/* -------------------------------------------------------------------------- */
/* Capability signatures                                                       */
/* -------------------------------------------------------------------------- */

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
