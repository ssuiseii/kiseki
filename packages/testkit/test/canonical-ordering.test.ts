/**
 * Cross-provider canonical ordering + formatting (namespace.ts, LOCKED
 * 2026-12-08): the same logical fixture through Ankr, Blockscout and
 * BSCTrace must produce the same canonical order (newest-first) and the
 * same formatting (lowercase addresses, minimal valueRaw) — the whole
 * point of the canonical namespace.
 *
 * Fixture-only: no live keys, no network. Each provider gets the same
 * logical data in its own native upstream shape, listed oldest-first
 * upstream, so the test proves the sort happens in Kiseki, not upstream.
 */

import { describe, expect, test } from "vitest"
import { checkTranslation } from "../src/index.js"
import { ANKR_TRANSLATIONS } from "../../providers/ankr/src/translate.js"
import { BLOCKSCOUT_TRANSLATIONS } from "../../providers/blockscout/src/translate.js"
import { BSCTRACE_TRANSLATIONS } from "../../providers/bsctrace/src/translate.js"
import type { MethodTranslation } from "@kiseki/engine"

const FROM = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const TO = "0xF51BC4633F5924465c8c6317169Faf3E4312E82F"
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
const HASH_NEW = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const HASH_OLD = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const TIMESTAMP = "2023-11-14T22:13:20.000Z" // unix 1700000000

const translation = (table: readonly MethodTranslation[], canonical: string) => {
  const found = table.find((t) => t.canonical === canonical)
  if (found === undefined) throw new Error(`missing translation ${canonical}`)
  return found
}

/* --- transfers: 1 token (18 decimals) at blocks 90 and 100 ---------------- */

const ankrTransfers = {
  transfers: [
    {
      fromAddress: FROM,
      toAddress: TO,
      contractAddress: USDC,
      valueRawInteger: "1000000000000000000",
      tokenDecimals: 18,
      transactionHash: HASH_OLD,
      blockHeight: 90,
      logIndex: 1,
      timestamp: 1_700_000_000,
    },
    {
      fromAddress: FROM,
      toAddress: TO,
      contractAddress: USDC,
      valueRawInteger: "1000000000000000000",
      tokenDecimals: 18,
      transactionHash: HASH_NEW,
      blockHeight: 100,
      logIndex: 2,
      timestamp: 1_700_000_000,
    },
  ],
}

const blockscoutTransfers = {
  items: [
    {
      transaction_hash: HASH_OLD,
      block_number: 90,
      log_index: 1,
      from: { hash: FROM },
      to: { hash: TO },
      token: { address_hash: USDC },
      total: { value: "1000000000000000000", decimals: "18" },
      timestamp: TIMESTAMP,
    },
    {
      transaction_hash: HASH_NEW,
      block_number: 100,
      log_index: 2,
      from: { hash: FROM },
      to: { hash: TO },
      token: { address_hash: USDC },
      total: { value: "1000000000000000000", decimals: "18" },
      timestamp: TIMESTAMP,
    },
  ],
  next_page_params: null,
}

const bsctraceTransfers = {
  data: {
    total: 2,
    list: [
      {
        hash: HASH_OLD,
        blockNum: "0x5a",
        blockTimeStamp: 1_700_000_000,
        from: FROM,
        to: TO,
        // 32-byte padded upstream: the canonical valueRaw must be minimal.
        value: "0x0000000000000000000000000000000000000000000000000de0b6b3a7640000",
        decimal: "18",
        contractAddress: USDC,
        logIndex: 1,
      },
      {
        hash: HASH_NEW,
        blockNum: "0x64",
        blockTimeStamp: 1_700_000_000,
        from: FROM,
        to: TO,
        value: "0x0000000000000000000000000000000000000000000000000de0b6b3a7640000",
        decimal: "18",
        contractAddress: USDC,
        logIndex: 2,
      },
    ],
    total_num: 2,
  },
  code: 0,
  msg: "success",
}

/* --- transactions: value 0 at blocks 90 and 100 --------------------------- */

const ankrTransactions = {
  transactions: [
    {
      hash: HASH_OLD,
      blockNumber: "0x5a",
      from: FROM,
      to: TO,
      value: "0x0",
      nonce: "0x1",
      timestamp: "0x6553f100",
    },
    {
      hash: HASH_NEW,
      blockNumber: "0x64",
      from: FROM,
      to: TO,
      value: "0x0",
      nonce: "0x2",
      timestamp: "0x6553f100",
    },
  ],
}

const blockscoutTransactions = {
  items: [
    {
      hash: HASH_OLD,
      block_number: 90,
      from: { hash: FROM },
      to: { hash: TO },
      value: "0",
      nonce: 1,
      timestamp: TIMESTAMP,
    },
    {
      hash: HASH_NEW,
      block_number: 100,
      from: { hash: FROM },
      to: { hash: TO },
      value: "0",
      nonce: 2,
      timestamp: TIMESTAMP,
    },
  ],
  next_page_params: null,
}

