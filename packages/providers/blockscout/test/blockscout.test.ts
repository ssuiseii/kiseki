/**
 * Blockscout conformance: every translation in `BLOCKSCOUT_TRANSLATIONS` is
 * run through the testkit's `checkTranslation` — `buildHttpRequest` must
 * build the right REST path and `mapResponse` must produce a result that
 * validates against the canonical schema. Fixtures are copied verbatim from
 * the old repo's `packages/upstream-blockscout/test/blockscout.test.ts`
 * (live responses, 2026-12-04/05; mapped fields only, per that file's
 * header comment).
 */

import { describe, expect, test } from "vitest"
import { checkTranslation, checkTranslationRejects } from "@kiseki/testkit"
import { BLOCKSCOUT_TRANSLATIONS } from "../src/translate.js"

const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
const SUZY = "0xC22f28BEb7baFcB6dB02e3585ce1580ab9DA246b"
const COW_TX = "0xbc140f3c34bd4116c2d1de88e5e1dc10c84a773db6df449e5d1d512088d45371"
const COW_SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41"
const FIAT_TOKEN_V2_2 = "0x43506849D7C04F9138D1A2050bbF3A0c054402dd"
const HEX_TOKEN = "0x2b591e99afE9f32eAA6214f7B7629768c40Eeb39"

const translation = (canonical: string) => {
  const found = BLOCKSCOUT_TRANSLATIONS.find((t) => t.canonical === canonical)
  if (found === undefined) throw new Error(`missing translation ${canonical}`)
  return found
}

// A.2.1 — address body, verbatim (HTTP 200).
const addressBody = {
  block_number_balance_updated_at: 26558054,
  coin_balance: "5806026381237777884",
  creation_status: "success",
  creation_transaction_hash: null,
  creator_address_hash: null,
  ens_domain_name: "vitalik.eth",
  exchange_rate: "1554.66",
  has_beacon_chain_withdrawals: false,
  has_logs: false,
  has_token_transfers: true,
  has_tokens: true,
  has_validated_blocks: false,
  hash: VITALIK,
  implementations: [
    { address_hash: "0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d", name: "AmbireAccount7702" },
  ],
  is_contract: true,
  is_scam: false,
  is_verified: true,
  metadata: null,
  name: null,
  private_tags: [],
  proxy_type: "eip7702",
  public_tags: [],
  reputation: "ok",
  watchlist_address_id: null,
  watchlist_names: [],
}

// A.2.2 — one transaction item, verbatim.
const transactionItem = {
  hash: "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
  method: null,
  value: "75600000000000",
  max_fee_per_gas: null,
  historic_exchange_rate: null,
  created_contract: null,
  decoded_input: null,
  gas_price: "905054137",
  gas_used: "21062",
  position: 98,
  transaction_types: ["coin_transfer", "contract_call"],
  status: "ok",
  raw_input: "0x",
  block_number: 26557417,
  has_error_in_internal_transactions: false,
  exchange_rate: "1554.66",
  result: "success",
  type: 0,
  confirmations: 669,
  nonce: 173,
  timestamp: "2026-12-04T14:34:23.000000Z",
  revert_reason: null,
  base_fee_per_gas: "571806716",
  fee: { type: "actual", value: "19062250233494" },
  gas_limit: "31840",
  from: {
    ens_domain_name: null,
    hash: "0x8fb89A83603720F6d28F231AaE97F22849c76C10",
    is_contract: false,
    is_scam: false,
    is_verified: false,
    metadata: null,
    name: null,
    reputation: "ok",
  },
  to: { hash: VITALIK, is_contract: true, is_verified: true },
}

// A.3 — transactions cursor, verbatim.
const transactionsCursor = {
  index: 106,
  value: "43200000000000",
  hash: "0xf8a83ce5a07d8f23b9cb26165435f8f58752399f4bb7f49d61ddfce9fd5ee5a2",
  inserted_at: "2026-12-04T09:35:46.654475Z",
  block_number: 26555928,
  fee: "10839564723910",
}

// A.2.3 — one ERC-20 transfer item, verbatim except the two elided values
// (see the old test file's header comment).
const transferItem = {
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
  token: {
    address_hash: SUZY,
    circulating_market_cap: null,
    circulating_supply: null,
    decimals: "9",
    exchange_rate: null,
    holders_count: "29",
    icon_url: null,
    reputation: "ok",
    symbol: "SUZY",
    total_supply: "1000000000000000000",
    type: "ERC-20",
    volume_24h: null,
  },
  token_type: "ERC-20",
  total: { decimals: "9", ui_multiplier: null, value: "20000000000000000" },
  transaction_hash: "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
  type: "transfer",
}

