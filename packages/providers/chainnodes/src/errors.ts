import type { CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Error strings that PROVE this instance cannot serve the request
 * as asked (recorded verbatim from live responses, 2026-12-17/18).
 * The gateway wraps many node errors in a failsafe `data` object
 * (`ErrFailsafeRetryExceeded` with attempts and a nested cause),
 * but the top-level `code` and `message` are preserved from the
 * node, so this matcher reads code and message only — never the
 * nested cause, whose wording belongs to whichever upstream the
 * gateway happened to retry last.
 *
 * `"method"` — the instance cannot serve the method at all:
 *
 *  - code `-32601`, both wordings: the gateway's
 *    `"method not supported: <method>"` (the whole trace/debug-
 *    trace surface, answered with `id: null`) and the node's
 *    `"the method <method> does not exist/is not available"`
 *    (absent methods, txpool, debug-raw getters), plus
 *    `"method ignored by upstream: ..."` for
 *    `debug_storageRangeAt`. No `-32601` param misuse was
 *    measured here — a bad tracer name answers `-32602
 *    "invalid argument 0"` instead — so `-32601` is claimed
 *    unconditionally, with no param shield needed.
 *  - code `406` — `"only supported on websocket/duplex
 *    connections"` (`eth_subscribe` over HTTP).
 *
 * `"params"` — the request's parameters cannot be served by this
 * instance, but nothing about the instance is proven in general,
 * so the item regroups without a runtime note:
 *
 *  - code `-32606` — `"Batch size too big."`, one error object
 *    with `id: null` for a batch over 100 items. Batch size is a
 *    property of the request, not of the methods it carries: the
 *    same methods answer fine in batches of 100 and as singles,
 *    so this must not record a method note against every method
 *    an oversized batch happened to carry.
 *  - Proof window: `-32602 "distance to target block exceeds
 *    maximum proof window"` and `-32000 "witness root ... does
 *    not match header root ..."` (Ethereum proofs older than 128
 *    blocks). Depth-dependent, so a regroup, not a note.
 *  - Pruned history: code `4444 "pruned history unavailable:
 *    requested N, earliest available M"`, `-32603 "upstream does
 *    not have the requested block yet"`, `-32603 "state at block
 *    #N is pruned"`, `-32603 "no state found for block 0x..."`,
 *    `-32603 "could not find l1 block info tx in the L2 block"`
 *    (Optimism's genesis block receipts), `-32014 "block not
 *    found with number 0x..."`, and `-32014 "block not found:
 *    hash 0x..."`. The declared depths already route around the
 *    known floors; a pruned answer inside the declared depth is
 *    a boundary race (Base's floor slides with the head), not
 *    proof the instance cannot serve history.
 *  - Overshoot: `-32014 "block not available: block not found
 *    for eth_getLogs, requested toBlock X is not yet available
 *    on the node (latestBlock: Y, ...)"` and `-32014 "block not
 *    found: <number>"` (a state read at a future block). The
 *    engine clamps a numeric `toBlock` to the known head before
 *    planning, so the getLogs form means this instance's node
 *    lags the engine's head (or the head was unknown): regroup
 *    to a provider that is caught up. Claiming these as `params`
 *    also shields them from the generic table, whose historical
 *    "block not found" pattern would otherwise record a false
 *    archive note against a merely lagging node.
 *  - `-32603 "ErrUpstreamsExhausted: all upstream attempts
 *    failed (1 upstream not synced)"` — a transient upstream
 *    state (measured on a far-overshoot Optimism getLogs), not
 *    an answer about the request. Regroup; there is no
 *    envelope-level sickness path for it to take instead.
 *
 * Everything else MUST stay `null` so the generic table (or the
 * final passthrough) handles it. In particular:
 *
 *  - `-32602 "Invalid params"`, `-32602 "invalid argument 0:
 *    ..."`, and `-32602 "invalid request url and/or body"` (the
 *    gateway's `fromBlock > toBlock` rejection) are caller
 *    errors. `-32602 "failed to decode signed transaction"` and
 *    `-32600 "reading transaction object failed ..."` are
 *    `eth_sendRawTransaction` domain answers.
 *  - Code `3` `"execution reverted"` is a domain answer.
 *  - The `eth_getLogs` limit errors (`-32605`, `-32012`, and the
 *    `-32602` limit wordings) belong to the limit matcher in
 *    `limits.ts`; claiming them here would regroup a chunk that
 *    splitting can fix.
 *  - Result `null` for a missing transaction or block is a
 *    domain answer, delivered as a result, never an error.
 *  - HTTP 401 (code `401 "invalid api key"`) never reaches this
 *    matcher: the engine classifies any HTTP 401 as unauthorized
 *    before reading the body.
 *  - No rate-limit error was ever observed — the gateway queues
 *    and serializes instead of rejecting — so no rate-limit
 *    shape is claimed here or anywhere else in this package.
 */
const PROOF_WINDOW = /distance to target block exceeds maximum proof window/i
const WITNESS_ROOT = /witness root/i
const PRUNED_32603 =
  /upstream does not have the requested block yet|state at block #\d+ is pruned|no state found for block|could not find l1 block info tx/i
const UPSTREAMS_EXHAUSTED = /ErrUpstreamsExhausted|upstream attempts failed|not synced/i
const BLOCK_NOT_FOUND_32014 = /block not (?:found|available)/i

export const matchChainnodesCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === -32601) {
    return "method"
  }
  if (error.code === 406 && /websocket|duplex/i.test(error.message)) {
    return "method"
  }
  if (error.code === -32606 && /batch size too big/i.test(error.message)) {
    return "params"
  }
  if (error.code === -32602 && PROOF_WINDOW.test(error.message)) {
    return "params"
  }
  if (error.code === -32000 && WITNESS_ROOT.test(error.message)) {
    return "params"
  }
  if (error.code === 4444 && /pruned history unavailable/i.test(error.message)) {
    return "params"
  }
  if (error.code === -32603 && PRUNED_32603.test(error.message)) {
    return "params"
  }
  if (error.code === -32603 && UPSTREAMS_EXHAUSTED.test(error.message)) {
    return "params"
  }
  if (error.code === -32014 && BLOCK_NOT_FOUND_32014.test(error.message)) {
    return "params"
  }
  return null
}
