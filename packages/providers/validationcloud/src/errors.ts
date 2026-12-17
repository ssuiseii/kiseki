import type { CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Error strings that PROVE this instance cannot serve the request
 * (recorded verbatim from live responses, 2026-12-11):
 *
 *  - code `-32601` — `"Method <name> not found or not supported"` (plus
 *    `data: "See https://docs.validationcloud.io for more information on
 *    supported methods"`). This is the only -32601 message observed: the
 *    four rejected `eth_*` methods, `txpool_status` everywhere,
 *    `txpool_content` on Base/Optimism, and `trace_*` on BSC/Polygon/
 *    Optimism. A -32601 that does NOT say the method is missing is a
 *    param error, not a capability statement: it regroups without
 *    recording a runtime note, so one bad client param cannot poison a
 *    method for every later request.
 *  - code `4444` — `"pruned history unavailable"` (Optimism). The
 *    requested history sits outside the sliding window (about 10,080
 *    blocks). Splitting cannot fix it: a smaller chunk starting before
 *    the earliest available block fails the same way; only moving
 *    `fromBlock` forward into the window helps. The depth check is the
 *    primary guard against routing such ranges here; this match is the
 *    backstop for ranges that slip through (the head moved after the
 *    check, or the range straddles the window edge).
 *  - code `-32603` — `"no state found for block 0x000...000"`
 *    (Optimism block 1). No state exists for that block at all. Same
 *    nature as the prune error: regroup to an archive upstream if one
 *    serves the chain, never retry here.
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - `-32000 "historical state ... is not available"` (Polygon state
 *    past 1,024 blocks) is already an archive signal in the generic
 *    table; this matcher does not need to claim it. But `-32000` with
 *    any other message — `"invalid block range params"` (a `toBlock`
 *    past the head, or `fromBlock > toBlock`) and `"filter not found"`
 *    — is not an archive signal and stays `null` here.
 *  - `-32005` is a BSC range limit (claimed by the limit matcher), not
 *    a capability mismatch.
 *  - `-32008 "Response is too big"` is a response-size cap on the
 *    reth-backed chains, not a capability statement and not a
 *    splittable limit. The default BSC and Polygon responses exceed
 *    160 MiB and still pass, so this code must never be treated as a
 *    universal limit.
 *  - `-32077 "rate limit exceeded"` is a rate limit (batch over 120
 *    items, or the team request rate). There is no `Retry-After` to
 *    read. Do not claim it here: claiming it as a capability mismatch
 *    would regroup the item to another provider for a limit that
 *    belongs to this key, and claiming it as a limit would split a
 *    batch that the upstream already rejected as a whole. The engine
 *    reclassifies a per-item rate limit inside a 200 body only for a
 *    provider that declares the `matchRateLimit` hook; this package
 *    declares none, so a -32077 item still surfaces as a final domain
 *    error. Declaring the hook waits until the gateway accepts client
 *    batches: the gateway sends one item per attempt today, so an
 *    over-cap body is unreachable and there is nothing to split yet.
 *    The same reasoning covers a single item answered -32077 for the
 *    team request rate.
 *  - `-32602` limit messages (range, result cap) belong to the limit
 *    matcher. `-32602 "block range extends beyond current head block"`,
 *    `"invalid block range params"` and `"Invalid params"` are caller
 *    errors, not limits and not capability mismatches.
 *  - HTTP 401 with the plain-text body `invalid api key` never reaches
 *    any matcher: the engine classifies any HTTP 401 as unauthorized
 *    before reading the body.
 */
const METHOD_NOT_FOUND_MESSAGE = /method .* not found or not supported/i
const PRUNED_HISTORY_MESSAGE = /pruned history unavailable/i
const NO_STATE_MESSAGE = /no state found for block/i

export const matchValidationcloudCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === -32601) {
    return METHOD_NOT_FOUND_MESSAGE.test(error.message) ? "method" : "params"
  }
  if (error.code === 4444 && PRUNED_HISTORY_MESSAGE.test(error.message)) {
    return "archive"
  }
  if (error.code === -32603 && NO_STATE_MESSAGE.test(error.message)) {
    return "archive"
  }
  return null
}
