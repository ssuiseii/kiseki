import { describe, expect, test } from "bun:test"
import {
  BucketRegistry,
  RuntimeNotes,
  silentLogger,
  type UpstreamAdapter,
  type UpstreamInstanceConfig,
} from "upstream-core"
import { createAdapter as createAnkrAdapter } from "upstream-ankr"
import { createAdapter as createBlockscoutAdapter } from "upstream-blockscout"
import { parseRequest } from "../src/batch"
import { toView } from "../src/capability"
import { buildTimeoutPolicy } from "../src/classify"
import { handle, type PipelineDeps } from "../src/pipeline"

/**
 * Phase 1 end-to-end: real `kiseki_*` client requests through the REAL pipeline,
 * the REAL Blockscout adapter and the REAL Ankr adapter, with `fetch` replaced
 * by a scripted responder.
 *
 * The Blockscout split is modelled exactly as `kiseki.yaml` declares it:
 *
 *   blockscout-ethereum        → https://api.blockscout.com/1/api/v2        (key)
 *   blockscout-base            → https://api.blockscout.com/8453/api/v2    (key)
 *   blockscout-base-public     → https://base.blockscout.com/api/v2        (no key)
 *   ankr-ethereum-aapi         → https://rpc.ankr.com/multichain/{key}     (fallback)
 */

const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7"

const timeouts = buildTimeoutPolicy({
  default_seconds: 30,
  heavy_seconds: 120,
  heavy_methods: ["trace_*", "debug_*", "replay_*"],
})

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

/** Address body, verbatim from notes/research-notes/blockscout-provider.md (A.2.1). */
const addressBody = {
  block_number_balance_updated_at: 26558054,
  coin_balance: "5806026381237777884",
  hash: VITALIK,
}

/** One ERC-20 transfer item, verbatim fields from the same note (A.2.3). */
const transfersPage = {
  items: [
    {
      block_hash: "0x9ec18d9ab92a566acace8f0aaf59072064bfbdd8d18508a23814677fb5f64469",
      block_number: 26557747,
      from: {
        hash: "0x9be8af686B0Dd562705fCd7D994ce47A3e6B6d17",
        is_contract: false,
        is_verified: false,
      },
      log_index: 1101,
      method: "transfer",
      timestamp: "2026-12-04T15:40:23.000000Z",
      to: { hash: VITALIK, is_contract: true, is_verified: true },
      token: { address_hash: "0xC22f28BEb7baFcB6dB02e3585ce1580ab9DA246b" },
      token_type: "ERC-20",
      total: { decimals: "9", value: "20000000000000000" },
      transaction_hash:
        "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
      type: "transfer",
    },
  ],
  next_page_params: null,
}

/** 402 featured-chain body, verbatim from the same note (B.3). */
const featuredChainError = {
  error: "Featured chain 8453 requires one of the following plans: Builder, Business, Pro",
  source: "internal",
}

const ankrTransfersResult = {
  transfers: [
    {
      fromAddress: VITALIK,
      toAddress: "0xF51BC4633F5924465c8c6317169Faf3E4312E82F",
      contractAddress: USDT,
      valueRawInteger: "340000000000000000000",
      tokenDecimals: 18,
      transactionHash: "0x932cdcd0c76e08cf8730af625a5bb5932b8412b09f9806285271fd9ff2ce28f7",
      blockHeight: 21_000_000,
      logIndex: 3,
      timestamp: 1_700_000_000,
    },
  ],
}

const blockscoutUniversal = (chainId: number, name: string): UpstreamInstanceConfig => ({
  name,
  provider: "blockscout",
  package: "blockscout",
  url_template: `https://api.blockscout.com/${chainId}/api/v2`,
  apikeys: [
    { token: "key-bs", label: "main", buckets: [{ capacity: 100_000, refill_per_second: 100 }] },
  ],
  methods: ["blockscout_*"],
  archive: false,
})

const blockscoutPublic: UpstreamInstanceConfig = {
  name: "blockscout-base-public",
  provider: "blockscout",
  package: "blockscout",
  url_template: "https://base.blockscout.com/api/v2",
  apikeys: [
    { token: "public", label: "public", buckets: [{ capacity: 180, refill_per_second: 3 }] },
  ],
  methods: ["blockscout_*"],
  archive: false,
  costs: { "blockscout_*": 0 },
}

const ankrAapi: UpstreamInstanceConfig = {
  name: "ankr-ethereum-aapi",
  provider: "ankr-aapi",
  package: "ankr",
  url_template: "https://rpc.ankr.com/multichain/{apikey}",
  apikeys: [
    { token: "key-a", label: "a", buckets: [{ capacity: 100_000, refill_per_second: 1 }] },
  ],
  methods: ["ankr_*"],
  archive: false,
}

