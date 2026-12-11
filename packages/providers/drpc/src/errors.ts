import {
  isMethodNotFound,
  type CapabilityErrorMatcher,
} from "@kiseki/engine"

/**
 * dRPC error strings that PROVE the instance cannot serve the method
 * (recorded verbatim from live responses, notes/research-notes/drpc-provider.md
 * §6, 2026-12-09):
 *
 *  - code `35` — `"method is not available on free plan, please upgrade to
 *    paid plan"` (`txpool_content`) / `"method is not available on free
 *    plan"` (`eth_newFilter`). The free-plan gate. The same code `35` is
 *    also used for the `eth_getLogs` range limit, which is NOT a capability
 *    signal — it is a limit error handled by `matchDrpcLimitError` below —
 *    so the matcher must read the message, never the code alone.
 *  - code `-32601` with a method-not-found message (unmeasured on dRPC;
 *    the generic table would catch it anyway, this makes the contract
 *    explicit).
 *
 * The `-32601` case needs a dRPC-specific shield. dRPC provably uses
 * `-32601` for a plain param error: an odd-length address param returned
 * `json: cannot unmarshal hex string of odd length into Go value of type
 * common.Address`. The generic table reads any `-32601` as "method", which
 * would record a runtime note poisoning that method on this instance for
 * a client typo. So a `-32601` that does NOT say the method is missing
 * returns `"params"` here: the item regroups, no note is recorded, and
 * the next provider fails the bad params for real.
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - code `35` `"ranges over 100 blocks are not supported on free plan"`
 *    is a limit error (split), not a capability mismatch.
 *  - code `-32602` `"query exceeds max results 20000, retry with the
 *    range …"` is a limit error (split), not a capability mismatch.
 *  - code `-32602` `"only the latest 250 blocks are served: fromBlock
 *    must be >= …"` (BSC, one backend) is about the range's AGE, not its
 *    width — splitting cannot fix it — so it stays a final domain error.
 *  - code `27` `"Unknown state. First available state is 1"` and code
 *    `-32005` with the NodeReal/meganode message are backend-dependent
 *    BSC archive errors; the instance already declares a 10,000-block
 *    depth for BSC, so matching them would only add noise.
 *  - code `5` (`debug_traceTransaction` without a `tracer` param) is a
 *    client param error, passed through verbatim.
 */
const FREE_PLAN_METHOD_PATTERN = /method is not available on (?:the )?free plan/i
const METHOD_NOT_FOUND_MESSAGE = /method not found|unknown method|method .* does not exist/i

export const matchDrpcCapability: CapabilityErrorMatcher = (error) => {
  if (error.code === 35 && FREE_PLAN_METHOD_PATTERN.test(error.message)) {
    return "method"
  }
  if (isMethodNotFound(error)) {
    return METHOD_NOT_FOUND_MESSAGE.test(error.message) ? "method" : "params"
  }
  return null
}
