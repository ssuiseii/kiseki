import type { LimitErrorMatcher, MethodLimitProfile } from "@kiseki/engine"

/**
 * dRPC `eth_getLogs` limits (measured, notes/research-notes/drpc-provider.md
 * §5, 2026-12-09):
 *
 *  - `maxBlockRange: 101` — a 101-block inclusive window passes, 102 fails
 *    (HTTP 400, code 35, `"ranges over 100 blocks are not supported on
 *    free plan"`). Note the off-by-one: the message says 100, the
 *    measured boundary is 101 inclusive.
 *  - `maxResults: 20000` — the docs say 10,000; measured 20,000 (HTTP 200,
 *    code -32602, `"query exceeds max results 20000, retry with the range
 *    <a>-<b>"`).
 *  - Archive depth is per-chain, not per-provider: Ethereum and
 *    Optimism are full archive, BSC is not (state ~10k–20k back, so
 *    the BSC instance declares a conservative 10,000-block depth for
 *    both logs and state until logs are measured separately) — so this
 *    is a factory, and `index.ts` passes each instance's own depths.
 *    Archive ROUTING does not read this field (it reads the adapter
 *    capability), but the values must still be true here or the
 *    declaration would lie about the chain.
 *
 * The limit matcher only claims the two errors splitting can fix:
 * a too-wide range (`block_range`) and a too-dense range (`result_count`).
 * The BSC `"only the latest 250 blocks are served"` message is about the
 * range's AGE, not its width — splitting cannot fix it — so it stays
 * unmatched and reaches the client as a final domain error.
 */
export type DrpcArchiveDepths = {
  logsDepth: number | null
  stateDepth: number | null
}

export const drpcLimits = (depths: DrpcArchiveDepths): readonly MethodLimitProfile[] => [
  {
    method: "eth_getLogs",
    maxBlockRange: 101,
    maxResults: 20000,
    logsDepth: depths.logsDepth,
    stateDepth: depths.stateDepth,
    matchLimitError: (error) => {
      if (error.code === 35 && /ranges over \d+ blocks/i.test(error.message)) {
        return "block_range"
      }
      if (error.code === -32602 && /query exceeds max results \d+/i.test(error.message)) {
        return "result_count"
      }
      return null
    },
  },
]

/** The limit-error matcher, exported for tests. */
export const matchDrpcLimitError: LimitErrorMatcher =
  drpcLimits({ logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY })[0]!
    .matchLimitError!
