import type { CostTable } from "@kiseki/engine"

/**
 * Ankr Advanced API — 700 API Credits per request, uniformly across all 17
 * methods (PAYG table, 0.10 USD = 1M credits). Read 2026-11-21.
 *
 * The pattern is `ankr_get*`, not `ankr_*`, on purpose: a non-`get` Ankr method
 * should fall through to the global/default layer instead of being pinned at
 * 700. Node methods (`eth_*`) are not priced by Ankr at all, so they are absent
 * here and resolve to the global layer / implicit 1 (design.md §5.3).
 *
 * The engine prices a canonical item by its UPSTREAM name (pool.ts `itemCost`),
 * so `kiseki_getTokenTransfers` is charged 700 through `ankr_getTokenTransfers`
 * with no extra entry needed.
 */
export const ANKR_COSTS: CostTable = {
  "ankr_get*": 700,
}

/* -------------------------------------------------------------------------- */
/* Capability signatures                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Ankr codes and messages that PROVE the instance cannot serve the method
 * (recorded from live responses, plan/notes-m0.md §3):
 *
 *  - `-32601` — `"the method X does not exist/is not available"` (multichain) or
 *    `"Method not found"` (per-chain). Already covered by the generic table;
 *    handled here to make the Ankr contract explicit.
 *  - `-32075` — `"Method disabled, reason: restricted by blockchain schema"`.
 *    Ankr-specific: the method exists but is disabled for this deployment/plan.
 *    This is the only real plan/entitlement gate observed.
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough, decision #36) handles it. In particular:
 *
 *  - `-32602` invalid params (`invalid blockchain name`, wrong `filter` type) is
 *    a CLIENT error. Matching it as `method` would regroup the item and burn
 *    another 700 credits for a request that can never succeed.
 *  - `-32603` "internal error" with a trace id is not a capability statement.
 *  - `-32090` rate limit arrives with HTTP 429 and is already classified by the
 *    engine before any matcher runs.
 *  - `execution reverted`, `nonce too low`, … are domain answers.
 *
 * The guide's illustrative `/method not allowed for your (plan|tier)|upgrade your
 * plan/` is deliberately NOT used: no such message was observed, and an
 * unverified pattern here would be actively harmful.
 */