type StackOptions = {
  chain: string
  configs: UpstreamInstanceConfig[]
  responder: (url: string, init?: RequestInit) => Response
}

const stack = (options: StackOptions) => {
  const urls: string[] = []
  const headers: (Record<string, string> | undefined)[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    headers.push(init?.headers as Record<string, string> | undefined)
    return options.responder(url, init)
  }) as unknown as typeof fetch

  const bucketRegistry = new BucketRegistry(() => 0)
  const deps = { bucketRegistry, logger: silentLogger, now: () => 0, fetchImpl }
  const notes = new RuntimeNotes()

  const adapters = options.configs.map((config) => {
    const adapter: UpstreamAdapter =
      config.package === "blockscout"
        ? createBlockscoutAdapter(config, deps)
        : createAnkrAdapter(config, deps)
    return { config, adapter }
  })

  const pipeline: PipelineDeps = {
    chain: options.chain,
    upstreams: adapters.map((entry) => toView(entry)),
    notes,
    logger: silentLogger,
    now: () => 0,
    timeouts,
    blockedMethods: ["eth_sendTransaction"],
    maxTotalAttempts: 0,
    random: () => 0,
  }

  return { pipeline, urls, headers, bucketRegistry, notes }
}

/** Answer every JSON-RPC request in the body with the same result. */
const answerAll = (init: RequestInit | undefined, result: unknown): Response => {
  const body: unknown = JSON.parse(String(init?.body ?? "null"))
  if (Array.isArray(body)) {
    return json(body.map((request: { id: unknown }) => ({ jsonrpc: "2.0", id: request.id, result })))
  }
  return json({ jsonrpc: "2.0", id: (body as { id: unknown }).id, result })
}

describe("Phase 1: kiseki_* end-to-end through the Blockscout adapter", () => {
  test("kiseki_getNativeBalance on ethereum is served by the universal instance", async () => {
    const { pipeline, urls, bucketRegistry } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) => json(addressBody),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getNativeBalance",
        params: [{ address: VITALIK }],
      }),
    )

    expect(urls).toEqual([`https://api.blockscout.com/1/api/v2/addresses/${VITALIK}`])
    expect((result.body as { result: unknown }).result).toEqual({
      chain: "ethereum",
      address: VITALIK,
      balance: { value: "5.806026381237777884", valueRaw: "0x5093263b6a3975dc" },
    })
    // 20 credits, not Ankr's 700; the Ankr bucket exists but was not charged.
    expect(bucketRegistry.peek("blockscout", "key-bs")!.credits(0)).toEqual([100_000 - 20])
    expect(bucketRegistry.peek("ankr-aapi", "key-a")!.credits(0)).toEqual([100_000])
  })

  test("a 402 on base regroups to the public instance in the same request", async () => {
    const { pipeline, urls, headers, notes } = stack({
      chain: "base",
      configs: [
        blockscoutUniversal(8453, "blockscout-base"),
        blockscoutPublic,
      ],
      responder: (url) =>
        url.startsWith("https://api.blockscout.com/8453/")
          ? json(featuredChainError, 402)
          : json(addressBody),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getNativeBalance",
        params: [{ address: VITALIK }],
      }),
    )

    // Universal first (402), then the public instance — one client answer.
    expect(urls).toEqual([
      `https://api.blockscout.com/8453/api/v2/addresses/${VITALIK}`,
      `https://base.blockscout.com/api/v2/addresses/${VITALIK}`,
    ])
    expect((result.body as { result: unknown }).result).toEqual({
      chain: "base",
      address: VITALIK,
      balance: { value: "5.806026381237777884", valueRaw: "0x5093263b6a3975dc" },
    })
    // The public call carries the browser header set, not a Bearer token.
    expect(headers[1]?.["authorization"]).toBeUndefined()
    expect(headers[1]?.["user-agent"]).toContain("Chrome/158.0.0.0")
    // The 402 IS a real method mismatch for this per-chain instance: the next
    // request skips the universal instance for this method on base.
    expect(notes.hasMethodNote("blockscout-base", "kiseki_getNativeBalance")).toBe(true)
    expect(notes.hasMethodNote("blockscout-base-public", "kiseki_getNativeBalance")).toBe(false)
  })

  test("a filtered request regroups to Ankr and records no runtime note", async () => {
    const { pipeline, urls, notes } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url, init) => {
        if (url.includes("blockscout")) return json(transfersPage)
        return answerAll(init, ankrTransfersResult)
      },
    })

    // Filtered: Blockscout cannot represent fromBlock, so no Blockscout fetch
    // happens at all — Ankr answers in the same request.
    const filtered = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getTokenTransfers",
        params: [{ address: VITALIK, fromBlock: "0x100" }],
      }),
    )
    expect(urls).toEqual(["https://rpc.ankr.com/multichain/key-a"])
    expect((filtered.body as { result: { transfers: unknown[] } }).result.transfers).toHaveLength(1)

    // No note: the filtered request must not take the method away from Blockscout.
    expect(notes.hasMethodNote("blockscout-ethereum", "kiseki_getTokenTransfers")).toBe(false)

    // Unfiltered, same method, same pipeline: Blockscout is picked first again.
    urls.length = 0
    const unfiltered = await handle(
      pipeline,
      parseRequest({
        id: 2,
        method: "kiseki_getTokenTransfers",
        params: [{ address: VITALIK }],
      }),
    )
    expect(urls).toEqual([
      `https://api.blockscout.com/1/api/v2/addresses/${VITALIK}/token-transfers?type=ERC-20`,
    ])
    expect(
      (unfiltered.body as { result: { transfers: { value: unknown }[] } }).result.transfers[0]
        ?.value,
    ).toEqual({ value: "20000000", valueRaw: "0x470de4df820000" })
  })

  test("pageSize above 50 is rejected before any fetch", async () => {
    const { pipeline, urls } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) => json(transfersPage),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getTokenTransfers",
        params: [{ address: VITALIK, pageSize: 51 }],
      }),
    )

    // Blockscout rejects it without a fetch; Ankr is never tried for it either:
    // the item is pre-answered as invalid params by the pool, not regrouped.
    expect(urls).toEqual([])
    expect((result.body as { error: { code: number } }).error.code).toBe(-32602)
  })
})

