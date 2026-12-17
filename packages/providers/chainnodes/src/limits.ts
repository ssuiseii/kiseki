import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"
import type { ChainnodesChain } from "./defaults.js"

/**
 * `eth_getLogs` limits (measured 2026-12-17/18, per chain):
 *
 *  - `maxBlockRange: 20001` on all three chains — a 20,001-block
 *    inclusive window passes, 20,002 fails (code `-32605`,
 *    `"query requests 20001 blocks but max is 20000"`; the bound is
 *    `toBlock - fromBlock <= 20000`). Measured with a low-density
 *    filter so the result cap does not bind first.
 *  - `maxResults: 20000` on Ethereum (Erigon: code `-32602`,
 *    `"query returns too many logs, narrow your filter: 20000"`)
 *    and on Base (reth: code `-32012`, `"request exceeded max
 *    allowed range: query exceeds max results 20000, retry with
 *    the range A-B"` — successes up to 36,973 logs were observed
 *    past the message's 20,000, but the mechanism is unexplained,
 *    so the declared cap follows the message, not the luck).
 *  - `maxResults: 50000` on Optimism, where the real cap is a
 *    response-size limit of about 64 MiB (102,600 logs / 65.1 MB
 *    succeeded; code `-32012`, `"getLogs request exceeded max
 *    allowed range"`). 50,000 logs is roughly 32 MB at the
 *    observed bytes-per-log, safely inside the size cap; the
 *    matcher below splits on the size error if a denser stretch
 *    proves the estimate wrong.
 *
 * Two Ethereum (Erigon) behaviours need no tighter declaration,
 * because limit-error splitting already produces the correct
 * chunks:
 *
 *  - A dense filter wider than 1,000 blocks fails with `-32602
 *    "query block range exceeds server limit, narrow your filter:
 *    1000"` — but only when the scan actually finds too many logs
 *    (a sparse 20,001-block filter succeeds). The planner never
 *    emits a chunk wider than 1,000 blocks, and a chunk that
 *    still proves too dense fails with the result-count error
 *    instead; both are claimed below, so either wording splits.
 *  - An unfiltered query is limited to a 128-block window (128
 *    blocks succeeded, 129 failed with the result-count error).
 *    Unfiltered Ethereum density is about 900 logs per block, so
 *    result-count splitting reaches a servable width in a few
 *    halvings (1000 → 500 → 250 → 125) without a separate
 *    unfiltered declaration.
 *
 * A `toBlock` past the head is REJECTED here, not clamped
 * (`-32014 "block not available: ... requested toBlock X is not
 * yet available on the node (latestBlock: Y, ...)"`), so the
 * engine's pre-flight clamp of a numeric `toBlock` to the known
 * head is load-bearing for this provider. The clamp runs once,
 * before planning, for every upstream; when the head is unknown
 * the range passes through and this provider can still answer
 * the overshoot error, which the capability matcher treats as a
 * parameter regroup (see `errors.ts`).
 *
 * Depths repeat the instance declarations: Ethereum full archive;
 * Base a sliding 1,296,000-block window; Optimism a fixed floor
 * at block 105,235,063, declared as 55,729,185 (the depth at
 * measurement time, conservative as the head advances).
 *
 * Ethereum also declares an `eth_getProof` profile: proofs answer
 * only within 128 blocks of the head (head−128 succeeded,
 * head−129 failed with `-32000 "witness root ... does not match
 * header root ..."` after about 13 seconds of gateway retries),
 * even though balance/code/call reach genesis. The profile's
 * `stateDepth: 128` states that per-method truth; the capability
 * matcher claims the witness-root error as a parameter regroup,
 * so an old proof that reaches this instance anyway fails over
 * instead of failing the request. Base and Optimism declare no
 * proof profile because the method is excluded there.
 *
 * The limit matcher only claims the errors splitting can fix: a
 * too-wide range (`block_range`) and a too-dense range
 * (`result_count`). Everything else stays unmatched. In
 * particular `-32602 "invalid request url and/or body"` (the
 * gateway's `fromBlock > toBlock` rejection) and `-32602
 * "Invalid params"` (malformed filter) are caller errors, and
 * `-32014` overshoot/pruned answers are archive statements for
 * the capability matcher, not limits — splitting cannot fix a
 * range's age or a head that has not arrived yet.
 */
const LIMITS: Record<
  ChainnodesChain,
  { maxResults: number; logsDepth: number; stateDepth: number }
> = {
  ethereum: {
    maxResults: 20000,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  base: { maxResults: 20000, logsDepth: 1_296_000, stateDepth: 1_296_000 },
  optimism: { maxResults: 50000, logsDepth: 55_729_185, stateDepth: 55_729_185 },
}

export const chainnodesLimits = (
  chain: string,
): readonly MethodLimitProfile[] => {
  const entry = (LIMITS as Record<string, (typeof LIMITS)[ChainnodesChain] | undefined>)[chain]
  if (entry === undefined) {
    throw new Error(`chainnodes: no limit profile for chain ${chain}`)
  }
  const profiles: MethodLimitProfile[] = [
    {
      method: "eth_getLogs",
      maxBlockRange: 20001,
      maxResults: entry.maxResults,
      logsDepth: entry.logsDepth,
      stateDepth: entry.stateDepth,
      matchLimitError: matchChainnodesLimitError,
    },
  ]
  if (chain === "ethereum") {
    profiles.push({
      method: "eth_getProof",
      maxBlockRange: null,
      maxResults: null,
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: 128,
    })
  }
  return profiles
}

/** The limit-error matcher, exported for tests. */
export const matchChainnodesLimitError: LimitErrorMatcher = (error) => {
  // Gateway range cap, all chains.
  if (error.code === -32605 && /query requests \d+ blocks but max is \d+/i.test(error.message)) {
    return "block_range"
  }
  // Ethereum Erigon dense-filter range cap (fires only when the scan
  // finds too many logs; splitting fixes it either way).
  if (error.code === -32602 && /query block range exceeds server limit/i.test(error.message)) {
    return "block_range"
  }
  // Ethereum Erigon result cap.
  if (error.code === -32602 && /query returns too many logs/i.test(error.message)) {
    return "result_count"
  }
  // Base reth result cap (message names the subrange to retry).
  if (error.code === -32012 && /query exceeds max results \d+/i.test(error.message)) {
    return "result_count"
  }
  // Optimism response-size cap: the wording says "range", but the
  // bound that binds is result volume, so it splits as result_count.
  if (error.code === -32012 && /getLogs request exceeded max allowed range/i.test(error.message)) {
    return "result_count"
  }
  return null
}
