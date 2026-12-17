import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"
import type { TatumChain } from "./defaults.js"

/**
 * `eth_getLogs` limits (measured 2026-12-17, per chain):
 *
 *  - BSC: `maxBlockRange: 10001` — a 10,001-block inclusive window
 *    passes, 10,002 fails (code -16412, `"Requested range is over
 *    limit of 10000"`; the bound is `toBlock - fromBlock <= 10000`).
 *    `maxResults: 20000` (code -32602, `"query exceeds max results
 *    20000, retry with the range A-B"`).
 *  - Ethereum: `maxBlockRange: 1001` — a 1,001-block inclusive window
 *    passes, 1,002 fails (code -32602, `"query block range exceeds
 *    server limit, narrow your filter: 1000"`). `maxResults: 30000`
 *    (code -32602, `"query returns too many logs, narrow your
 *    filter: 30000"`). The two chains run different node software,
 *    which is why the same limit wears three different messages.
 *
 * Both chains are full archive, so both depths are Infinity. A
 * `toBlock` past the head is clamped by the node, not rejected.
 *
 * The limit matcher only claims the errors splitting can fix: a
 * too-wide range (`block_range`) and a too-dense range
 * (`result_count`). Everything else stays unmatched and reaches the
 * client as a final domain error. In particular:
 *
 *  - `-32602 "invalid block range params"` (`fromBlock > toBlock`)
 *    and `-32602 "Invalid params"` (a malformed hash or address) are
 *    caller bugs, not limits.
 *  - Code -16401 (paid gate) and -16402 (batch gate) are capability
 *    statements, not limits: splitting cannot make a gated method
 *    free. They belong to the capability matcher.
 *  - Code -32001 `"transaction not found"` is a domain answer about
 *    one transaction, not a limit and not a capability statement.
 */
const LIMITS: Record<
  TatumChain,
  { maxBlockRange: number; maxResults: number }
> = {
  ethereum: { maxBlockRange: 1001, maxResults: 30000 },
  bsc: { maxBlockRange: 10001, maxResults: 20000 },
}

export const tatumLimits = (chain: string): readonly MethodLimitProfile[] => {
  const entry = (LIMITS as Record<string, (typeof LIMITS)[TatumChain] | undefined>)[chain]
  if (entry === undefined) {
    throw new Error(`tatum: no limit profile for chain ${chain}`)
  }
  return [
    {
      method: "eth_getLogs",
      maxBlockRange: entry.maxBlockRange,
      maxResults: entry.maxResults,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
      matchLimitError: matchTatumLimitError,
    },
  ]
}

/** The limit-error matcher, exported for tests. */
export const matchTatumLimitError: LimitErrorMatcher = (error) => {
  // BSC range: the gateway's own code, not a node code.
  if (error.code === -16412) {
    return "block_range"
  }
  if (error.code === -32602 && /query exceeds max results \d+/i.test(error.message)) {
    return "result_count"
  }
  if (error.code === -32602 && /query returns too many logs/i.test(error.message)) {
    return "result_count"
  }
  if (error.code === -32602 && /query block range exceeds server limit/i.test(error.message)) {
    return "block_range"
  }
  if (error.code === -32602 && /query exceeds max block range \d+/i.test(error.message)) {
    return "block_range"
  }
  return null
}
