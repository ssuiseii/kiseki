/**
 * Latency scoring from previous requests only (Topic 1 update, 11 Dec 2026).
 *
 * Zero hedging: a slow chunk is never duplicated to another upstream —
 * every copy burns quota with no refund. Instead the scheduler learns
 * from requests that already happened:
 *
 *  - Score per `(chain, provider, method)`, from the normalized latency
 *    of finished chunks: milliseconds per log when the chunk returned
 *    logs, milliseconds per block otherwise. Raw wall time is never
 *    compared directly — a 218-block chunk returning 14k logs is not
 *    "slower" than a 10-block chunk returning 600 logs.
 *  - A slow chunk drops the provider's priority automatically: its
 *    normalized latency rises, so it sorts behind faster providers.
 *  - Recovery is exponential backoff, not a fixed 5–10 minutes:
 *    1 → 2 → 5 → 10 minutes. When the cooldown expires the provider is
 *    not restored to full priority at once: it first serves one small
 *    probe chunk (same method and filter, small range). A fast probe
 *    restores it gradually; a slow probe extends the cooldown.
 *
 * This tracker is deliberately separate from the credit buckets and the
 * reactive 429/5xx cooldowns: a provider can be fast but out of credit
 * (unusable) or slow but full of credit (usable, deprioritized). The
 * dispatcher combines both signals when it picks a candidate.
 */

export const LATENCY_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const

/** A chunk slower than this multiple of the best provider is "slow". */
export const SLOW_LATENCY_MULTIPLE = 2

export type LatencyKey = {
  chain: string
  provider: string
  method: string
}

type LatencyState = {
  /** EWMA of normalized latency (ms per log, or ms per block when empty). */
  ewma: number
  samples: number
  /** Epoch ms until which the provider is in latency cooldown (0 = none). */
  cooldownUntilMs: number
  /** Backoff step index into LATENCY_BACKOFF_MS (0 = no backoff). */
  backoffStep: number
  /** True when the cooldown expired and a probe chunk is due. */
  probeDue: boolean
}

const keyOf = (key: LatencyKey): string => `${key.chain}|${key.provider}|${key.method}`

const EWMA_ALPHA = 0.25
const MAX_SAMPLES = 100

/** Per-(chain, provider, method) latency state. Not persisted (v1). */
export class LatencyTracker {
  private readonly states = new Map<string, LatencyState>()

  /** Normalized latency of one finished chunk. */
  static normalizedMs(durationMs: number, logs: number, blocks: number): number {
    if (logs > 0) return durationMs / logs
    return durationMs / Math.max(1, blocks)
  }

  record(
    key: LatencyKey,
    durationMs: number,
    logs: number,
    blocks: number,
    nowMs: number,
    opts: { probe?: boolean } = {},
  ): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return
    const id = keyOf(key)
    const normalized = LatencyTracker.normalizedMs(durationMs, logs, blocks)
    const prev = this.states.get(id)
    if (prev === undefined) {
      this.states.set(id, {
        ewma: normalized,
        samples: 1,
        cooldownUntilMs: 0,
        backoffStep: 0,
        probeDue: false,
      })
      return
    }
    prev.ewma += EWMA_ALPHA * (normalized - prev.ewma)
    prev.samples = Math.min(prev.samples + 1, MAX_SAMPLES)
    // A slow chunk drops priority by entering cooldown. "Slow" is
    // judged against the best known provider for the same chain+method.
    // Probe chunks never trigger this directly — the caller judges the
    // probe outcome via noteProbeResult instead.
    if (opts.probe === true) return
    const best = this.bestEwma(key.chain, key.method)
    if (best !== undefined && prev.ewma > best * SLOW_LATENCY_MULTIPLE && durationMs > 1000) {
      this.markSlow(id, nowMs)
    }
  }

  /** Best (lowest) EWMA for a chain+method, optionally excluding one provider. */
  bestScore(chain: string, method: string, excludeProvider?: string): number | undefined {
    let best: number | undefined
    for (const [id, state] of this.states) {
      if (!id.startsWith(`${chain}|`) || !id.endsWith(`|${method}`)) continue
      if (excludeProvider !== undefined && id === `${chain}|${excludeProvider}|${method}`) continue
      if (state.cooldownUntilMs > 0) continue
      if (best === undefined || state.ewma < best) best = state.ewma
    }
    return best
  }

  /** Current normalized-latency estimate, or undefined when unknown. */
  score(key: LatencyKey): number | undefined {
    return this.states.get(keyOf(key))?.ewma
  }

  isCoolingDown(key: LatencyKey, nowMs: number): boolean {
    const state = this.states.get(keyOf(key))
    if (state === undefined) return false
    if (state.cooldownUntilMs === 0) return false
    if (nowMs >= state.cooldownUntilMs) {
      state.probeDue = true
      state.cooldownUntilMs = 0
      return false
    }
    return true
  }

  /** True when this provider's next chunk must be a small probe chunk. */
  isProbeDue(key: LatencyKey): boolean {
    return this.states.get(keyOf(key))?.probeDue ?? false
  }

  /** Outcome of a probe chunk: fast restores gradually, slow extends. */
  noteProbeResult(key: LatencyKey, fast: boolean, nowMs: number): void {
    const id = keyOf(key)
    const state = this.states.get(id)
    if (state === undefined) return
    state.probeDue = false
    if (fast) {
      // Gradual restore: one step down, not a jump to full priority.
      state.backoffStep = Math.max(0, state.backoffStep - 1)
      state.cooldownUntilMs = 0
    } else {
      this.markSlow(id, nowMs)
    }
  }

  private bestEwma(chain: string, method: string): number | undefined {
    let best: number | undefined
    for (const [id, state] of this.states) {
      if (!id.startsWith(`${chain}|`) || !id.endsWith(`|${method}`)) continue
      if (state.cooldownUntilMs > 0) continue
      if (best === undefined || state.ewma < best) best = state.ewma
    }
    return best
  }

  private markSlow(id: string, nowMs: number): void {
    const state = this.states.get(id)
    if (state === undefined) return
    const step = Math.min(state.backoffStep, LATENCY_BACKOFF_MS.length - 1)
    state.cooldownUntilMs = nowMs + LATENCY_BACKOFF_MS[step]!
    state.backoffStep = Math.min(state.backoffStep + 1, LATENCY_BACKOFF_MS.length)
    state.probeDue = false
  }
}
