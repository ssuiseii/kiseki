/**
 * Ankr conformance: every translation in `ANKR_TRANSLATIONS` is run through
 * the testkit's `checkTranslation` — `mapRequest` must accept the canonical
 * params and `mapResponse` must produce a result that validates against the
 * canonical schema. Fixtures are copied verbatim from the old repo's
 * `packages/upstream-ankr/test/ankr.test.ts` (live responses, 2026-11-22).
 */

import { describe, expect, test } from "vitest"
import { CanonicalDomainError, isUnservableRequest, limitKindFor, type JsonRpcError } from "@kiseki/engine"
import { checkTranslation, checkTranslationRejects } from "@kiseki/testkit"
import { defaults } from "../src/defaults.js"
import { matchAnkrCapability } from "../src/errors.js"
import { ankrLimits } from "../src/limits.js"
import {
  ANKR_CHAIN_ALIASES,
  ANKR_TRANSLATIONS,
  mergeAnkrBalancePages,
} from "../src/translate.js"

const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7"
const BAYC = "0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D"

const translation = (canonical: string) => {
  const found = ANKR_TRANSLATIONS.find((t) => t.canonical === canonical)
  if (found === undefined) throw new Error(`missing translation ${canonical}`)
  return found
}

// Live transfer: Ankr's `value` (34e18) disagrees with `valueRawInteger`
// (340e18) — the mapping must derive from the raw integer, not copy `value`.
const transferFixture = {
  fromAddress: VITALIK,
  toAddress: "0xF51BC4633F5924465c8c6317169Faf3E4312E82F",
  contractAddress: "0xd654bDD32FC99471455e86C2E7f7D7b6437e9179",
  value: "34000000000000000000",
  valueRawInteger: "340000000000000000000",
  blockchain: "eth",
  tokenName: "USDT",
  tokenSymbol: "USDT",
  tokenDecimals: 18,
  thumbnail: "",
  transactionHash: "0x932cdcd0c76e08cf8730af625a5bb5932b8412b09f9806285271fd9ff2ce28f7",
  blockHeight: 21_000_000,
  logIndex: 3,
  timestamp: 1_700_000_000,
  direction: "out",
}

const transfersResult = {
  nextPageToken: "eyJldGgiOnsidG9rZW4iOiJ4In19",
  transfers: [transferFixture],
  syncStatus: { timestamp: 1_795_279_019, lag: "-7s", status: "synced" },
}

const txFixture = {
  hash: "0x4a3012bda052db9840a2f7bb2465f17ba817ea597be976ccda254d9169575e58",
  blockNumber: "0x193c80a",
  from: "0xdaf6cf89a02ee0d13549a6f9ab6be306d30c46bb",
  to: VITALIK,
  value: "0x0",
  nonce: "0x48",
  timestamp: "0x6b015327",
  blockchain: "eth",
}

const balanceResult = {
  totalBalanceUsd: "237863.16",
  totalCount: 2,
  assets: [
    {
      blockchain: "eth",
      tokenName: "Ether",
      tokenSymbol: "ETH",
      tokenDecimals: 18,
      tokenType: "NATIVE",
      contractAddress: "0x0000000000000000000000000000000000000000",
      holderAddress: VITALIK,
      balance: "5.799563395714210716",
      balanceRawInteger: "5799563395714210716",
      balanceUsd: "9753.79",
      tokenPrice: "1681.81",
      thumbnail: "",
    },
    {
      blockchain: "eth",
      tokenName: "Tether",
      tokenSymbol: "USDT",
      tokenDecimals: 6,
      tokenType: "ERC20",
      contractAddress: USDT,
      holderAddress: VITALIK,
      balance: "1234.56789",
      balanceRawInteger: "1234567890",
      balanceUsd: "1234.1",
      tokenPrice: "0.9998",
      thumbnail: "",
    },
  ],
  syncStatus: { timestamp: 1_795_279_019, blockNumber: 26_464_715, lag: "-7s", status: "synced" },
}

const nftsResult = {
  owner: VITALIK,
  assets: [
    {
      blockchain: "eth",
      name: "vitalik.wei",
      tokenId: "34454361969670104802583458346517400542074712368450903800518897101070583190115",
      tokenUrl: "data:application/json;base64,eyJuYW1lIjoi…",
      imageUrl: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0i…",
      collectionName: "Wei Name Service",
      symbol: "WEI",
      contractType: "ERC721",
      contractAddress: "0x0000000000696760E15f265e828DB644A0c242EB",
      traits: [{ trait_type: "Length", value: "4" }],
    },
  ],
  nextPageToken: "eyJldGgiOnsidG9rZW4iOiJ6In19",
  syncStatus: { timestamp: 1_795_279_019, blockNumber: 26_464_715, lag: "-9s", status: "synced" },
}