/* -------------------------------------------------------------------------- */
/* Phase 2 fixtures (universal host, 2026-12-05 — see                            */
/* packages/upstream-blockscout/test/blockscout.test.ts for the full bodies)    */
/* -------------------------------------------------------------------------- */

const COW_TX = "0xbc140f3c34bd4116c2d1de88e5e1dc10c84a773db6df449e5d1d512088d45371"
const COW_SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41"
const FIAT_TOKEN_V2_2 = "0x43506849D7C04F9138D1A2050bbF3A0c054402dd"
const HEX_TOKEN = "0x2b591e99afE9f32eAA6214f7B7629768c40Eeb39"
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"

/** Counters, verbatim (universal host for Ethereum, public host for Base). */
const countersEth = {
  transactions_count: "78449",
  token_transfers_count: "404320",
  gas_usage_count: "1211194177",
  validations_count: "0",
}
const countersBase = {
  transactions_count: "195",
  token_transfers_count: "52697",
  gas_usage_count: "2335141",
  validations_count: "0",
}

/** One internal-transaction item, mapped fields verbatim (USDC contract list). */
const internalItem = {
  block_number: 26559024,
  created_contract: null,
  error: null,
  from: { hash: USDC, is_contract: true, is_verified: true },
  gas_limit: "976893",
  index: 103,
  success: true,
  timestamp: "2026-12-04T19:56:35.000000Z",
  to: { hash: FIAT_TOKEN_V2_2, is_contract: true, is_verified: true },
  transaction_hash: COW_TX,
  transaction_index: 181,
  type: "delegatecall",
  value: "0",
}
const internalAddressPage = {
  items: [internalItem],
  meta: { message: null, status: 1 },
  next_page_params: {
    index: 10,
    block_number: 26559024,
    transaction_index: 178,
    include_zero_value: true,
  },
}
const internalAddressPage2 = {
  items: [],
  meta: { message: null, status: 1 },
  next_page_params: null,
}

