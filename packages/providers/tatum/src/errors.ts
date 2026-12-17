import type { CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Error strings that PROVE this instance cannot serve the request
 * (recorded verbatim from live responses, 2026-12-17):
 *
 *  - code `-32601` — `"Method not found: <method>"`. The only -32601
 *    message observed: the absent methods on the deny list, and
 *    `trace_filter` on both chains. A -32601 that does NOT say the
 *    method is missing is a param error, not a capability statement:
 *    it regroups without recording a runtime note, so one bad client
 *    param cannot poison a method for every later request.
 *  - code `-16401` — `"Method '<method>' is available for paid plans
 *    only..."`. The free plan gates the method (`eth_call` and
 *    friends). That is a statement about this instance's plan, not
 *    about the request: the item regroups, and the runtime note is
 *    correct — this instance will refuse the method until the plan
 *    changes, and notes reset on reload. The gated methods are also
 *    on the deny list, so this match is the backstop for a method
 *    gated after the deny list was written.
 *  - code `-16402` — `"Batch calls are available for paid plans
 *    only"`, returned as one error object with `id: null` for a whole
 *    array batch. The engine classifies that envelope per item, so
 *    each item of the batch regroups instead of the batch surfacing
 *    as a final domain error or as provider sickness. Claiming it as
 *    `"method"` records that this instance cannot serve batches; the
 *    note is keyed by method name, so it can only ever skip this
 *    instance for methods a batch actually carried.
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - `-32001 "transaction not found"` (`debug_traceTransaction` on a
 *    hash that does not exist) is a domain answer about one
 *    transaction. Claiming it as a capability mismatch would regroup
 *    a correct answer and record a false note.
 *  - `-16412` and the `-32602` limit messages belong to the limit
 *    matcher. `-32602 "invalid block range params"` and `-32602
 *    "Invalid params"` are caller errors.
 *  - HTTP 401 (`{"statusCode":401,...}`) never reaches any matcher:
 *    the engine classifies any HTTP 401 as unauthorized before
 *    reading the body. The HTTP 429 rate-limit body likewise takes
 *    the rate-limit path, not this one.
 */
const METHOD_NOT_FOUND_MESSAGE = /method not found/i

export const matchTatumCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === -32601) {
    return METHOD_NOT_FOUND_MESSAGE.test(error.message) ? "method" : "params"
  }
  if (error.code === -16401 || error.code === -16402) {
    return "method"
  }
  return null
}
