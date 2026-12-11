/**
 * Canonical ordering + formatting (namespace.ts, LOCKED 2026-12-08):
 * lists ordered by block are newest-first, addresses are lowercase, and
 * hex quantities / valueRaw are minimal. These tests pin the rule at the
 * source; the provider suites pin it at each translation.
 */

import { describe, expect, test } from "vitest"
import {
  canonicalAddress,
  canonicalHexQuantity,
  canonicalValueRaw,
  parseCanonicalResult,
  sortCanonicalNewestFirst,
  tokenAmountFromRaw,
} from "../src/canonical/namespace.js"

const ADDRESS = "0x0000000000000000000000000000000000000001"
const HASH = "0x0000000000000000000000000000000000000000000000000000000000000001"
const AMOUNT = { value: "1", valueRaw: "0x1" }

describe("sortCanonicalNewestFirst", () => {
  test("sorts by blockNumber descending", () => {
    const items = [
      { blockNumber: "0x5a", transactionIndex: 1 },
      { blockNumber: "0x64", transactionIndex: 0 },
      { blockNumber: "0x50", transactionIndex: 9 },
    ]
    expect(sortCanonicalNewestFirst(items).map((item) => item.blockNumber)).toEqual([
      "0x64",
      "0x5a",
      "0x50",
    ])
  })

  test("compares blockNumbers numerically, not lexicographically", () => {
    // "0x64" (100) > "0x5a" (90): a string sort would put "0x5a" first.
    const items = [{ blockNumber: "0x5a" }, { blockNumber: "0x64" }]
    expect(sortCanonicalNewestFirst(items).map((item) => item.blockNumber)).toEqual([
      "0x64",
      "0x5a",
    ])
  })

  test("same block: transactionIndex desc, then logIndex desc, then index desc", () => {
    const items = [
      { blockNumber: "0x64", transactionIndex: 1, logIndex: 0, index: 0 },
      { blockNumber: "0x64", transactionIndex: 1, logIndex: 2, index: 0 },
      { blockNumber: "0x64", transactionIndex: 2, logIndex: 0, index: 0 },
      { blockNumber: "0x64", transactionIndex: 1, logIndex: 2, index: 3 },
    ]
    expect(
      sortCanonicalNewestFirst(items).map(
        (item) => `${item.transactionIndex}/${item.logIndex}/${item.index}`,
      ),
    ).toEqual(["2/0/0", "1/2/3", "1/2/0", "1/0/0"])
  })

  test("a full tie keeps upstream relative order (stable sort)", () => {
    const items = [
      { blockNumber: "0x64", logIndex: 1 },
      { blockNumber: "0x64", logIndex: 1 },
    ]
    const sorted = sortCanonicalNewestFirst(items)
    expect(sorted[0]).toBe(items[0])
    expect(sorted[1]).toBe(items[1])
  })

  test("a missing index field sorts after a present one", () => {
    const items = [
      { blockNumber: "0x64" },
      { blockNumber: "0x64", logIndex: 0 },
    ]
    expect(sortCanonicalNewestFirst(items)).toEqual([items[1], items[0]])
  })

  test("does not mutate the input array", () => {
    const items = [{ blockNumber: "0x5a" }, { blockNumber: "0x64" }]
    sortCanonicalNewestFirst(items)
    expect(items[0]!.blockNumber).toBe("0x5a")
  })
})

describe("canonical formatting", () => {
  test("canonicalAddress lowercases", () => {
    expect(canonicalAddress("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045")).toBe(
      "0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
    )
  })

  test("canonicalHexQuantity strips leading zeros, 0x0 for zero", () => {
    expect(
      canonicalHexQuantity(
        "0x0000000000000000000000000000000000000000000000000de0b6b3a7640000",
      ),
    ).toBe("0xde0b6b3a7640000")
    expect(canonicalHexQuantity("0x048")).toBe("0x48")
    expect(canonicalHexQuantity("0x0")).toBe("0x0")
    expect(canonicalHexQuantity("0x000")).toBe("0x0")
  })

  test("canonicalValueRaw is minimal hex, never 32-byte padded", () => {
    expect(
      canonicalValueRaw(
        "0x00000000000000000000000000000000000000000000000393ef1a5127c80000",
      ),
    ).toBe("0x393ef1a5127c80000")
  })

  test("tokenAmountFromRaw normalizes a padded valueRaw", () => {
    const amount = tokenAmountFromRaw(
      "0x00000000000000000000000000000000000000000000000393ef1a5127c80000",
    )
    expect(amount.value).toBe("66000000000000000000")
    expect(amount.valueRaw).toBe("0x393ef1a5127c80000")
  })
})

describe("canonical transactions carry no nonce", () => {
  // One upstream cannot supply a nonce at all, so the field is dropped
  // from the shape entirely: the same transaction must look identical
  // whichever provider served it. A result that still carries one is
  // rejected by the strict shape instead of passing through.
  const transaction = {
    hash: HASH,
    blockNumber: "0x1",
    from: ADDRESS,
    to: ADDRESS,
    value: AMOUNT,
  }
  const transactionDetail = {
    ...transaction,
    status: "ok",
    result: "success",
    revertReason: null,
    tokenTransfers: [],
  }

  test("a transaction list with a nonce is rejected", () => {
    expect(
      parseCanonicalResult("kiseki_getTransactionsByAddress", {
        chain: "ethereum",
        transactions: [{ ...transaction, nonce: "0x0" }],
        nextPage: null,
      }),
    ).toBeUndefined()
  })

  test("a transaction list without a nonce parses", () => {
    const parsed = parseCanonicalResult("kiseki_getTransactionsByAddress", {
      chain: "ethereum",
      transactions: [transaction],
      nextPage: null,
    })
    expect(parsed).toBeDefined()
    expect(parsed?.transactions).toHaveLength(1)
    expect(parsed?.transactions[0]).not.toHaveProperty("nonce")
  })

  test("a transaction detail with a nonce is rejected", () => {
    expect(
      parseCanonicalResult("kiseki_getTransactionByHash", {
        chain: "ethereum",
        transaction: { ...transactionDetail, nonce: "0x0" },
      }),
    ).toBeUndefined()
  })

  test("a transaction detail without a nonce parses", () => {
    const parsed = parseCanonicalResult("kiseki_getTransactionByHash", {
      chain: "ethereum",
      transaction: transactionDetail,
    })
    expect(parsed).toBeDefined()
    expect(parsed?.transaction).not.toHaveProperty("nonce")
  })
})
