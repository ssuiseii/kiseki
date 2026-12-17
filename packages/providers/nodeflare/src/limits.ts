import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"
import type { NodeflareChain } from "./defaults.js"

/**
 * `eth_getLogs` limits (measured 2026-12-17, per chain):
 *
 *  - BSC (geth fork): `maxBlockRange: 5001` — a 5,001-block
 *    inclusive window passes, 5,002 fails (code -32602, `"exceed
 *    maximum block range 5000"`; the bound is `toBlock - fromBlock
 *    <= 5000`). There is no clean result cap: a 100-block
 *    unfiltered window served 71,707 logs, and denser requests fail
 *    at the transport layer instead (an HTTP 502 after about 20
 *    seconds, or a socket error after about 12). `maxResults:
 *    50000` is therefore a conservative working bound, not a
 *    measured cap: it keeps the planner's chunks inside what the
 *    upstream demonstrably serves, and a chunk that still hits the
 *    transport failure fails over as provider sickness rather than
 *    splitting forever against a cap that does not exist.
 *  - Ethereum (reth): `maxBlockRange: 100001` — a 100,001-block
 *    inclusive window passes, 100,002 fails (code -32602, `"query
 *    exceeds max block range 100000"`). `maxResults: 20000` (code
 *    -32602, `"query exceeds max results 20000, retry with the
 *    range A-B"`).
 *
 * Depths follow the archive floors: BSC logs from block 67,750,624
 * and state about 1.61 million blocks back, both sliding, declared
 * with margin as `logsDepth: 70_000_000` and `stateDepth:
 * 1_500_000`; Ethereum is full archive. A `toBlock` past the head
 * is clamped by the node, not rejected.
 *
 * The limit matcher only claims the errors splitting can fix: a
 * too-wide range (`block_range`) and a too-dense range
 * (`result_count`). Everything else stays unmatched. In particular
 * the BSC transport failures carry no JSON-RPC error at all, and
 * the archive errors (`"header not found"`, `"historical state ...
 * is not available"`) belong to the capability matcher: splitting
 * cannot resurrect pruned data.
 */
const LIMITS: Record<
  NodeflareChain,
  { maxBlockRange: number; maxResults: number; logsDepth: number; stateDepth: number }
> = {
  ethereum: {
    maxBlockRange: 100001,
    maxResults: 20000,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  bsc: {
    maxBlockRange: 5001,
    maxResults: 50000,
    logsDepth: 70_000_000,
    stateDepth: 1_500_000,
  },
}

export const nodeflareLimits = (chain: string): readonly MethodLimitProfile[] => {
  const entry = (LIMITS as Record<string, (typeof LIMITS)[NodeflareChain] | undefined>)[chain]
  if (entry === undefined) {
    throw new Error(`nodeflare: no limit profile for chain ${chain}`)
  }
  return [
    {
      method: "eth_getLogs",
      maxBlockRange: entry.maxBlockRange,
      maxResults: entry.maxResults,
      logsDepth: entry.logsDepth,
      stateDepth: entry.stateDepth,
      matchLimitError: matchNodeflareLimitError,
    },
  ]
}

/** The limit-error matcher, exported for tests. */
export const matchNodeflareLimitError: LimitErrorMatcher = (error) => {
  if (error.code !== -32602) return null
  if (/exceed maximum block range \d+/i.test(error.message)) return "block_range"
  if (/query exceeds max block range \d+/i.test(error.message)) return "block_range"
  if (/query exceeds max results \d+/i.test(error.message)) return "result_count"
  return null
}
