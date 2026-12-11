/**
 * Generic `eth_getLogs` limit profile, built from the operator's config.
 *
 * The generic provider has no measured limits of its own: the operator
 * declares what their endpoint tolerates (`max_block_range`,
 * `max_results` in the provider config). With neither declared, no
 * profile is returned and the planner uses its conservative fallback
 * (10-block chunks) with the engine's generic limit matcher. With at
 * least one declared, the profile repeats the instance's archive
 * depths, so the planner reads the limit and the archive capability
 * from one declaration. No limit-error matcher is declared here: an
 * endpoint with no known error shapes is matched by the generic
 * table, which only recognises shapes recorded verbatim from live
 * measurement.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

/** The limits an operator declares for their endpoint (`null` = unknown). */
export type GenericLimitOptions = {
  maxBlockRange: number | null
  maxResults: number | null
  logsDepth: number | null
  stateDepth: number | null
}

/**
 * Build the generic provider's `eth_getLogs` profile from its config.
 * Empty when the operator declared no limit: declaring an invented
 * number would be worse than the conservative fallback.
 */
export const genericLimits = (options: GenericLimitOptions): readonly MethodLimitProfile[] => {
  if (options.maxBlockRange === null && options.maxResults === null) return []
  return [
    {
      method: "eth_getLogs",
      maxBlockRange: options.maxBlockRange,
      maxResults: options.maxResults,
      logsDepth: options.logsDepth,
      stateDepth: options.stateDepth,
    },
  ]
}