/** The CoW `settle` transaction detail, mapped fields verbatim. */
const txDetailBody = {
  hash: COW_TX,
  block_number: 26559024,
  from: {
    hash: "0x1b2E668Df159c7E06fEc46bfc5949D0F7029ec04",
    is_contract: false,
    is_verified: false,
  },
  to: { hash: COW_SETTLEMENT, is_contract: true, is_verified: true },
  value: "0",
  nonce: 15069,
  timestamp: "2026-12-04T19:56:35.000000Z",
  status: "ok",
  result: "success",
  revert_reason: null,
  gas_price: "1903954827",
  gas_used: "971312",
  gas_limit: "2154464",
  fee: { type: "actual", value: "1849334170923024" },
  confirmations: 29,
  method: "settle",
  decoded_input: {
    method_call:
      "settle(address[] tokens, uint256[] clearingPrices, (uint256,uint256,address,uint256,uint256,uint32,bytes32,uint256,uint256,uint256,bytes)[] trades, (address,uint256,bytes)[][3] interactions)",
    method_id: "13d79a0b",
    parameters: [
      {
        name: "tokens",
        type: "address[]",
        value: [
          HEX_TOKEN,
          "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
          HEX_TOKEN,
          "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
        ],
      },
      {
        name: "clearingPrices",
        type: "uint256[]",
        value: [
          "2982655084918220818",
          "1195631378311444",
          "2982058553901237174",
          "1195631378311444",
        ],
      },
    ],
  },
  token_transfers: [
    {
      block_hash: "0xeca6c6f950fdf67932e9acdaa5aba58af9be75d8a634496960414aee476d2729",
      block_number: 26559024,
      from: {
        hash: "0x3fb4D58A04AcEC7c4a5A0c57E43A54504E4F2e4B",
        is_contract: false,
        is_verified: false,
      },
      log_index: 387,
      method: null,
      timestamp: null,
      to: { hash: COW_SETTLEMENT, is_contract: true, is_verified: true },
      token: { address_hash: HEX_TOKEN, decimals: "8", symbol: "HEX", type: "ERC-20" },
      token_type: "ERC-20",
      total: { decimals: "8", value: "1195631378311444" },
      transaction_hash: COW_TX,
      type: "token_transfer",
    },
  ],
  token_transfers_overflow: true,
}

/** Block 26557417, verbatim in full (1,298 byte). */
const blockBody = {
  base_fee_per_gas: "571806716",
  beacon_deposits_count: 1,
  blob_gas_price: "49110509",
  blob_gas_used: "2490368",
  blob_transactions_count: 6,
  burnt_blob_fees: "122303240077312",
  burnt_fees: "14855994211632652",
  burnt_fees_percentage: 42.84381459247787,
  difficulty: "0",
  excess_blob_gas: "206930658",
  gas_limit: "59941351",
  gas_target_percentage: -13.312607852298825,
  gas_used: "25980797",
  gas_used_percentage: 43.34369607385059,
  hash: "0xdb5263f9c96cad4eddb227f429082fcf138c90a760dab1c7399a262f130ee8a6",
  height: 26557417,
  internal_transactions_count: 2009,
  is_pending_update: false,
  miner: {
    ens_domain_name: null,
    hash: "0xFB74767C1ce1aadA0a0E114441173b57f8C1571b",
    implementations: [],
    is_contract: false,
    is_scam: false,
    is_verified: false,
    metadata: null,
    name: null,
    private_tags: [],
    proxy_type: null,
    public_tags: [],
    reputation: "ok",
    watchlist_names: [],
  },
  nonce: "0x0000000000000000",
  parent_hash: "0x221cc67a1ba6a72098836aa7fcb6e370cb5713a5debe0363bde9ba9399e1c0cf",
  priority_fee: "19818775887482034",
  rewards: [{ reward: "19818775887482034", type: "Miner Reward" }],
  size: 174959,
  timestamp: "2026-12-04T14:34:23.000000Z",
  total_difficulty: "58750003716598352816469",
  transaction_fees: "34674770099114686",
  transactions_count: 287,
  type: "block",
  uncles_hashes: [],
  withdrawals_count: 16,
}

