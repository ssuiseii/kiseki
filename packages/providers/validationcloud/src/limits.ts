import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"
import type { ValidationcloudChain } from "./defaults.js"

/**
 * `eth_getLogs` limits (measured 2026-12-11, per chain):
 *
 *  - Ethereum: `maxBlockRange: 100001` — a 100,001-block inclusive window
 *    passes, 100,002 fails (HTTP 200, code -32602, `"query exceeds max
 *    block range 100000"`). `maxResults: 20000` — 10,710 logs in 10
 *    blocks pass, a 32-block unfiltered query fails (code -32602,
 *    `"query exceeds max results 20000, retry with the range ..."`).
 *  - BSC: `maxBlockRange: 1001` — a 1,001-block inclusive window passes,
 *    1,002 fails (code -32005, `"Exceeded max range limit for
 *    eth_getLogs: 1000"`). `maxResults: 20000` (same message shape as
 *    Ethereum). Note the code differs from Ethereum: BSC range failures
 *    are -32005, Ethereum range failures are -32602.
 *  - Polygon: `maxBlockRange: null`, `maxResults: null` — no range cap
 *    was found up to 200,000 blocks and no result cap was found up to
 *    723,317 logs in one response (224 seconds). The practical limit is
 *    the request timeout, not a declared cap, so both stay null and the
 *    planner starts conservatively. Archive depths still differ by data
 *    type: logs back to genesis, state only the last 1,024 blocks.
 *  - Base: identical to Ethereum — `maxBlockRange: 100001`,
 *    `maxResults: 20000`, same verbatim messages.
 *  - Optimism: `maxBlockRange: null` — no range rejection was ever
 *    observed; 10,000 blocks pass and anything wider fails with the
 *    prune error (code 4444), not a range error, because the requested
 *    range falls outside the ~10,080-block sliding window. The window
 *    (declared as the 10,000-block logs/state depths) is what binds, so
 *    no range number is invented here. `maxResults: 20000` (same message
 *    shape as Ethereum).
 *
 * The limit matcher only claims the two errors splitting can fix: a
 * too-wide range (`block_range`) and a too-dense range (`result_count`).
 * Everything else stays unmatched and reaches the client as a final
 * domain error. In particular:
 *
 *  - `-32602 "block range extends beyond current head block"` is about
 *    the range's END, not its width — splitting cannot fix it, because
 *    every sub-range still ends past the head. The caller must clamp
 *    `toBlock` to the head first. (The gateway already resolves a
 *    `"latest"` tag to the fetched head; a numeric `toBlock` above the
 *    head is not clamped anywhere yet — that is follow-up work, not a
 *    limit this matcher may claim.)
 *  - `-32602 "invalid block range params"` (`fromBlock > toBlock`) and
 *    `-32602 "Invalid params"` (a bad `trace_call` param) are caller
 *    bugs, not limits.
 *  - `-32002 "request timed out"` (a giant Polygon scan) is a timeout,
 *    not a limit.
 *  - `-32008 "Response is too big"` is a gateway response-size cap on
 *    the reth-backed chains, not a splittable limit.
 *  - Code `4444 "pruned history unavailable"` is a prune signal, not a
 *    limit: a smaller chunk starting before the earliest available
 *    block fails the same way. It belongs to the capability matcher,
 *    not here.
 */
const LIMITS: Record<
  ValidationcloudChain,
  { maxBlockRange: number | null; maxResults: number | null; logsDepth: number | null; stateDepth: number | null }
> = {
  ethereum: {
    maxBlockRange: 100001,
    maxResults: 20000,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  bsc: {
    maxBlockRange: 1001,
    maxResults: 20000,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  polygon: {
    maxBlockRange: null,
    maxResults: null,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: 1024,
  },
  base: {
    maxBlockRange: 100001,
    maxResults: 20000,
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  },
  optimism: {
    maxBlockRange: null,
    maxResults: 20000,
    logsDepth: 10_000,
    stateDepth: 10_000,
  },
}

export const validationcloudLimits = (chain: string): readonly MethodLimitProfile[] => {
  const entry = (LIMITS as Record<string, (typeof LIMITS)[ValidationcloudChain] | undefined>)[chain]
  if (entry === undefined) {
    throw new Error(`validationcloud: no limit profile for chain ${chain}`)
  }
  return [
    {
      method: "eth_getLogs",
      maxBlockRange: entry.maxBlockRange,
      maxResults: entry.maxResults,
      logsDepth: entry.logsDepth,
      stateDepth: entry.stateDepth,
      matchLimitError: matchValidationcloudLimitError,
    },
  ]
}

/** The limit-error matcher, exported for tests. */
export const matchValidationcloudLimitError: LimitErrorMatcher = (error) => {
  // BSC range: -32005 is ONLY a range limit here. Never reuse another
  // provider's -32005 matcher: elsewhere the same code means something
  // else entirely (a NodeReal usage message on dRPC, for example).
  if (error.code === -32005 && /exceeded max range limit for eth_getlogs/i.test(error.message)) {
    return "block_range"
  }
  if (error.code === -32602 && /query exceeds max block range \d+/i.test(error.message)) {
    return "block_range"
  }
  if (error.code === -32602 && /query exceeds max results \d+/i.test(error.message)) {
    return "result_count"
  }
  return null
}
