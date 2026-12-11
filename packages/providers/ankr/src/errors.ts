import { isMethodNotFound, type CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Ankr codes and messages that PROVE the instance cannot serve the method
 * (recorded from live responses):
 *
 *  - `-32601` — `"the method X does not exist/is not available"` (multichain) or
 *    `"Method not found"` (per-chain). Already covered by the generic table;
 *    handled here to make the Ankr contract explicit.
 *  - `-32075` — `"Method disabled, reason: restricted by blockchain schema"`.
 *    Ankr-specific: the method exists but is disabled for this deployment/plan.
 *  - `-32053` — `"API key is not allowed to access method"`. A second
 *    plan/entitlement gate: the method exists, but this key or plan may
 *    not call it (measured on `trace_*` and `debug_*`). It depends on
 *    the key and plan, so it is handled here reactively, never as a
 *    static exclusion — a different key may be allowed.
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - `-32602` invalid params (`invalid blockchain name`, wrong `filter` type) is
 *    a CLIENT error. Matching it as `method` would regroup the item and burn
 *    another 700 credits for a request that can never succeed.
 *  - `-32603` "internal error" with a trace id is not a capability statement.
 *    The same holds for a single `-32603` seen on `eth_subscribe` over
 *    HTTP: subscribing is not an HTTP method, so that observation is a
 *    transport artefact, not a statement about the method.
 *  - `-32090` rate limit arrives with HTTP 429 and is already classified by the
 *    engine before any matcher runs.
 *  - `execution reverted`, `nonce too low`, … are domain answers.
 *
 * An illustrative pattern such as `/method not allowed for your (plan|tier)|
 * upgrade your plan/` is deliberately NOT used: no such message was observed,
 * and an unverified pattern here would be actively harmful.
 */
const METHOD_DISABLED_CODE = -32075
const METHOD_NOT_ALLOWED_CODE = -32053

export const matchAnkrCapability: CapabilityErrorMatcher = (error) => {
  if (isMethodNotFound(error)) return "method"
  if (error.code === METHOD_DISABLED_CODE) return "method"
  if (error.code === METHOD_NOT_ALLOWED_CODE) return "method"
  // No Ankr-specific archive signature beyond the generic ones; null means "not
  // mine", and composeMatchers then runs the generic table.
  return null
}

/* -------------------------------------------------------------------------- */
/* Chain aliases                                                               */
/* -------------------------------------------------------------------------- */

/**
 * kiseki chain name → Ankr `blockchain` value (verified against the
 * docs and the live endpoint).
 *
 * Note `ethereum → "eth"`: Ankr's `eth` means Ethereum mainnet, and a canonical
 * payload never carries a provider alias (namespace.ts rejects `eth` as a chain
 * name), so this is the single place the two vocabularies meet.
 *
 * A chain with no entry makes `mapRequest` return `undefined` — invalid params,
 * never a guess.
 */
