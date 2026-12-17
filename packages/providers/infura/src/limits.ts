import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"
import type { InfuraChain } from "./defaults.js"

/**
 * `eth_getLogs` limits (measured 2026-12-17, per chain):
 *
 *  - Result cap: 10,000 logs per call on every chain (code -32005,
 *    `"query returned more than 10000 results. Try with this block
 *    range [0x..., 0x...]."`, with a structured
 *    `data: {from, limit, to}` subrange hint).
 *  - Block range: the gateway rejects a span whose
 *    `toBlock - fromBlock` exceeds 10,000, so the inclusive window
 *    is 10,001 blocks (code -32602, `"range <n> exceeds limit of
 *    10000"` where `<n>` is the span). Measured exact on ethereum,
 *    arbitrum, optimism, and polygon: 10,001 passes and 10,002
 *    fails, twice each.
 *  - BSC carries a second, node-level bound near a 5,000 span
 *    (code -32602, `"exceed maximum block range 5000"`) whose
 *    effective inclusive window is 5,001 plus however far the
 *    serving backend lags the gateway head: windows of 5,059 and
 *    5,060 blocks failed on one repetition and passed on four
 *    later ones, while 5,001 never failed. A threshold that
 *    passes and fails at the same value is declared `null` with
 *    the unknown-range flag, and the planner's conservative chunk
 *    cap for unknown ranges (1,000 blocks) stays far under the
 *    5,001 floor that never failed. The gateway's 10,001 bound
 *    still applies above the node bound, and the matcher claims
 *    both messages.
 *
 * All five chains are full archive for logs and state, so both
 * depths are Infinity. A `toBlock` past the head is clamped by the
 * provider, not rejected.
 *
 * `eth_getProof` carries its own profile because its trie window
 * is far shallower than the state depth on four chains:
 * ethereum answers proofs at genesis depth, while bsc, arbitrum,
 * and polygon serve proofs only about 128 blocks back from head
 * (a sliding trie-retention window; the boundary was observed,
 * not measured exact, because the window moves with the head and
 * the serving backend). Optimism declares no proof profile: the
 * method is excluded there, since its `latest` and `pending`
 * tags always fail. The proof depth is declared as the profile's
 * `stateDepth` so historical routing can judge proofs by their
 * own depth instead of the instance's full-archive claim.
 *
 * The limit matcher only claims the errors splitting can fix: a
 * too-wide range (`block_range`) and a too-dense range
 * (`result_count`). Everything else stays unmatched and reaches
 * the client as a final domain error. In particular:
 *
 *  - The range message with an underflowed span (`fromBlock`
 *    above `toBlock` wraps to a number near 2^64, e.g.
 *    `"range 18446744073709551611 exceeds limit of 10000"`) is a
 *    caller bug wearing the limit message's clothes. Splitting
 *    cannot fix it, so the matcher rejects spans no real chain
 *    can produce: a genuine span is bounded by the chain height
 *    (under a billion blocks on every served chain), while the
 *    underflow lands within a few units of 2^64.
 *  - `-32602 "pending logs are not supported"` and `-32600
 *    "This query contains <n> filters"` are capability
 *    statements, not limits: splitting the range cannot make a
 *    pending range servable or shrink a filter list. They belong
 *    to the capability matcher.
 *  - `-32005 "query timeout exceeded"` is claimed as
 *    `result_count` although it was not observed live: the
 *    provider documents this exact error for queries past its
 *    duration cap, and splitting is the correct remedy for a
 *    query that ran too long — the split budget bounds the cost
 *    of being wrong, while leaving it unclaimed would fail a
 *    servable range outright. Every other claimed string below
 *    was recorded verbatim from a live response.
 */
const GETLOGS_LIMITS: Record<
  InfuraChain,
  { maxBlockRange: number | null; unknownRangeLimit?: boolean }
> = {
  ethereum: { maxBlockRange: 10001 },
  // Node bound near a 5,000 span, effective window 5,001 plus
  // backend lag: inconsistent at the same value, so null + flag.
  bsc: { maxBlockRange: null, unknownRangeLimit: true },
  arbitrum: { maxBlockRange: 10001 },
  optimism: { maxBlockRange: 10001 },
  polygon: { maxBlockRange: 10001 },
}

/**
 * Proof trie windows per chain. Optimism is absent: the method is
 * excluded there, so no profile may claim a depth for it.
 */
const PROOF_STATE_DEPTH: Partial<Record<InfuraChain, number>> = {
  ethereum: Number.POSITIVE_INFINITY,
  bsc: 128,
  arbitrum: 128,
  polygon: 128,
}

export const infuraLimits = (chain: string): readonly MethodLimitProfile[] => {
  const entry = (GETLOGS_LIMITS as Record<string, (typeof GETLOGS_LIMITS)[InfuraChain] | undefined>)[chain]
  if (entry === undefined) {
    throw new Error(`infura: no limit profile for chain ${chain}`)
  }
  const profiles: MethodLimitProfile[] = [
    {
      method: "eth_getLogs",
      maxBlockRange: entry.maxBlockRange,
      maxResults: 10000,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
      ...(entry.unknownRangeLimit === undefined
        ? {}
        : { unknownRangeLimit: entry.unknownRangeLimit }),
      matchLimitError: matchInfuraLimitError,
    },
  ]
  const proofDepth = (PROOF_STATE_DEPTH as Record<string, number | undefined>)[chain]
  if (proofDepth !== undefined) {
    profiles.push({
      method: "eth_getProof",
      maxBlockRange: null,
      maxResults: null,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: proofDepth,
    })
  }
  return profiles
}

/**
 * Spans at or above this value cannot be a real block range on any
 * served chain (heights are under a billion blocks); they are the
 * uint64 underflow of `fromBlock > toBlock`.
 */
const UNDERFLOW_SPAN_FLOOR = 1_000_000_000_000n

const RANGE_MESSAGE = /range (\d+) exceeds limit of 10000/i

/** The limit-error matcher, exported for tests. */
export const matchInfuraLimitError: LimitErrorMatcher = (error) => {
  if (error.code === -32602) {
    const range = RANGE_MESSAGE.exec(error.message)
    if (range !== null) {
      // Reject the underflow shape: a caller bug, not a limit.
      return BigInt(range[1]!) >= UNDERFLOW_SPAN_FLOOR ? null : "block_range"
    }
    if (/exceed maximum block range 5000/i.test(error.message)) {
      return "block_range"
    }
    return null
  }
  if (error.code === -32005) {
    if (/query returned more than 10000 results/i.test(error.message)) {
      return "result_count"
    }
    // Documented by the provider for queries past its duration
    // cap; not observed live. Splitting is the correct remedy and
    // the split budget bounds the cost of claiming it.
    if (/query timeout exceeded/i.test(error.message)) {
      return "result_count"
    }
  }
  return null
}