const transfersCursor = { index: 303, block_number: 26481093 }

// One internal-transaction item, mapped fields verbatim.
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

const internalAddressCursor = {
  index: 10,
  block_number: 26559024,
  transaction_index: 178,
  include_zero_value: true,
}
const internalTxCursor = {
  index: 50,
  block_number: 26559024,
  transaction_index: 181,
  include_zero_value: true,
}

// One token transfer as it appears inside a transaction detail.
const detailTransferItem = {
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
}

// The CoW `settle` transaction detail, mapped fields verbatim.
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
  token_transfers: [detailTransferItem],
  token_transfers_overflow: true,
}

// Block 26557417, verbatim in full.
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

// Contract creation, mapped fields verbatim (live 2026-12-12): the
// Uniswap V2 factory address body and its creation transaction detail.
const UNISWAP_FACTORY = "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f"
const factoryAddressBody = {
  coin_balance: "0",
  creation_status: "success",
  creation_transaction_hash:
    "0xc31d7e7e85cab1d38ce1b8ac17e821ccd47dbde00f9d57f2bd8613bff9428396",
  creator_address_hash: "0x9C33eaCc2F50E39940D3AfaF2c7B8246B681A374",
  hash: UNISWAP_FACTORY,
  implementations: [],
  is_contract: true,
  proxy_type: null,
}
const factoryCreationTxBody = {
  hash: "0xc31d7e7e85cab1d38ce1b8ac17e821ccd47dbde00f9d57f2bd8613bff9428396",
  block_number: 10000835,
  timestamp: "2020-05-04T16:34:02.000000Z",
  status: "ok",
}

// Counters, verbatim (universal host for Ethereum).
const countersEth = {
  transactions_count: "78449",
  token_transfers_count: "404320",
  gas_usage_count: "1211194177",
  validations_count: "0",
}

