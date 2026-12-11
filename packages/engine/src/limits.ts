/**
 * Method limit profiles — provider-declared, engine-generic.
 *
 * Locked principle (Veliona, 7 Dec 2026): a provider declares its own
 * limits as data; the engine reads them generically. There are NO
 * provider-name branches anywhere in the engine, planner, or dispatcher.
 * A new provider (e.g. drpc) works by declaring its profile alone — no
 * engine code change. If you are about to write `if (provider === ...)`
 * in this package, stop: the profile is the place for that fact.
 *
 * Measured values only (research notes, 24 Nov 2026). Anything unmeasured
 * is `null` (unknown), never an invented number:
 *
 *  - Alchemy `eth_getLogs`: max 10 blocks inclusive (TERUKUR), no observed
 *    result cap (9,638 logs seen in one call). Limit error, verbatim:
 *    `-32600 "Under the Free tier plan, you can make eth_getLogs requests
 *    with up to a 10 block range. ... Upgrade to PAYG for expanded block
 *    range."`
 *  - Ankr `eth_getLogs`: max 10,000 results (TERUKUR), verbatim:
 *    `-32200 "query exceeds max results 10000, retry with the range
 *    26464256-26464264"`. Its second, block-range limit is INCONSISTENT
 *    (`-32062 "Block range is too large"`: 7,000 blocks failed at one
 *    start, 10,000 passed at an older start), so `maxBlockRange` is `null`
 *    and `unknownRangeLimit` is true — the planner caps density-derived
 *    chunks at the research note's conservative bound (1,000 blocks,
 *    which passed on all chains) instead of trusting any threshold.
 */

import type { JsonRpcError } from "./types/jsonrpc.js"

/** Which dimension of a limit an error proves was exceeded. */
export type LimitKind = "block_range" | "result_count"

/**
 * A provider's matcher for its own limit errors. Returns the dimension
 * the error proves, or `null` when the error is not a limit error for
 * this provider. Conservative by design: when unsure, return `null` —
 * a limit error mistaken for a domain error fails the item, while a
 * domain error mistaken for a limit error splits and re-burns quota.
 */
export type LimitErrorMatcher = (error: JsonRpcError) => LimitKind | null

/**
 * Archive depth: how far back from head this provider can serve a
 * historical range for the method (Topic 2, 11 Dec 2026). Archive is
 * NOT a boolean — it differs per provider, per chain, and per data type
 * (logs vs state), so a single flag misclassifies either way.
 *
 *  - `Infinity` = genesis (full archive).
 *  - a number = sliding window: at most that many blocks back from head.
 *  - `null` = unknown / unserved: never route a historical range there
 *    until it is measured.
 *
 * (The adapter's capability carries the same pair at the instance level;
 * the profile repeats it so the planner can read the limit and the
 * archive capability from one declaration.)
 */
export type ArchiveDepth = number | null

export const DEFAULT_UNMEASURED_DEPTH = 128

/**
 * Whether a provider with this depth can serve `fromBlock` when the
 * chain head is `head`. `null` depth is eligible only for a recent
 * range (within the unmeasured default), never for old history.
 */
export const isDepthEligible = (
  depth: ArchiveDepth,
  head: number | null,
  fromBlock: number,
): boolean => {
  if (head === null) return true
  if (depth === null) return head - fromBlock <= DEFAULT_UNMEASURED_DEPTH
  return head - fromBlock <= depth
}

/**
 * One method's declared limits, as exported by the provider package that
 * serves it. `null` means "no observed limit / unknown", never "zero".
 */
export type MethodLimitProfile = {
  /** E.g. `"eth_getLogs"`. */
  method: string
  /** Inclusive maximum block span of one call, or `null` when unknown. */
  maxBlockRange: number | null
  /** Maximum results of one call, or `null` when unknown. */
  maxResults: number | null
  /** Archive depth for `eth_getLogs` (logs data). See `ArchiveDepth`. */
  logsDepth: ArchiveDepth
  /** Archive depth for state methods (`eth_getBalance`, `eth_call`, …). */
  stateDepth: ArchiveDepth
  /**
   * True when the provider is known to have a block-range limit whose
   * threshold is NOT consistent (Ankr `-32062`): the planner must cap
   * density-derived chunks conservatively instead of trusting a number.
   */
  unknownRangeLimit?: boolean
  /** Provider-specific matcher for its limit errors, if any. */
  matchLimitError?: LimitErrorMatcher
}

/**
 * Generic limit matcher, used when a profile declares no matcher of its
 * own. It only recognises error shapes recorded verbatim in the research
 * notes — never a guessed message:
 *
 *  - `-32200` "query exceeds max results 10000, ..." → `result_count`
 *  - `-32062` "Block range is too large" → `block_range`
 *  - `-32600` "... up to a <n> block range ..." → `block_range`
 */
export const matchGenericLimitError: LimitErrorMatcher = (error) => {
  if (error.code === -32200) return "result_count"
  if (error.code === -32062) return "block_range"
  if (
    error.code === -32600 &&
    /up to a \d+ block range/i.test(error.message)
  ) {
    return "block_range"
  }
  return null
}

/** Classify an error through a profile, falling back to the generic table. */
export const limitKindFor = (
  profile: MethodLimitProfile | null | undefined,
  error: JsonRpcError,
): LimitKind | null => {
  if (profile?.matchLimitError !== undefined) {
    const verdict = profile.matchLimitError(error)
    if (verdict !== null) return verdict
  }
  return matchGenericLimitError(error)
}
