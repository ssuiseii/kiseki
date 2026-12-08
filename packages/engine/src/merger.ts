/**
 * The `eth_getLogs` merger — pure functions over chunk results.
 *
 * Chunks arrive in any order (parallel fan-out) and may overlap after a
 * limit split, so the merge must sort and dedupe instead of trusting
 * arrival order. Sorting is numeric on hex quantities — lexical order
 * would put `0x10` before `0x9`. Deduplication is by
 * `transactionHash:logIndex` when both are present, falling back to the
 * whole log object: the same log must never appear twice in the answer
 * just because two chunks overlapped.
 *
 * The ceiling is enforced here, not by truncation: returning a silently
 * partial log list would be a wrong answer. Exceeding it fails the item
 * (the gateway answers the existing pre-flight/fail-fast path; the
 * `-32009` contract is deferred and deliberately NOT implemented here).
 */

export type LogEntry = {
  blockNumber?: unknown
  logIndex?: unknown
  transactionHash?: unknown
  [key: string]: unknown
}

const hexToBigInt = (value: unknown): bigint => {
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) {
    return BigInt(value)
  }
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value))
  return 0n
}

const dedupeKey = (log: LogEntry): string => {
  if (typeof log.transactionHash === "string" && log.logIndex !== undefined) {
    return `${log.transactionHash}:${String(log.logIndex)}`
  }
  return JSON.stringify(log)
}

const compareLogs = (a: LogEntry, b: LogEntry): number => {
  const block = hexToBigInt(a.blockNumber) - hexToBigInt(b.blockNumber)
  if (block !== 0n) return block < 0n ? -1 : 1
  const index = hexToBigInt(a.logIndex) - hexToBigInt(b.logIndex)
  if (index !== 0n) return index < 0n ? -1 : 1
  return 0
}

/** Flatten chunk results, sort by (blockNumber, logIndex), dedupe. */
export function mergeLogs(chunks: readonly unknown[][]): unknown[] {
  const seen = new Set<string>()
  const merged: unknown[] = []
  for (const chunk of chunks) {
    for (const log of chunk) {
      if (typeof log !== "object" || log === null) {
        merged.push(log)
        continue
      }
      const key = dedupeKey(log as LogEntry)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(log)
    }
  }
  merged.sort((a, b) => {
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return 0
    return compareLogs(a as LogEntry, b as LogEntry)
  })
  return merged
}

export type MergeLogsResult =
  | { ok: true; logs: unknown[] }
  | { ok: false; reason: "log_ceiling_exceeded"; total: number; maxLogs: number }

/** Merge and enforce the total-log ceiling (default 100,000 — see dispatcher). */
export function mergeLogsChecked(
  chunks: readonly unknown[][],
  maxLogs: number,
): MergeLogsResult {
  const logs = mergeLogs(chunks)
  if (logs.length > maxLogs) {
    return { ok: false, reason: "log_ceiling_exceeded", total: logs.length, maxLogs }
  }
  return { ok: true, logs }
}
