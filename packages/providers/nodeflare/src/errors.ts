import type { CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Error strings that PROVE this instance cannot serve the request
 * (recorded verbatim from live responses, 2026-12-17):
 *
 *  - code `-32601` — `"the method <method> does not exist/is not
 *    available"` (the whole `trace_*` namespace on BSC, and
 *    `eth_hashrate`), and `"notifications not supported"`
 *    (`eth_subscribe`). A -32601 that does not say the method is
 *    missing is a param error, not a capability statement: it
 *    regroups without recording a runtime note, so one bad client
 *    param cannot poison a method for every later request.
 *  - code `-32000` — `"header not found"`: the BSC node answering a
 *    `getLogs` (or any block-parameter) request below its block
 *    floor (block 67,750,624). The generic table claims this
 *    wording only for items already known to be historical; a
 *    `getLogs` request carries its range in params, not in a block
 *    parameter the engine classifies, so the claim is made here
 *    unconditionally — on this upstream the message only ever means
 *    the block is older than the node's retained history. The
 *    archive regroup then routes the item to an archive provider
 *    instead of failing it as a domain error.
 *
 * The other archive wording, `-32000 "historical state ... is not
 * available"` (state reads and traces below the BSC state floor),
 * needs no claim here: the generic table already classifies it as
 * an archive mismatch. Claiming it again would only shadow that.
 *
 * Everything else MUST stay `null` so the generic table (or the
 * final passthrough) handles it. In particular:
 *
 *  - `-32000 "transaction not found"` (`debug_traceTransaction` on a
 *    hash that does not exist, and traces below the state floor,
 *    which the node reports the same way) is a domain answer about
 *    one transaction. Claiming it as a capability mismatch would
 *    regroup a correct answer and record a false note. A trace
 *    below the state floor answers `"historical state ... is not
 *    available"` when the transaction is known to the node, which
 *    the generic table already regroups; the `"transaction not
 *    found"` spelling stays final, matching what an archive
 *    provider would answer for a hash that truly does not exist.
 *  - `-32000 "etherbase must be explicitly specified"`
 *    (`eth_coinbase`) is a node-configuration answer; the method is
 *    on the deny list, so no claim is needed, and claiming it would
 *    record a note about a method that is never routed here.
 *  - `-32602` limit messages belong to the limit matcher;
 *    `-32602 "invalid block range params"` and the `invalid
 *    argument` family are caller errors.
 *  - HTTP 401 (`{"error":"invalid_api_key"}`) never reaches any
 *    matcher: the engine classifies any HTTP 401 as unauthorized
 *    before reading the body. The HTTP 429 rate-limit body
 *    likewise takes the rate-limit path, not this one.
 */
const METHOD_MISSING_MESSAGE = /does not exist|not supported|not available/i
const HEADER_NOT_FOUND_MESSAGE = /header not found/i

export const matchNodeflareCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === -32601) {
    return METHOD_MISSING_MESSAGE.test(error.message) ? "method" : "params"
  }
  if (error.code === -32000 && HEADER_NOT_FOUND_MESSAGE.test(error.message)) {
    return "archive"
  }
  return null
}
