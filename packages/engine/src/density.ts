/**
 * Per-filter log-density history (Topic 1, §4.4/§4.9).
 *
 * Density is a property of the chain + filter, not of the provider: the
 * same USDC filter returns the same logs per block on Alchemy and Ankr
 * (572 logs / 9 blocks = 63.6/block, measured twice). The planner and the
 * pre-flight estimator therefore key history by a filter fingerprint:
 * `(chain, address lowercase, topics[0], number of topics)`.
 *
 * v1 is in-memory per process; v2 may persist it. Samples come only from
 * chunks that actually completed, so a cold filter has no history and
 * must go through the probe path instead of a fabricated fallback.
 *
 * The safety factor 0.7 in the planner is an interim guess with no
 * statistical foundation yet (plan §4.5). Once enough chunk samples
 * exist per fingerprint, `p90()` replaces it via
 * `floor(maxResults / P90_density)`.
 */

export type DensitySample = {
  /** Exponentially weighted mean logs/block. */
  ewma: number
  /** 90th percentile of observed per-chunk densities. */
  p90: number
  /** Number of chunk samples recorded. */
  count: number
}

const EWMA_ALPHA = 0.2
const MAX_SAMPLES = 200

export function filterFingerprint(
  chain: string,
  filter: Record<string, unknown>,
): string {
  const address =
    typeof filter.address === "string" ? filter.address.toLowerCase() : ""
  const topics = Array.isArray(filter.topics) ? filter.topics : []
  const firstTopic = typeof topics[0] === "string" ? topics[0].toLowerCase() : ""
  return `${chain}|${address}|${firstTopic}|${topics.length}`
}

/** In-memory density history, keyed by filter fingerprint. */
export class DensityHistory {
  private readonly samples = new Map<string, number[]>()
  private readonly ewma = new Map<string, number>()

  record(fingerprint: string, logsPerBlock: number): void {
    if (!Number.isFinite(logsPerBlock) || logsPerBlock < 0) return
    const list = this.samples.get(fingerprint) ?? []
    list.push(logsPerBlock)
    if (list.length > MAX_SAMPLES) list.shift()
    this.samples.set(fingerprint, list)
    const prev = this.ewma.get(fingerprint)
    this.ewma.set(
      fingerprint,
      prev === undefined ? logsPerBlock : prev + EWMA_ALPHA * (logsPerBlock - prev),
    )
  }

  estimate(fingerprint: string): DensitySample | undefined {
    const list = this.samples.get(fingerprint)
    if (list === undefined || list.length === 0) return undefined
    const sorted = [...list].sort((a, b) => a - b)
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor(0.9 * sorted.length))]!
    return { ewma: this.ewma.get(fingerprint) ?? sorted[0]!, p90, count: list.length }
  }

  /** Density to size chunks with: P90 once enough samples exist, else EWMA. */
  sizingDensity(fingerprint: string): number | undefined {
    const estimate = this.estimate(fingerprint)
    if (estimate === undefined) return undefined
    return estimate.count >= 20 ? estimate.p90 : estimate.ewma
  }
}