describe("Blockscout translations", () => {
  test("kiseki_getNativeBalance reads the coin balance", () => {
    const result = checkTranslation(
      translation("kiseki_getNativeBalance"),
      [{ address: VITALIK }],
      "ethereum",
      addressBody,
    ) as { balance: { value: string; valueRaw: string } }
    expect(result.balance.value).toBe("5.806026381237777884")
    expect(result.balance.valueRaw).toBe(`0x${BigInt("5806026381237777884").toString(16)}`)
  })

  test("kiseki_getTransactionsByAddress maps a verbatim item and encodes the cursor", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VITALIK }],
      "ethereum",
      { items: [transactionItem], next_page_params: transactionsCursor },
    ) as { transactions: { hash: string; blockNumber: string }[]; nextPage: string | null }
    expect(result.transactions[0]!.hash).toBe(transactionItem.hash)
    expect(result.transactions[0]!.blockNumber).toBe(`0x${(26557417).toString(16)}`)
    expect(typeof result.nextPage).toBe("string")
  })

  test("a foreign cursor regroups, an own cursor round-trips", () => {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
    const tx = translation("kiseki_getTransactionsByAddress")
    // Another provider's cursor is valid params this upstream cannot
    // continue: regroup to the issuer instead of a final error.
    expect(
      tx.buildHttpRequest?.(
        [
          {
            address: VITALIK,
            nextPage: encode({ ns: "bsctrace", endpoint: "transactions", page: 2 }),
          },
        ],
        "ethereum",
      ),
    ).toEqual({ unservable: "nextPage" })
    expect(
      tx.buildHttpRequest?.(
        [{ address: VITALIK, nextPage: encode({ endpoint: "transactions", page: 2 }) }],
        "ethereum",
      ),
    ).toEqual({ unservable: "nextPage" })
    // Own namespaced and legacy keyset cursors both serve as query params.
    const own = tx.buildHttpRequest?.(
      [
        {
          address: VITALIK,
          nextPage: encode({
            ns: "blockscout",
            endpoint: "transactions",
            cursor: transactionsCursor,
          }),
        },
      ],
      "ethereum",
    )
    expect(own).toMatchObject({ query: { block_number: String(transactionsCursor.block_number) } })
    const legacy = tx.buildHttpRequest?.(
      [
        {
          address: VITALIK,
          nextPage: encode({ endpoint: "transactions", cursor: transactionsCursor }),
        },
      ],
      "ethereum",
    )
    expect(legacy).toMatchObject({
      query: { block_number: String(transactionsCursor.block_number) },
    })
    // Garbage stays invalid params.
    expect(
      tx.buildHttpRequest?.([{ address: VITALIK, nextPage: "not-a-cursor" }], "ethereum"),
    ).toBeUndefined()
  })

  test("kiseki_getTransactionsByAddress returns newest-first, addresses lowercase", () => {
    // Upstream order is ascending (oldest first); the canonical answer must
    // be newest-first even though Blockscout natively answers newest-first.
    const older = { ...transactionItem, block_number: 26557417 }
    const newer = {
      ...transactionItem,
      hash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      block_number: 26557418,
    }
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VITALIK }],
      "ethereum",
      { items: [older, newer], next_page_params: null },
    ) as { transactions: { hash: string; blockNumber: string; from: string }[] }
    expect(result.transactions.map((t) => t.hash)).toEqual([
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      transactionItem.hash,
    ])
    expect(result.transactions.map((t) => t.blockNumber)).toEqual(["0x1953bea", "0x1953be9"])
    expect(result.transactions[0]!.from).toBe("0x8fb89a83603720f6d28f231aae97f22849c76c10")
  })

  test("kiseki_getTokenTransfers returns newest-first", () => {
    const older = { ...transferItem, block_number: 26557747, log_index: 1101 }
    const newer = {
      ...transferItem,
      block_number: 26557748,
      log_index: 3,
      transaction_hash:
        "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VITALIK }],
      "ethereum",
      { items: [older, newer], next_page_params: null },
    ) as { transfers: { transactionHash: string; blockNumber: string; logIndex?: number }[] }
    expect(result.transfers.map((t) => t.transactionHash)).toEqual([
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      transferItem.transaction_hash,
    ])
    expect(result.transfers.map((t) => t.logIndex)).toEqual([3, 1101])
  })

  test("kiseki_getInternalTransactionsByAddress sorts by block, tx index, index", () => {
    const items = [
      { ...internalItem, block_number: 26559024, transaction_index: 181, index: 103 },
      { ...internalItem, block_number: 26559024, transaction_index: 181, index: 104 },
      { ...internalItem, block_number: 26559024, transaction_index: 180, index: 200 },
      { ...internalItem, block_number: 26559025, transaction_index: 0, index: 0 },
    ]
    const result = checkTranslation(
      translation("kiseki_getInternalTransactionsByAddress"),
      [{ address: USDC }],
      "ethereum",
      { items, next_page_params: null },
    ) as {
      internalTransactions: { blockNumber: string; transactionIndex: number; index: number }[]
    }
    expect(
      result.internalTransactions.map(
        (t) => `${t.blockNumber}/${t.transactionIndex}/${t.index}`,
      ),
    ).toEqual(["0x1954231/0/0", "0x1954230/181/104", "0x1954230/181/103", "0x1954230/180/200"])
  })

  test("kiseki_getTokenTransfers maps a 9-decimal transfer", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VITALIK }],
      "ethereum",
      { items: [transferItem], next_page_params: transfersCursor },
    ) as { transfers: { value: { value: string }; contract?: string }[] }
    expect(result.transfers[0]!.value.value).toBe("20000000")
    // Canonical addresses are lowercase (namespace.ts).
    expect(result.transfers[0]!.contract).toBe(SUZY.toLowerCase())
  })

  test("kiseki_getInternalTransactionsByAddress maps a delegatecall", () => {
    const result = checkTranslation(
      translation("kiseki_getInternalTransactionsByAddress"),
      [{ address: USDC }],
      "ethereum",
      {
        items: [internalItem],
        meta: { message: null, status: 1 },
        next_page_params: internalAddressCursor,
      },
    ) as { internalTransactions: { transactionHash: string; type: string }[] }
    expect(result.internalTransactions[0]!.transactionHash).toBe(COW_TX)
    expect(result.internalTransactions[0]!.type).toBe("delegatecall")
  })

  test("kiseki_getInternalTransactionsByTransaction echoes the hash back", () => {
    const result = checkTranslation(
      translation("kiseki_getInternalTransactionsByTransaction"),
      [{ transactionHash: COW_TX }],
      "ethereum",
      {
        items: [internalItem],
        meta: { message: null, status: 1 },
        next_page_params: internalTxCursor,
      },
    ) as { transactionHash: string; internalTransactions: unknown[] }
    expect(result.transactionHash).toBe(COW_TX)
    expect(result.internalTransactions).toHaveLength(1)
  })

  test("kiseki_getTransactionByHash maps the CoW settle detail", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionByHash"),
      [{ transactionHash: COW_TX }],
      "ethereum",
      txDetailBody,
    ) as { transaction: { hash: string; blockNumber: string; method?: string } }
    expect(result.transaction.hash).toBe(COW_TX)
    expect(result.transaction.blockNumber).toBe(`0x${(26559024).toString(16)}`)
    expect(result.transaction.method).toBe("settle")
  })

  test("kiseki_getBlockByNumber maps a verbatim block", () => {
    const result = checkTranslation(
      translation("kiseki_getBlockByNumber"),
      [{ blockNumber: `0x${(26557417).toString(16)}` }],
      "ethereum",
      blockBody,
    ) as { block: { height: string; hash: string } }
    expect(result.block.height).toBe("0x1953be9")
    expect(result.block.hash).toBe(blockBody.hash)
  })

  test("kiseki_getAddressCounters passes counts through as decimal strings", () => {
    const result = checkTranslation(
      translation("kiseki_getAddressCounters"),
      [{ address: VITALIK }],
      "ethereum",
      countersEth,
    ) as { transactionsCount: string; tokenTransfersCount: string }
    expect(result.transactionsCount).toBe("78449")
    expect(result.tokenTransfersCount).toBe("404320")
  })

  test("kiseki_getContractCreation joins the address body and the creation transaction", () => {
    const result = checkTranslation(
      translation("kiseki_getContractCreation"),
      [{ address: UNISWAP_FACTORY }],
      "ethereum",
      [factoryAddressBody, factoryCreationTxBody],
    ) as {
      address: string
      creator: string
      creationTransactionHash: string
      blockNumber: string
      timestamp: string
    }
    expect(result.address).toBe(UNISWAP_FACTORY.toLowerCase())
    // Canonical addresses are lowercase even though the upstream checksums them.
    expect(result.creator).toBe("0x9c33eacc2f50e39940d3afaf2c7b8246b681a374")
    expect(result.creationTransactionHash).toBe(factoryCreationTxBody.hash)
    expect(result.blockNumber).toBe(`0x${(10000835).toString(16)}`)
    expect(result.timestamp).toBe("2020-05-04T16:34:02.000000Z")
  })

  test("kiseki_getContractCreation answers all null with no creation record", () => {
    // The vitalik address body carries null creator and creation hash.
    const result = checkTranslation(
      translation("kiseki_getContractCreation"),
      [{ address: VITALIK }],
      "ethereum",
      [addressBody],
    ) as Record<string, unknown>
    expect(result).toEqual({
      chain: "ethereum",
      address: VITALIK.toLowerCase(),
      creator: null,
      creationTransactionHash: null,
      blockNumber: null,
      timestamp: null,
    })
  })

  test("kiseki_getContractCreation fails hard on a partial record", () => {
    const partial = { ...factoryAddressBody, creation_transaction_hash: null }
    expect(() =>
      checkTranslation(
        translation("kiseki_getContractCreation"),
        [{ address: UNISWAP_FACTORY }],
        "ethereum",
        [partial],
      ),
    ).toThrow(/partial/)
    // A creation record whose transaction detail never arrived is partial too.
    expect(() =>
      checkTranslation(
        translation("kiseki_getContractCreation"),
        [{ address: UNISWAP_FACTORY }],
        "ethereum",
        [factoryAddressBody],
      ),
    ).toThrow(/partial/)
  })

  test("kiseki_getContractCreation fetches the creation transaction only when one exists", () => {
    const built = translation("kiseki_getContractCreation").buildHttpRequest!(
      [{ address: UNISWAP_FACTORY }],
      "ethereum",
    )
    expect(Array.isArray(built)).toBe(true)
    const steps = built as unknown[]
    expect(steps).toHaveLength(2)
    expect((steps[0] as { path: string }).path).toBe(`/addresses/${UNISWAP_FACTORY}`)
    const nextStep = steps[1] as (bodies: unknown[]) => unknown
    expect(nextStep([factoryAddressBody])).toEqual({
      path: `/transactions/${factoryCreationTxBody.hash}`,
      refererPath: `/tx/${factoryCreationTxBody.hash}`,
    })
    // No creation record: end the plan, no second fetch.
    expect(nextStep([addressBody])).toEqual({ done: true })
  })

  test("a block-range filter is unservable here, never silently widened", () => {
    checkTranslationRejects(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VITALIK, fromBlock: "0x1" }],
      "ethereum",
    )
  })

  test("the table serves exactly the 9 expected methods", () => {
    expect(BLOCKSCOUT_TRANSLATIONS).toHaveLength(9)
  })
})
