import { describe, expect, test } from "vitest"
import { mergeLogs, mergeLogsChecked } from "../src/index.js"

const log = (block: number, index: number) => ({
  blockNumber: `0x${block.toString(16)}`,
  logIndex: `0x${index.toString(16)}`,
  transactionHash: `0x${(block * 16 + index).toString(16).padStart(64, "0")}`,
  address: "0x0000000000000000000000000000000000000001",
})

describe("mergeLogs", () => {
  test("sorts by (blockNumber, logIndex) numerically, not lexically", () => {
    const merged = mergeLogs([
      [log(16, 0), log(9, 2)],
      [log(9, 1)],
    ])
    expect(merged).toEqual([log(9, 1), log(9, 2), log(16, 0)])
  })

  test("dedupes overlapping chunks by transactionHash:logIndex", () => {
    const merged = mergeLogs([
      [log(10, 0), log(10, 1)],
      [log(10, 1), log(11, 0)],
    ])
    expect(merged).toHaveLength(3)
    expect(merged).toEqual([log(10, 0), log(10, 1), log(11, 0)])
  })

  test("keeps logs without a transaction hash by whole-object dedupe", () => {
    const merged = mergeLogs([[{ blockNumber: "0x1", logIndex: "0x0", data: "x" }], [{ blockNumber: "0x1", logIndex: "0x0", data: "x" }]])
    expect(merged).toHaveLength(1)
  })

  test("empty chunks merge to an empty list", () => {
    expect(mergeLogs([[], []])).toEqual([])
  })
})

describe("mergeLogsChecked", () => {
  test("passes under the ceiling", () => {
    const result = mergeLogsChecked([[log(1, 0), log(2, 0)]], 100)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.logs).toHaveLength(2)
  })

  test("fails instead of truncating over the ceiling", () => {
    const result = mergeLogsChecked([[log(1, 0), log(2, 0), log(3, 0)]], 2)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe("log_ceiling_exceeded")
    expect(result.total).toBe(3)
    expect(result.maxLogs).toBe(2)
  })
})