const nftMetadataResult = {
  metadata: {
    blockchain: "eth",
    contractAddress: BAYC,
    tokenId: "1",
    contractType: "ERC721",
    collectionName: "BoredApeYachtClub",
    collectionSymbol: "BAYC",
  },
  attributes: { tokenUrl: "", imageUrl: "", name: "", description: "", contractType: "ERC721" },
  syncStatus: { timestamp: 1_795_279_019, blockNumber: 26_464_715, lag: "-9s", status: "synced" },
}

const tokenPriceResult = {
  usdPrice: "0.998666692814998",
  blockchain: "eth",
  contractAddress: USDT,
  syncStatus: { timestamp: 1_795_279_019, blockNumber: 26_464_715, lag: "-9s", status: "synced" },
}

describe("Ankr translations", () => {
  test("kiseki_getTokenTransfers with a contract filter is unservable, never silently unfiltered", () => {
    // ankr_getTokenTransfers documents no contract parameter, and an
    // undocumented contractAddress field is ignored upstream: the
    // translation must declare the request unservable so it regroups
    // instead of returning transfers of every token.
    const mapped = translation("kiseki_getTokenTransfers").mapRequest!(
      [{ address: VITALIK, contract: USDT }],
      "ethereum",
    )
    expect(isUnservableRequest(mapped)).toBe(true)
    if (isUnservableRequest(mapped)) expect(mapped.unservable).toBe("contract")
    const unfiltered = translation("kiseki_getTokenTransfers").mapRequest!(
      [{ address: VITALIK }],
      "ethereum",
    ) as Record<string, unknown>
    expect(unfiltered).not.toHaveProperty("contractAddress")
  })

  test("kiseki_getTokenTransfers returns newest-first even when Ankr answers oldest-first", () => {
    // Upstream order is ascending (oldest first); canonical order is
    // newest-first (namespace.ts), with lowercase addresses.
    const ascending = {
      transfers: [
        { ...transferFixture, blockHeight: 21_000_000, logIndex: 1, transactionHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        { ...transferFixture, blockHeight: 21_000_002, logIndex: 0, transactionHash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
        { ...transferFixture, blockHeight: 21_000_001, logIndex: 5, transactionHash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
      ],
    }
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VITALIK }],
      "ethereum",
      ascending,
    ) as { transfers: { transactionHash: string; blockNumber: string; from: string }[] }
    expect(result.transfers.map((t) => t.transactionHash)).toEqual([
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ])
    expect(result.transfers.map((t) => t.blockNumber)).toEqual(["0x1406f42", "0x1406f41", "0x1406f40"])
    expect(result.transfers[0]!.from).toBe(VITALIK.toLowerCase())
  })

  test("kiseki_getTransactionsByAddress returns newest-first and normalizes hex", () => {
    const ascending = {
      transactions: [
        { ...txFixture, blockNumber: "0x193c80a", nonce: "0x048", hash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        { ...txFixture, blockNumber: "0x193c80c", nonce: "0x49", hash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
      ],
    }
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VITALIK }],
      "ethereum",
      ascending,
    ) as { transactions: { hash: string; blockNumber: string; from: string }[] }
    expect(result.transactions.map((t) => t.hash)).toEqual([
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ])
    // The upstream nonce ("0x048") is dropped from the canonical shape
    // (see namespace.ts); the checksummed sender is lowercased.
    expect(result.transactions[1]).not.toHaveProperty("nonce")
    expect(result.transactions[0]!.from).toBe(txFixture.from.toLowerCase())
  })

  test("kiseki_getTokenTransfers derives the value from the raw integer", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VITALIK, fromBlock: "0x1400000", toBlock: "0x1400009" }],
      "ethereum",
      transfersResult,
    ) as { transfers: { value: { value: string } }[]; nextPage: string | null }
    expect(result.transfers[0]!.value.value).toBe("340")
    // The canonical cursor wraps the upstream page token in a namespaced
    // envelope; the token inside is the upstream's, verbatim.
    expect(
      JSON.parse(Buffer.from(result.nextPage!, "base64url").toString("utf8")),
    ).toEqual({ ns: "ankr", token: "eyJldGgiOnsidG9rZW4iOiJ4In19" })
  })

  test("cursors round-trip, foreign cursors regroup, legacy tokens pass through", () => {
    const tx = translation("kiseki_getTransactionsByAddress")
    const wrapped = Buffer.from(
      JSON.stringify({ ns: "ankr", token: "tok-page-2" }),
      "utf8",
    ).toString("base64url")
    expect(
      tx.mapRequest?.([{ address: VITALIK, nextPage: wrapped }], "ethereum"),
    ).toMatchObject({ pageToken: "tok-page-2" })
    // A token issued before the envelope existed is sent verbatim.
    expect(
      tx.mapRequest?.([{ address: VITALIK, nextPage: "tok-page-2" }], "ethereum"),
    ).toMatchObject({ pageToken: "tok-page-2" })
    // A cursor another provider issued regroups instead of being sent
    // upstream as a page token.
    const foreign = Buffer.from(
      JSON.stringify({ ns: "bsctrace", endpoint: "transactions", page: 2 }),
      "utf8",
    ).toString("base64url")
    const foreignMapped = tx.mapRequest?.([{ address: VITALIK, nextPage: foreign }], "ethereum")
    expect(isUnservableRequest(foreignMapped)).toBe(true)
    if (isUnservableRequest(foreignMapped)) expect(foreignMapped.unservable).toBe("nextPage")
    const legacyForeign = Buffer.from(
      JSON.stringify({ endpoint: "transactions", cursor: { block_number: 1 } }),
      "utf8",
    ).toString("base64url")
    const legacyMapped = tx.mapRequest?.(
      [{ address: VITALIK, nextPage: legacyForeign }],
      "ethereum",
    )
    expect(isUnservableRequest(legacyMapped)).toBe(true)
    if (isUnservableRequest(legacyMapped)) expect(legacyMapped.unservable).toBe("nextPage")
  })

  test("kiseki_getTransactionsByAddress maps a transaction", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VITALIK }],
      "ethereum",
      { transactions: [txFixture] },
    ) as { transactions: { hash: string; value: { value: string } }[] }
    expect(result.transactions[0]!.hash).toBe(txFixture.hash)
    expect(result.transactions[0]!.value.value).toBe("0")
  })

  test("kiseki_getAccountBalance splits native from tokens", () => {
    const result = checkTranslation(
      translation("kiseki_getAccountBalance"),
      [{ address: VITALIK }],
      "ethereum",
      balanceResult,
    ) as {
      balance: { value: string }
      tokens: { symbol?: string; balance: { value: string } }[]
    }
    expect(result.balance.value).toBe("5.799563395714210716")
    expect(result.tokens).toHaveLength(1)
    expect(result.tokens[0]!.symbol).toBe("USDT")
    expect(result.tokens[0]!.balance.value).toBe("1234.56789")
  })

  test("kiseki_getAccountBalance asks for the full inventory, largest page", () => {
    // Completeness rule (2026-12-08): `onlyWhitelisted` defaults to true
    // upstream (CoinGecko-listed tokens only) — the likely main cause of
    // the E2E gap — so Kiseki must send `false`, plus the max page size.
    const mapped = translation("kiseki_getAccountBalance").mapRequest!(
      [{ address: VITALIK }],
      "ethereum",
    ) as { onlyWhitelisted?: boolean; pageSize?: number }
    expect(mapped.onlyWhitelisted).toBe(false)
    expect(mapped.pageSize).toBe(10_000)
  })

  test("mergeAnkrBalancePages merges two pages into one complete list", () => {
    const page1 = {
      assets: [balanceResult.assets[0]!],
      totalNumberOfAssets: 3,
      nextPageToken: "tok-page-2",
    }
    const weth = {
      blockchain: "eth",
      tokenName: "Wrapped Ether",
      tokenSymbol: "WETH",
      tokenDecimals: 18,
      tokenType: "ERC20",
      contractAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      holderAddress: VITALIK,
      balance: "1",
      balanceRawInteger: "1000000000000000000",
      balanceUsd: "1681.81",
      tokenPrice: "1681.81",
      thumbnail: "",
    }
    const page2 = { assets: [balanceResult.assets[1]!, weth] }
    const merged = mergeAnkrBalancePages([page1, page2])
    expect(merged).toHaveLength(3)
    expect(merged[0]!.tokenSymbol).toBe("ETH")
    expect(merged[1]!.tokenSymbol).toBe("USDT")
    expect(merged[2]!.tokenSymbol).toBe("WETH")
  })

  test("kiseki_getAccountBalance fails hard when Ankr reports a further page", () => {
    // The pool's JSON-RPC path sends one call per item, so a second page
    // cannot be followed from this translation: the item must fail
    // (-32603) instead of answering the first page as complete.
    expect(() =>
      checkTranslation(
        translation("kiseki_getAccountBalance"),
        [{ address: VITALIK }],
        "ethereum",
        { ...balanceResult, nextPageToken: "tok-page-2" },
      ),
    ).toThrow(/further pages/)
  })

  test("kiseki_getAccountBalance fails hard on an asset-count mismatch", () => {
    expect(() =>
      checkTranslation(
        translation("kiseki_getAccountBalance"),
        [{ address: VITALIK }],
        "ethereum",
        { ...balanceResult, totalNumberOfAssets: 3 },
      ),
    ).toThrow(/mismatch/)
  })

  test("kiseki_getNFTsByOwner maps an NFT and keeps its tokenId", () => {
    const result = checkTranslation(
      translation("kiseki_getNFTsByOwner"),
      [{ owner: VITALIK }],
      "ethereum",
      nftsResult,
    ) as { nfts: { tokenId: string; collection?: string }[] }
    expect(result.nfts[0]!.tokenId).toBe(
      "34454361969670104802583458346517400542074712368450903800518897101070583190115",
    )
    expect(result.nfts[0]!.collection).toBe("Wei Name Service")
  })

  test("kiseki_getNFTsByOwner refuses pageSize above Ankr's 50 cap", () => {
    checkTranslationRejects(translation("kiseki_getNFTsByOwner"), [{ owner: VITALIK, pageSize: 51 }], "ethereum")
  })

  test("kiseki_getNFTMetadata drops empty name/image, keeps the collection", () => {
    const result = checkTranslation(
      translation("kiseki_getNFTMetadata"),
      [{ contract: BAYC, tokenId: "1" }],
      "ethereum",
      nftMetadataResult,
    ) as { contract: string; tokenId: string; collection?: string; name?: string }
    // Canonical addresses are lowercase (namespace.ts).
    expect(result.contract).toBe(BAYC.toLowerCase())
    expect(result.tokenId).toBe("1")
    expect(result.collection).toBe("BoredApeYachtClub")
    expect(result.name).toBeUndefined()
  })

  test("kiseki_getTokenPrice carries the sync timestamp as updatedAt", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenPrice"),
      [{ contract: USDT }],
      "ethereum",
      tokenPriceResult,
    ) as { priceUsd: string; updatedAt: string }
    expect(result.priceUsd).toBe("0.998666692814998")
    expect(result.updatedAt).toBe(new Date(1_795_279_019 * 1000).toISOString())
  })

  test("kiseki_getTokenPrice fails price_not_available when Ankr returns no usable price", () => {
    // Same code + data shape as BSCTrace's missing-entry failure: the client
    // sees one error for an unpriceable token, whichever provider answered.
    const noPriceResult = {
      blockchain: "eth",
      contractAddress: USDT,
      syncStatus: { timestamp: 1_795_279_019, blockNumber: 26_464_715, lag: "-9s", status: "synced" },
    }
    let caught: unknown
    try {
      checkTranslation(
        translation("kiseki_getTokenPrice"),
        [{ contract: USDT }],
        "ethereum",
        noPriceResult,
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CanonicalDomainError)
    expect((caught as CanonicalDomainError).error).toEqual({
      code: -32603,
      message: "token price not available",
      data: { reason: "price_not_available", contract: USDT.toLowerCase(), chain: "ethereum" },
    })
  })

  test("kiseki_getTokenPrice with a price but no sync timestamp stays a generic mapping failure", () => {
    // A price without provenance is not a missing price: it keeps the
    // generic "canonical response mapping failed" path.
    const noTimestampResult = {
      usdPrice: "0.998666692814998",
      blockchain: "eth",
      contractAddress: USDT,
    }
    let caught: unknown
    try {
      checkTranslation(
        translation("kiseki_getTokenPrice"),
        [{ contract: USDT }],
        "ethereum",
        noTimestampResult,
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(CanonicalDomainError)
    expect((caught as Error).message).toBe("missing syncStatus.timestamp")
  })

  test("an unknown chain is refused, never guessed", () => {
    checkTranslationRejects(
      translation("kiseki_getTokenTransfers"),
      [{ address: VITALIK }],
      "solana",
    )
  })

  test("ethereum maps to Ankr's eth alias", () => {
    expect(ANKR_CHAIN_ALIASES["ethereum"]).toBe("eth")
    expect(ANKR_TRANSLATIONS).toHaveLength(6)
  })
})

describe("Ankr defaults", () => {
  test("serves six chains, two instances each (Advanced API + Node API)", () => {
    expect(Object.keys(defaults.chains).sort()).toEqual([
      "arbitrum",
      "base",
      "bsc",
      "ethereum",
      "optimism",
      "polygon",
    ])
    for (const chain of ["ethereum", "base", "bsc", "polygon", "arbitrum", "optimism"] as const) {
      const instances = defaults.chains[chain]!
      expect(instances).toHaveLength(2)
      expect(instances[0]!.provider).toBe("ankr-aapi")
      expect(instances[0]!.methods).toEqual(["ankr_*"])
      expect(instances[1]!.provider).toBe("ankr-node")
      expect(instances[1]!.methods).toEqual(["eth_*"])
    }
  })

  test("node archive depths: full for ethereum/base/bsc/polygon, logs to genesis + state 500M for arbitrum, null for optimism (re-measured 2026-12-12)", () => {
    for (const chain of ["ethereum", "base", "bsc", "polygon"] as const) {
      expect(defaults.chains[chain]![1]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![1]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    }
    // Arbitrum: logs measured to genesis (blocks 1-9, 10M, 20M, 30M
    // answered); state about 500M blocks back (blocks 1/10M/20M fail,
    // 30M answers).
    expect(defaults.chains["arbitrum"]![1]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(defaults.chains["arbitrum"]![1]!.stateDepth).toBe(500_000_000)
    // Optimism: unmeasured — null depths, never route history here.
    expect(defaults.chains["optimism"]![1]!.logsDepth).toBeNull()
    expect(defaults.chains["optimism"]![1]!.stateDepth).toBeNull()
  })

  test("node instances exclude the filter lifecycle family, Advanced API instances exclude nothing", () => {
    const filters = [
      "eth_newFilter",
      "eth_newBlockFilter",
      "eth_newPendingTransactionFilter",
      "eth_getFilterChanges",
      "eth_getFilterLogs",
      "eth_uninstallFilter",
    ]
    for (const chain of ["ethereum", "base", "bsc", "polygon", "arbitrum", "optimism"] as const) {
      expect(defaults.chains[chain]![1]!.excludedMethods).toEqual(filters)
      expect(defaults.chains[chain]![0]!.excludedMethods).toBeUndefined()
    }
  })

  test("Advanced API instances declare full depths (indexed history, unmeasured assumption)", () => {
    for (const chain of ["ethereum", "base", "bsc", "polygon", "arbitrum", "optimism"] as const) {
      expect(defaults.chains[chain]![0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
      expect(defaults.chains[chain]![0]!.stateDepth).toBe(Number.POSITIVE_INFINITY)
    }
  })

  test("the eth_getLogs profile follows each instance's own archive depths", () => {
    const full = { logsDepth: Number.POSITIVE_INFINITY, stateDepth: Number.POSITIVE_INFINITY }
    expect(ankrLimits(full)[0]!.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(ankrLimits({ logsDepth: Number.POSITIVE_INFINITY, stateDepth: 500_000_000 })[0]!.stateDepth).toBe(
      500_000_000,
    )
    expect(ankrLimits(full)[0]!.maxResults).toBe(10000)
  })

  test("overshoot errors are not limit errors: -32062, -32602 and Polygon -32000 fail fast instead of splitting", () => {
    const profile = ankrLimits({
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })[0]!
    const error = (code: number, message: string): JsonRpcError => ({ code, message })
    // Large overshoot, small overshoot, and the Polygon variant (exact
    // message only) — none of them may split the chunk.
    expect(limitKindFor(profile, error(-32062, "Block range is too large"))).toBeNull()
    expect(
      limitKindFor(
        profile,
        error(-32602, "block range extends beyond current head block: requested 26611652, head 26609152"),
      ),
    ).toBeNull()
    expect(limitKindFor(profile, error(-32000, "invalid block range params"))).toBeNull()
    // A bare -32000 with any other message is not claimed either.
    expect(limitKindFor(profile, error(-32000, "something else went wrong"))).toBeNull()
    // The result-count limit still splits.
    expect(limitKindFor(profile, error(-32200, "query exceeds max results 10000"))).toBe("result_count")
  })

  test("-32053 key/plan gate is a method capability error, -32603 is not", () => {
    expect(matchAnkrCapability({ code: -32053, message: "API key is not allowed to access method" }, false)).toBe(
      "method",
    )
    expect(matchAnkrCapability({ code: -32075, message: "Method disabled" }, false)).toBe("method")
    expect(matchAnkrCapability({ code: -32603, message: "Internal error" }, false)).toBeNull()
  })
})