describe("Phase 2: kiseki_* end-to-end through the Blockscout adapter", () => {
  test("kiseki_getAddressCounters on ethereum is served by the universal instance", async () => {
    const { pipeline, urls, bucketRegistry } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) => json(countersEth),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getAddressCounters",
        params: [{ address: VITALIK }],
      }),
    )

    expect(urls).toEqual([`https://api.blockscout.com/1/api/v2/addresses/${VITALIK}/counters`])
    expect((result.body as { result: unknown }).result).toEqual({
      chain: "ethereum",
      address: VITALIK,
      transactionsCount: "78449",
      tokenTransfersCount: "404320",
      gasUsageCount: "1211194177",
      validationsCount: "0",
    })
    // 20 credits; the Ankr bucket exists but was not charged — and Ankr has
    // no canonical equivalent, so it could not have answered anyway.
    expect(bucketRegistry.peek("blockscout", "key-bs")!.credits(0)).toEqual([100_000 - 20])
    expect(bucketRegistry.peek("ankr-aapi", "key-a")!.credits(0)).toEqual([100_000])
  })

  test("a 402 on base regroups kiseki_getAddressCounters to the public instance", async () => {
    const { pipeline, urls } = stack({
      chain: "base",
      configs: [blockscoutUniversal(8453, "blockscout-base"), blockscoutPublic],
      responder: (url) =>
        url.startsWith("https://api.blockscout.com/8453/")
          ? json(featuredChainError, 402)
          : json(countersBase),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getAddressCounters",
        params: [{ address: VITALIK }],
      }),
    )

    expect(urls).toEqual([
      `https://api.blockscout.com/8453/api/v2/addresses/${VITALIK}/counters`,
      `https://base.blockscout.com/api/v2/addresses/${VITALIK}/counters`,
    ])
    expect((result.body as { result: unknown }).result).toEqual({
      chain: "base",
      address: VITALIK,
      transactionsCount: "195",
      tokenTransfersCount: "52697",
      gasUsageCount: "2335141",
      validationsCount: "0",
    })
  })

  test("kiseki_getInternalTransactionsByAddress pages through the pipeline with a cursor", async () => {
    const { pipeline, urls } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) =>
        url.includes("include_zero_value=true") ? json(internalAddressPage2) : json(internalAddressPage),
    })

    const first = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getInternalTransactionsByAddress",
        params: [{ address: USDC }],
      }),
    )
    const firstResult = (first.body as { result: { nextPage: string } }).result
    expect(typeof firstResult.nextPage).toBe("string")
    expect(urls).toEqual([
      `https://api.blockscout.com/1/api/v2/addresses/${USDC}/internal-transactions`,
    ])

    const second = await handle(
      pipeline,
      parseRequest({
        id: 2,
        method: "kiseki_getInternalTransactionsByAddress",
        params: [{ address: USDC, nextPage: firstResult.nextPage }],
      }),
    )
    // The cursor rides as query parameters, including the boolean flag.
    expect(urls[1]).toContain("index=10")
    expect(urls[1]).toContain("block_number=26559024")
    expect(urls[1]).toContain("transaction_index=178")
    expect(urls[1]).toContain("include_zero_value=true")
    expect((second.body as { result: unknown }).result).toEqual({
      chain: "ethereum",
      internalTransactions: [],
      nextPage: null,
    })
  })

  test("kiseki_getTransactionByHash returns the decoded call and its fee", async () => {
    const { pipeline, urls } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) => json(txDetailBody),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getTransactionByHash",
        params: [{ transactionHash: COW_TX }],
      }),
    )

    expect(urls).toEqual([`https://api.blockscout.com/1/api/v2/transactions/${COW_TX}`])
    const transaction = (
      result.body as { result: { transaction: Record<string, unknown> } }
    ).result.transaction
    expect(transaction["hash"]).toBe(COW_TX)
    expect(transaction["status"]).toBe("ok")
    expect(transaction["result"]).toBe("success")
    expect(transaction["revertReason"]).toBeNull()
    expect(transaction["method"]).toBe("settle")
    expect(transaction["fee"]).toEqual({
      value: "1849334170923024",
      valueRaw: "0x691f5aa543010",
    })
    expect(
      (transaction["decodedInput"] as { methodId: string }).methodId,
    ).toBe("13d79a0b")
    expect(transaction["tokenTransfersOverflow"]).toBe(true)
  })

  test("kiseki_getBlockByNumber sends the hex height as a decimal path", async () => {
    const { pipeline, urls } = stack({
      chain: "ethereum",
      configs: [blockscoutUniversal(1, "blockscout-ethereum"), ankrAapi],
      responder: (url) => json(blockBody),
    })

    const result = await handle(
      pipeline,
      parseRequest({
        id: 1,
        method: "kiseki_getBlockByNumber",
        params: [{ blockNumber: "0x1953be9" }],
      }),
    )

    expect(urls).toEqual(["https://api.blockscout.com/1/api/v2/blocks/26557417"])
    expect((result.body as { result: unknown }).result).toEqual({
      chain: "ethereum",
      block: {
        height: "0x1953be9",
        hash: "0xdb5263f9c96cad4eddb227f429082fcf138c90a760dab1c7399a262f130ee8a6",
        parentHash: "0x221cc67a1ba6a72098836aa7fcb6e370cb5713a5debe0363bde9ba9399e1c0cf",
        timestamp: "2026-12-04T14:34:23.000000Z",
        miner: "0xFB74767C1ce1aadA0a0E114441173b57f8C1571b",
        gasUsed: "0x18c6f7d",
        gasLimit: "0x392a1e7",
        transactionsCount: 287,
        internalTransactionsCount: 2009,
        withdrawalsCount: 16,
        size: 174959,
        baseFeePerGas: "0x221513fc",
      },
    })
  })
})