const bsctraceTransactions = {
  data: {
    total: 2,
    list: [
      {
        hash: HASH_OLD,
        blockNum: "0x5a",
        blockTimeStamp: 1_700_000_000,
        from: FROM,
        to: TO,
        value: "0x0",
      },
      {
        hash: HASH_NEW,
        blockNum: "0x64",
        blockTimeStamp: 1_700_000_000,
        from: FROM,
        to: TO,
        value: "0x0",
      },
    ],
    total_num: 2,
  },
  code: 0,
  msg: "success",
}

type TransferResult = {
  transfers: {
    transactionHash: string
    blockNumber: string
    logIndex?: number
    from: string
    to: string
    contract?: string
    value: { value: string; valueRaw: string }
    timestamp?: string
  }[]
}

type TransactionsResult = {
  transactions: {
    hash: string
    blockNumber: string
    from: string
    to: string | null
    value: { value: string; valueRaw: string }
    timestamp?: string
  }[]
}

describe("cross-provider canonical ordering", () => {
  test("getTokenTransfers: identical order and formatting from all three providers", () => {
    const ankr = checkTranslation(
      translation(ANKR_TRANSLATIONS, "kiseki_getTokenTransfers"),
      [{ address: FROM }],
      "ethereum",
      ankrTransfers,
    ) as TransferResult
    const blockscout = checkTranslation(
      translation(BLOCKSCOUT_TRANSLATIONS, "kiseki_getTokenTransfers"),
      [{ address: FROM }],
      "ethereum",
      blockscoutTransfers,
    ) as TransferResult
    const bsctrace = checkTranslation(
      translation(BSCTRACE_TRANSLATIONS, "kiseki_getTokenTransfers"),
      [{ address: FROM }],
      "bsc",
      bsctraceTransfers,
    ) as TransferResult

    for (const result of [ankr, blockscout, bsctrace]) {
      expect(result.transfers.map((t) => t.transactionHash)).toEqual([HASH_NEW, HASH_OLD])
      expect(result.transfers.map((t) => t.blockNumber)).toEqual(["0x64", "0x5a"])
      expect(result.transfers[0]!.from).toBe(FROM.toLowerCase())
      expect(result.transfers[0]!.to).toBe(TO.toLowerCase())
      expect(result.transfers[0]!.contract).toBe(USDC.toLowerCase())
      expect(result.transfers[0]!.value).toEqual({ value: "1", valueRaw: "0xde0b6b3a7640000" })
    }
    // Same order, same formatting, same values: the three canonical
    // transfer arrays are identical (only `chain` differs per provider).
    expect(blockscout.transfers).toEqual(ankr.transfers)
    expect(bsctrace.transfers).toEqual(ankr.transfers)
  })

  test("getTransactionsByAddress: identical order and formatting from all three providers", () => {
    const ankr = checkTranslation(
      translation(ANKR_TRANSLATIONS, "kiseki_getTransactionsByAddress"),
      [{ address: FROM }],
      "ethereum",
      ankrTransactions,
    ) as TransactionsResult
    const blockscout = checkTranslation(
      translation(BLOCKSCOUT_TRANSLATIONS, "kiseki_getTransactionsByAddress"),
      [{ address: FROM }],
      "ethereum",
      blockscoutTransactions,
    ) as TransactionsResult
    const bsctrace = checkTranslation(
      translation(BSCTRACE_TRANSLATIONS, "kiseki_getTransactionsByAddress"),
      [{ address: FROM }],
      "bsc",
      bsctraceTransactions,
    ) as TransactionsResult

    for (const result of [ankr, blockscout, bsctrace]) {
      expect(result.transactions.map((t) => t.hash)).toEqual([HASH_NEW, HASH_OLD])
      expect(result.transactions.map((t) => t.blockNumber)).toEqual(["0x64", "0x5a"])
      expect(result.transactions[0]!.from).toBe(FROM.toLowerCase())
      expect(result.transactions[0]!.to).toBe(TO.toLowerCase())
      expect(result.transactions[0]!.value).toEqual({ value: "0", valueRaw: "0x0" })
    }
    // `nonce` is gone from the canonical shape entirely (Veliona, 8 Dec
    // 2026, option A): BSCTrace has no nonce to map, so the same fixture
    // transaction must now be identical across all three providers, with
    // no `nonce` key on any of them. Anyone needing a nonce uses standard
    // eth_getTransactionByHash.
    for (const result of [ankr, blockscout, bsctrace]) {
      for (const tx of result.transactions) expect(tx).not.toHaveProperty("nonce")
    }
    expect(blockscout.transactions).toEqual(ankr.transactions)
    expect(bsctrace.transactions).toEqual(ankr.transactions)
  })
})
