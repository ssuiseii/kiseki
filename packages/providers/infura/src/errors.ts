import type { CapabilityErrorMatcher, RateLimitErrorMatcher } from "@kiseki/engine"

/**
 * Error strings that PROVE this instance cannot serve the request
 * as asked (recorded verbatim from live responses, 2026-12-17):
 *
 *  - code `-32601` — `"The method <method> does not exist/is not
 *    available"` (some backends lowercase the first word, so the
 *    match is case-insensitive). This is the only -32601 message
 *    observed: the absent methods on the deny lists, and the
 *    whole trace/debug/txpool surface the free plan gates behind
 *    a paid plan. Both readings are capability statements about
 *    this instance, so the item regroups and the runtime note is
 *    correct. A -32601 that does NOT carry this message is not
 *    claimed as a method mismatch: it regroups as `params`
 *    without a note, so one malformed request cannot poison a
 *    method for every later request.
 *  - code `-32603` — `"unimplemented"` (optimism `eth_mining`).
 *    The node states it does not implement the method: `method`.
 *  - code `-32005` — `"batch size exceeds the per method rate
 *    limit. batch size: <n> limit: 500"`, answered per item with
 *    a placeholder `id: 0` when a batch carries more than 500
 *    items. The batch's size is a property of the request, not
 *    of the method — batches at or under 500 serve fine — so the
 *    claim is `params`: the items regroup without a runtime note
 *    that would wrongly skip this instance for later small
 *    batches of the same methods.
 *  - code `-32614` — `"eth_getProof is limited to a 10,000
 *    range"`, the gateway's proof-depth bound, delivered over
 *    HTTP 413 with a JSON-RPC body. The HTTP layer reads the body
 *    for 4xx envelope responses, so the error reaches this
 *    matcher instead of being read as provider sickness. The
 *    bound is about the requested depth, so `params`.
 *  - proof-window failures from the nodes: `-32000`
 *    `"historical state <hash> is not available"`, `-32000`
 *    `"missing trie node <hash> (path ) state 0x<hash> is not
 *    available"`, `-32602` `"distance to target block exceeds
 *    maximum proof window"`. These prove the proof's trie window
 *    was exceeded, nothing about the instance's state depth —
 *    the same instance serves full-archive state reads — so the
 *    claim is `params`, never `archive`: an archive note would
 *    take every historical read away from an instance that
 *    serves them all. Claiming them here also pre-empts the
 *    generic archive patterns, which would otherwise record
 *    exactly that wrong note.
 *  - optimism proof tags: `-32603` `"no state found for block
 *    number <n>"` (tag `latest`) and `-32603` `"header not
 *    found"` (tag `pending`). The method is excluded on optimism,
 *    so these are a backstop for the same failure shape: `params`.
 *  - code `-32602` — `"pending logs are not supported"`
 *    (ethereum, bsc, arbitrum). The method serves every
 *    non-pending range, so this is about the parameters:
 *    `params`.
 *  - code `-32600` — `"This query contains <n> filters. The
 *    current limit is 5000."` Splitting the block range cannot
 *    shrink a filter list, so this is a capability statement
 *    about the parameters: `params`.
 *
 * Everything else MUST stay `null` so the generic table (or the
 * final passthrough) handles it. In particular:
 *
 *  - Code `3` `"execution reverted: ..."` and `-32000`
 *    `"invalid opcode: INVALID"` are domain answers about one
 *    call. The -32000 claim above is scoped to the trie-window
 *    messages so it can never swallow the opcode answer.
 *  - `-32602` parameter errors (geth-style `"invalid argument
 *    0: ..."`, `"invalid address: ..."`, op-reth-style
 *    `"Invalid params"`) are caller bugs, final.
 *  - `-32001` `"resource not found"` answers a filter poll for a
 *    filter that no longer exists. The filter id is local to
 *    this instance, so regrouping cannot help: final.
 *  - `-32603` `"Internal error"` answers id-null notifications,
 *    which the engine never sends: a caller bug, final.
 *  - The `eth_getLogs` limit messages (-32602 range, -32005
 *    result cap) belong to the limit matcher.
 *  - HTTP 401 never reaches any matcher: the engine classifies
 *    it as unauthorized before reading the body. The documented
 *    HTTP 402 daily-quota error was not observed live, so no
 *    matcher claims it; the generic handling applies.
 */
const METHOD_NOT_AVAILABLE_MESSAGE =
  /the method .* does not exist\/is not available/i

export const matchInfuraCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === -32601) {
    return METHOD_NOT_AVAILABLE_MESSAGE.test(error.message) ? "method" : "params"
  }
  if (error.code === -32603) {
    if (/^unimplemented$/i.test(error.message)) return "method"
    if (/no state found for block number/i.test(error.message)) return "params"
    if (/header not found/i.test(error.message)) return "params"
    return null
  }
  if (error.code === -32005 && /batch size exceeds/i.test(error.message)) {
    return "params"
  }
  if (error.code === -32614 && /eth_getProof is limited/i.test(error.message)) {
    return "params"
  }
  if (error.code === -32000) {
    if (/historical state .* is not available/i.test(error.message)) return "params"
    if (/missing trie node/i.test(error.message)) return "params"
    return null
  }
  if (error.code === -32602) {
    if (/distance to target block exceeds maximum proof window/i.test(error.message)) {
      return "params"
    }
    if (/pending logs are not supported/i.test(error.message)) return "params"
    return null
  }
  if (error.code === -32600 && /this query contains \d+ filters/i.test(error.message)) {
    return "params"
  }
  return null
}

/**
 * Per-item rate-limit shape: code `-32005` `"Too Many Requests"`.
 * A single request receives it as the whole HTTP 429 body, which
 * the HTTP layer already classifies; inside an HTTP 200 batch the
 * limited items carry it as a bare object with no JSON-RPC
 * envelope. The code alone proves nothing — -32005 also carries
 * the result cap and the batch-size refusal — so the claim needs
 * the message as well.
 */
export const matchInfuraRateLimit: RateLimitErrorMatcher = (error) =>
  error.code === -32005 && /too many requests/i.test(error.message)
