import { describe, expect, test } from "bun:test"
import {
  BucketRegistry,
  composeMatchers,
  silentLogger,
  type Group,
  type UpstreamInstanceConfig,
} from "upstream-core"
import {
  BLOCKSCOUT_CHAIN_IDS,
  BLOCKSCOUT_COSTS,
  createAdapter,
  defaults,
  matchBlockscoutCapability,
} from "../src/index"

/**
 * Fixtures are copied verbatim from notes/research-notes/blockscout-provider.md
 * (measurements 2026-12-04/05) and from live universal-host responses measured
 * 2026-12-05 for Phase 2 (universal host, key from `.env`, never printed;
 * saved under /tmp/phase2-fixtures/ during the session). Two values in the
 * note are elided with "…" and cannot be used as-is, so the transfer fixture
 * uses the real transaction hash measured in the same session (mapping note,
 * appendix) and omits the token `name` (not mapped, not required by the
 * schema); every mapped field below is verbatim.
 *
 * Phase 2 fixtures: the internal-transaction item and the CoW `settle`
 * transaction detail come from the universal host, 2026-12-05. Their `from`/`to`
 * address objects are trimmed to the mapped fields (hash + flags) — the live
 * objects also carry `metadata` tag lists that the mapping drops. The
 * `decoded_input` keeps `method_call`, `method_id` and the first two parameters
 * verbatim; the `trades`/`interactions` parameters are omitted (large nested
 * tuples — the mapping passes parameters through untouched, so the shape is
 * covered by the two kept parameters). The block body is verbatim in full.
 */

const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
const SUZY = "0xC22f28BEb7baFcB6dB02e3585ce1580ab9DA246b"

// A.2.1 — address body, verbatim (HTTP 200, 737 byte).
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
    {
      address_hash: "0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d",
      name: "AmbireAccount7702",
    },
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
  token: null,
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
// (see the header comment).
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

// A.3 — token-transfers cursor, verbatim.
const transfersCursor = { index: 303, block_number: 26481093 }

// A.3 — 422 for an unknown query field, verbatim.
const pageSizeError = {
  errors: [
    {
      title: "Invalid value",
      source: { pointer: "/page_size" },
      detail: "Unexpected field: page_size",
    },
  ],
}

// A.4 — 422 for a malformed address, verbatim.
const invalidAddressError = {
  errors: [
    {
      title: "Invalid value",
      source: { pointer: "/address_hash_param" },
      detail: "Invalid format. Expected ~r/^0x([A-Fa-f0-9]{40})$/",
    },
  ],
}

// B.3 — 402 for a featured chain (Base), verbatim.
const featuredChainError = {
  error: "Featured chain 8453 requires one of the following plans: Builder, Business, Pro",
  source: "internal",
}

// B.5 — 402 without a key, verbatim.
const noKeyError = { error: "Proceed with API key or make a X402 payment to continue" }

// B.3 — 404 for an unsupported network (BSC), verbatim.
const networkNotSupportedError = { error: "Network not supported", source: "internal" }

const universalCfg: UpstreamInstanceConfig = {
  name: "blockscout-ethereum",
  provider: "blockscout",
  package: "blockscout",
  url_template: "https://api.blockscout.com/1/api/v2",
  apikeys: [
    { token: "KEY", label: "main", buckets: [{ capacity: 100_000, refill_per_second: 100 }] },
  ],
  methods: ["blockscout_*"],
  archive: false,
}

const baseUniversalCfg: UpstreamInstanceConfig = {
  ...universalCfg,
  name: "blockscout-base",
  url_template: "https://api.blockscout.com/8453/api/v2",
}

const basePublicCfg: UpstreamInstanceConfig = {
  name: "blockscout-base-public",
  provider: "blockscout",
  package: "blockscout",
  url_template: "https://base.blockscout.com/api/v2",
  apikeys: [
    { token: "public", label: "public", buckets: [{ capacity: 180, refill_per_second: 3 }] },
  ],
  methods: ["blockscout_*"],
  archive: false,
  // The public host has no credits: the local bucket is a safety valve, not a meter.
  costs: { "blockscout_*": 0 },
}

const group = (
  method: string,
  params: unknown[],
  chain = "ethereum",
): Group => ({
  chain,
  items: [{ originalIndex: 0, id: 0, method, params, historical: false }],
  needsArchive: false,
  idempotency: "READ",
  timeoutMs: 1_000,
})

const ctx = { attempt: 0, logger: silentLogger, now: () => 0 }

type RecordedCall = { url: string; init?: RequestInit }

const harness = (
  cfg: UpstreamInstanceConfig,
  respond: (call: RecordedCall) => Response | Promise<Response>,
) => {
  const calls: RecordedCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const call = { url, init }
    calls.push(call)
    return respond(call)
  }) as unknown as typeof fetch
  const registry = new BucketRegistry(() => 0)
  const adapter = createAdapter(cfg, {
    bucketRegistry: registry,
    logger: silentLogger,
    now: () => 0,
    fetchImpl,
  })
  return { adapter, registry, calls }
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })

describe("Blockscout cost table (research note B.1)", () => {
  test("a standard call costs 20 credits", async () => {
    const { adapter, registry } = harness(universalCfg, () => json(addressBody))
    await adapter.attempt(group("kiseki_getNativeBalance", [{ address: VITALIK }]), ctx)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000 - 20])
  })

  test("the package table prices every blockscout_* method at 20", () => {
    expect(BLOCKSCOUT_COSTS["blockscout_*"]).toBe(20)
  })

  test("a config override beats the package default (public instance: 0)", async () => {
    const { adapter, registry } = harness(basePublicCfg, () => json(addressBody))
    await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }], "base"),
      ctx,
    )
    expect(registry.peek("blockscout", "public")!.credits(0)).toEqual([180])
  })

  test("capability advertises the three Phase 1 canonical methods plus the five Phase 2 ones", () => {
    const { adapter } = harness(universalCfg, () => json(addressBody))
    const methods = adapter.capability().methods
    expect(methods).toContain("kiseki_getTransactionsByAddress")
    expect(methods).toContain("kiseki_getTokenTransfers")
    expect(methods).toContain("kiseki_getNativeBalance")
    expect(methods).toContain("kiseki_getInternalTransactionsByAddress")
    expect(methods).toContain("kiseki_getInternalTransactionsByTransaction")
    expect(methods).toContain("kiseki_getTransactionByHash")
    expect(methods).toContain("kiseki_getBlockByNumber")
    expect(methods).toContain("kiseki_getAddressCounters")
    // getAccountBalance stays Ankr-only: never advertised here.
    expect(methods).not.toContain("kiseki_getAccountBalance")
    expect(methods).not.toContain("kiseki_getNFTsByOwner")
    expect(methods).not.toContain("kiseki_getTokenPrice")
  })

  test("the chain table maps the measured chains and nothing else", () => {
    expect(BLOCKSCOUT_CHAIN_IDS["ethereum"]).toBe(1)
    expect(BLOCKSCOUT_CHAIN_IDS["base"]).toBe(8453)
    expect(BLOCKSCOUT_CHAIN_IDS["polygon"]).toBe(137)
    expect(BLOCKSCOUT_CHAIN_IDS["zksync"]).toBe(324)
    expect(BLOCKSCOUT_CHAIN_IDS["optimism"]).toBe(10)
    expect(BLOCKSCOUT_CHAIN_IDS["not-a-chain"]).toBeUndefined()
  })
})

describe("Blockscout capability signatures (research note B.3, B.5)", () => {
  const match = (message: string) =>
    composeMatchers(matchBlockscoutCapability)({ code: -32603, message }, false)

  test("a featured-chain 402 is a method mismatch (verbatim, B.3)", () => {
    expect(
      match("Featured chain 8453 requires one of the following plans: Builder, Business, Pro"),
    ).toBe("method")
    expect(
      match("Featured chain 137 requires one of the following plans: Builder, Business, Pro"),
    ).toBe("method")
  })

  test("a 402 without a key is NOT a mismatch (verbatim, B.5)", () => {
    expect(match("Proceed with API key or make a X402 payment to continue")).toBeNull()
  })

  test("a 404 for an unsupported network is NOT a mismatch (verbatim, B.3)", () => {
    expect(match("Network not supported")).toBeNull()
  })

  test("a 422 validation error is NOT a mismatch (verbatim, A.3)", () => {
    expect(match("Invalid value: Unexpected field: page_size")).toBeNull()
  })

  test("domain errors are not mismatches (passthrough)", () => {
    expect(match("execution reverted: NotOwner")).toBeNull()
  })
})

describe("kiseki_getNativeBalance (Blockscout only)", () => {
  test("the address endpoint maps coin_balance (decimal wei) to a canonical amount", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(addressBody))
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.blockscout.com/1/api/v2/addresses/${VITALIK}`)
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            address: VITALIK,
            balance: { value: "5.806026381237777884", valueRaw: "0x5093263b6a3975dc" },
          },
        },
      ],
    })
  })

  test("the universal instance sends the key as a Bearer header", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(addressBody))
    await adapter.attempt(group("kiseki_getNativeBalance", [{ address: VITALIK }]), ctx)
    const headers = calls[0]!.init?.headers as Record<string, string>
    expect(headers["authorization"]).toMatch(/^Bearer /)
    expect(headers["user-agent"]).toBeUndefined()
  })

  test("the public instance sends the browser header set, no Bearer token", async () => {
    const { adapter, calls } = harness(basePublicCfg, () => json(addressBody))
    await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }], "base"),
      ctx,
    )
    const headers = calls[0]!.init?.headers as Record<string, string>
    expect(headers["authorization"]).toBeUndefined()
    expect(headers["user-agent"]).toContain("Chrome/158.0.0.0")
    expect(headers["accept"]).toBe("*/*")
    expect(headers["accept-language"]).toBe("en-GB,en;q=0.9")
    expect(headers["sec-fetch-site"]).toBe("same-origin")
    expect(headers["referer"]).toBe(`https://base.blockscout.com/address/${VITALIK}`)
  })

  test("an unknown chain is invalid params: no fetch, no quota", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(addressBody))
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }], "not-a-chain"),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000])
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("kiseki_getTransactionsByAddress", () => {
  const page = { items: [transactionItem], next_page_params: transactionsCursor }

  test("a verbatim transaction item maps decimal values to hex", async () => {
    const { adapter } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            transactions: [
              {
                hash: "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
                blockNumber: "0x1953be9",
                from: "0x8fb89A83603720F6d28F231AaE97F22849c76C10",
                to: VITALIK,
                value: { value: "75600000000000", valueRaw: "0x44c1ff252000" },
                nonce: "0xad",
                timestamp: "2026-12-04T14:34:23.000000Z",
              },
            ],
            nextPage: expect.any(String),
          },
        },
      ],
    })
  })

  test("a 50-item page maps in full (verbatim item, distinct hashes)", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      ...transactionItem,
      hash: `0x${i.toString(16).padStart(64, "0")}`,
    }))
    const { adapter } = harness(universalCfg, () =>
      json({ items, next_page_params: transactionsCursor }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK, pageSize: 50 }]),
      ctx,
    )
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    const result = outcome.entries[0] as { ok: true; result: { transactions: unknown[] } }
    expect(result.result.transactions).toHaveLength(50)
  })

  test("the cursor round-trips: page 2 sends the page 1 cursor as query params", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const first = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK }]),
      ctx,
    )
    expect(first.kind).toBe("success")
    if (first.kind !== "success") return
    const nextPage = (first.entries[0] as { ok: true; result: { nextPage: string } }).result
      .nextPage
    expect(typeof nextPage).toBe("string")

    await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK, nextPage }]),
      ctx,
    )
    expect(calls).toHaveLength(2)
    const url = new URL(calls[1]!.url)
    expect(url.searchParams.get("index")).toBe("106")
    expect(url.searchParams.get("value")).toBe("43200000000000")
    expect(url.searchParams.get("hash")).toBe(transactionsCursor.hash)
    expect(url.searchParams.get("inserted_at")).toBe("2026-12-04T09:35:46.654475Z")
    expect(url.searchParams.get("block_number")).toBe("26555928")
    expect(url.searchParams.get("fee")).toBe("10839564723910")
  })

  test("an undecodable cursor is invalid params: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [
        { address: VITALIK, nextPage: "not-a-cursor" },
      ]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })

  test("a cursor for another endpoint is invalid params: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    // Build a token-transfers cursor by hand (same encoding, other endpoint).
    const other = Buffer.from(
      JSON.stringify({ endpoint: "token-transfers", cursor: transfersCursor }),
      "utf8",
    ).toString("base64url")
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK, nextPage: other }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })

  test("pageSize above 50 is rejected without a fetch (research note A.3)", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK, pageSize: 51 }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000])
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind !== "domain_error") return
    expect(outcome.entries[0]).toMatchObject({ ok: false, error: { code: -32602 } })
  })

  test("a block-range filter regroups to another upstream: no fetch, no quota", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [
        { address: VITALIK, fromBlock: "0x100", toBlock: "0x200" },
      ]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000])
    expect(outcome).toEqual({
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "kiseki_getTransactionsByAddress",
          cap: "params",
          providerError: {
            code: -32603,
            message: "params not servable by upstream",
            data: { method: "kiseki_getTransactionsByAddress", detail: "fromBlock/toBlock" },
          },
        },
      ],
    })
  })

  test("a malformed address is invalid params: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: "0x123" }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("kiseki_getTokenTransfers", () => {
  const page = { items: [transferItem], next_page_params: transfersCursor }

  test("a verbatim ERC-20 transfer item maps to the canonical shape", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(new URL(calls[0]!.url).searchParams.get("type")).toBe("ERC-20")
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            transfers: [
              {
                transactionHash:
                  "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
                blockNumber: "0x1953d33",
                logIndex: 1101,
                from: "0x9be8af686B0Dd562705fCd7D994ce47A3e6B6d17",
                to: VITALIK,
                contract: SUZY,
                value: { value: "20000000", valueRaw: "0x470de4df820000" },
                timestamp: "2026-12-04T15:40:23.000000Z",
              },
            ],
            nextPage: expect.any(String),
          },
        },
      ],
    })
  })

  test("the transfers cursor round-trips as query params", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const first = await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK }]),
      ctx,
    )
    expect(first.kind).toBe("success")
    if (first.kind !== "success") return
    const nextPage = (first.entries[0] as { ok: true; result: { nextPage: string } }).result
      .nextPage

    await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK, nextPage }]),
      ctx,
    )
    const url = new URL(calls[1]!.url)
    expect(url.searchParams.get("type")).toBe("ERC-20")
    expect(url.searchParams.get("index")).toBe("303")
    expect(url.searchParams.get("block_number")).toBe("26481093")
  })

  test("a contract filter regroups (cap params), a block filter regroups too", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const contractOutcome = await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK, contract: USDC }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(contractOutcome.kind).toBe("unsupported")
    if (contractOutcome.kind !== "unsupported") return
    expect(contractOutcome.items[0]).toMatchObject({
      cap: "params",
      providerError: { data: { detail: "contract" } },
    })

    const blockOutcome = await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK, toBlock: "latest" }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(blockOutcome.kind).toBe("unsupported")
  })

  test("pageSize above 50 is rejected without a fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getTokenTransfers", [{ address: VITALIK, pageSize: 1000 }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("402 featured-chain regroup (research note B.3)", () => {
  test("the universal host's 402 becomes an unsupported outcome for regroup", async () => {
    const { adapter, registry, calls } = harness(baseUniversalCfg, () =>
      json(featuredChainError, 402),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }], "base"),
      ctx,
    )
    expect(calls).toHaveLength(1)
    // The attempt was made, so the quota was charged with no refund.
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000 - 20])
    expect(outcome).toEqual({
      kind: "unsupported",
      items: [
        {
          originalIndex: 0,
          method: "kiseki_getNativeBalance",
          cap: "method",
          providerError: {
            code: -32603,
            message:
              "Featured chain 8453 requires one of the following plans: Builder, Business, Pro",
            data: featuredChainError,
          },
        },
      ],
    })
  })

  test("a 402 without a key is a rate limit, not a regroup (research note B.5)", async () => {
    const { adapter } = harness(universalCfg, () => json(noKeyError, 402))
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("rate_limited")
  })
})

describe("REST error classification (proposal §7)", () => {
  test("a 422 errors-array is a final domain error with the provider message verbatim", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(pageSizeError, 422))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionsByAddress", [{ address: VITALIK }]),
      ctx,
    )
    expect(calls).toHaveLength(1)
    expect(outcome).toEqual({
      kind: "domain_error",
      entries: [
        {
          originalIndex: 0,
          ok: false,
          error: {
            code: -32602,
            message: "Invalid value: Unexpected field: page_size",
            data: pageSizeError,
          },
          final: true,
        },
      ],
    })
  })

  test("a 422 for a malformed address is a final domain error", async () => {
    const { adapter } = harness(universalCfg, () => json(invalidAddressError, 422))
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind !== "domain_error") return
    expect(outcome.entries[0]).toMatchObject({
      ok: false,
      error: { code: -32602, message: expect.stringContaining("Invalid format") },
    })
  })

  test("a 404 for an unsupported network is a final domain error (research note B.3)", async () => {
    const { adapter } = harness(universalCfg, () => json(networkNotSupportedError, 404))
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome).toEqual({
      kind: "domain_error",
      entries: [
        {
          originalIndex: 0,
          ok: false,
          error: {
            code: -32603,
            message: "Network not supported",
            data: networkNotSupportedError,
          },
          final: true,
        },
      ],
    })
  })

  test("a timeout disconnects the attempt: the outcome is sick", async () => {
    const error = new Error("The operation timed out.")
    error.name = "TimeoutError"
    const { adapter } = harness(universalCfg, () => {
      throw error
    })
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("sick")
  })

  test("a dropped connection is sick, not a domain error", async () => {
    const { adapter } = harness(universalCfg, () => {
      throw new Error("socket hang up")
    })
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("sick")
  })

  test("a 500 is sick", async () => {
    const { adapter } = harness(universalCfg, () =>
      new Response("Internal server error", { status: 500 }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("sick")
  })

  test("a 403 HTML page is sick, not misconfigured (research note A.5)", async () => {
    const { adapter } = harness(universalCfg, () =>
      new Response("<!DOCTYPE html><html><head><title>Just a moment...</title>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("sick")
  })

  test("a 429 is a rate limit", async () => {
    const { adapter } = harness(universalCfg, () =>
      new Response(JSON.stringify({ error: "too many requests" }), {
        status: 429,
        headers: { "retry-after": "5" },
      }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("rate_limited")
    if (outcome.kind !== "rate_limited") return
    expect(outcome.retryAtMs).toBe(5000)
  })

  test("an unparseable 200 body is sick, never a partial answer", async () => {
    const { adapter } = harness(universalCfg, () =>
      new Response('{"coin_balance": "5806026381237777884",'),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getNativeBalance", [{ address: VITALIK }]),
      ctx,
    )
    expect(outcome.kind).toBe("sick")
  })
})

/* -------------------------------------------------------------------------- */
/* Phase 2 fixtures (universal host, 2026-12-05 — see the header comment)      */
/* -------------------------------------------------------------------------- */

const COW_TX = "0xbc140f3c34bd4116c2d1de88e5e1dc10c84a773db6df449e5d1d512088d45371"
const COW_SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41"
const FIAT_TOKEN_V2_2 = "0x43506849D7C04F9138D1A2050bbF3A0c054402dd"
const HEX_TOKEN = "0x2b591e99afE9f32eAA6214f7B7629768c40Eeb39"

// One internal-transaction item, mapped fields verbatim (USDC contract list).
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

// The internal-transactions cursor also carries a boolean flag.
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

// One token transfer as it appears inside a transaction detail: note the
// `null` timestamp (the list endpoint always sends a string here).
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

// The CoW `settle` transaction detail, mapped fields verbatim. The
// `decoded_input` keeps `method_call`, `method_id` and the first two
// parameters verbatim; `trades`/`interactions` are omitted (see the header
// comment) — the mapping passes parameters through untouched.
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

// Block 26557417, verbatim in full (1,298 byte).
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

// Counters, verbatim (universal host for Ethereum, public host for Base).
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

describe("kiseki_getInternalTransactionsByAddress (Phase 2)", () => {
  const page = {
    items: [internalItem],
    meta: { message: null, status: 1 },
    next_page_params: internalAddressCursor,
  }

  test("a verbatim internal item maps decimal values to hex", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      `https://api.blockscout.com/1/api/v2/addresses/${USDC}/internal-transactions`,
    )
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            internalTransactions: [
              {
                transactionHash: COW_TX,
                blockNumber: "0x1954230",
                transactionIndex: 181,
                index: 103,
                from: USDC,
                to: FIAT_TOKEN_V2_2,
                createdContract: null,
                value: { value: "0", valueRaw: "0x0" },
                gasLimit: "0xee7fd",
                type: "delegatecall",
                success: true,
                error: null,
                timestamp: "2026-12-04T19:56:35.000000Z",
              },
            ],
            nextPage: expect.any(String),
          },
        },
      ],
    })
  })

  test("the cursor round-trips, including the boolean include_zero_value flag", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const first = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC }]),
      ctx,
    )
    expect(first.kind).toBe("success")
    if (first.kind !== "success") return
    const nextPage = (first.entries[0] as { ok: true; result: { nextPage: string } }).result
      .nextPage

    await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC, nextPage }]),
      ctx,
    )
    expect(calls).toHaveLength(2)
    const url = new URL(calls[1]!.url)
    expect(url.searchParams.get("index")).toBe("10")
    expect(url.searchParams.get("block_number")).toBe("26559024")
    expect(url.searchParams.get("transaction_index")).toBe("178")
    expect(url.searchParams.get("include_zero_value")).toBe("true")
  })

  test("a cursor for the per-transaction list is invalid params here: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const other = Buffer.from(
      JSON.stringify({
        endpoint: "internal-transactions-by-transaction",
        cursor: internalTxCursor,
      }),
      "utf8",
    ).toString("base64url")
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC, nextPage: other }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })

  test("pageSize above 50 is rejected without a fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC, pageSize: 51 }]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })

  test("an empty page maps to an empty list and a null nextPage", async () => {
    const { adapter } = harness(universalCfg, () =>
      json({ items: [], meta: { message: null, status: 1 }, next_page_params: null }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC }]),
      ctx,
    )
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: { chain: "ethereum", internalTransactions: [], nextPage: null },
        },
      ],
    })
  })

  test("a 402 featured-chain regroups the list to the public instance (cap method)", async () => {
    const { adapter, calls } = harness(baseUniversalCfg, () => json(featuredChainError, 402))
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByAddress", [{ address: USDC }], "base"),
      ctx,
    )
    expect(calls).toHaveLength(1)
    expect(outcome.kind).toBe("unsupported")
    if (outcome.kind !== "unsupported") return
    expect(outcome.items[0]).toMatchObject({ cap: "method" })
  })
})

describe("kiseki_getInternalTransactionsByTransaction (Phase 2)", () => {
  const page = {
    items: [internalItem],
    meta: { message: null, status: 1 },
    next_page_params: internalTxCursor,
  }

  test("a non-empty per-transaction page maps, with the hash echoed back", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByTransaction", [{ transactionHash: COW_TX }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      `https://api.blockscout.com/1/api/v2/transactions/${COW_TX}/internal-transactions`,
    )
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    const result = outcome.entries[0] as {
      ok: true
      result: { transactionHash: string; internalTransactions: unknown[]; nextPage: string }
    }
    expect(result.result.transactionHash).toBe(COW_TX)
    expect(result.result.internalTransactions).toHaveLength(1)
    expect(typeof result.result.nextPage).toBe("string")
  })

  test("a cursor for the by-address list is invalid params here: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const other = Buffer.from(
      JSON.stringify({
        endpoint: "internal-transactions-by-address",
        cursor: internalAddressCursor,
      }),
      "utf8",
    ).toString("base64url")
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByTransaction", [
        { transactionHash: COW_TX, nextPage: other },
      ]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })

  test("a simple transfer has no internal transactions: empty list, null nextPage", async () => {
    const { adapter } = harness(universalCfg, () =>
      json({ items: [], meta: { message: null, status: 1 }, next_page_params: null }),
    )
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByTransaction", [
        { transactionHash: "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd" },
      ]),
      ctx,
    )
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            transactionHash:
              "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd",
            internalTransactions: [],
            nextPage: null,
          },
        },
      ],
    })
  })

  test("pageSize above 50 is rejected without a fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(page))
    const outcome = await adapter.attempt(
      group("kiseki_getInternalTransactionsByTransaction", [
        { transactionHash: COW_TX, pageSize: 100 },
      ]),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("kiseki_getTransactionByHash (Phase 2)", () => {
  test("a verbatim contract-call detail maps, including decoded input and transfers", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(txDetailBody))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionByHash", [{ transactionHash: COW_TX }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.blockscout.com/1/api/v2/transactions/${COW_TX}`)
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            transaction: {
              hash: COW_TX,
              blockNumber: "0x1954230",
              from: "0x1b2E668Df159c7E06fEc46bfc5949D0F7029ec04",
              to: COW_SETTLEMENT,
              value: { value: "0", valueRaw: "0x0" },
              nonce: "0x3add",
              timestamp: "2026-12-04T19:56:35.000000Z",
              status: "ok",
              result: "success",
              revertReason: null,
              gasPrice: "0x717c0b8b",
              gasUsed: "0xed230",
              gasLimit: "0x20dfe0",
              fee: { value: "1849334170923024", valueRaw: "0x691f5aa543010" },
              confirmations: 29,
              method: "settle",
              decodedInput: {
                methodCall:
                  "settle(address[] tokens, uint256[] clearingPrices, (uint256,uint256,address,uint256,uint256,uint32,bytes32,uint256,uint256,uint256,bytes)[] trades, (address,uint256,bytes)[][3] interactions)",
                methodId: "13d79a0b",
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
              tokenTransfers: [
                {
                  transactionHash: COW_TX,
                  blockNumber: "0x1954230",
                  logIndex: 387,
                  from: "0x3fb4D58A04AcEC7c4a5A0c57E43A54504E4F2e4B",
                  to: COW_SETTLEMENT,
                  contract: HEX_TOKEN,
                  value: { value: "11956313.78311444", valueRaw: "0x43f6b9f962914" },
                },
              ],
              tokenTransfersOverflow: true,
            },
          },
        },
      ],
    })
  })

  test("a simple transfer maps with null decoded input and no transfers", async () => {
    // The Phase 1 list item plus the two fields the detail endpoint adds:
    // an empty transfer list and its overflow flag.
    const simpleTransferDetail = {
      ...transactionItem,
      token_transfers: [],
      token_transfers_overflow: false,
    }
    const { adapter } = harness(universalCfg, () => json(simpleTransferDetail))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionByHash", [
        { transactionHash: "0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd" },
      ]),
      ctx,
    )
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    const transaction = (
      outcome.entries[0] as { ok: true; result: { transaction: Record<string, unknown> } }
    ).result.transaction
    expect(transaction["decodedInput"]).toBeNull()
    expect(transaction["tokenTransfers"]).toEqual([])
    expect(transaction["revertReason"]).toBeNull()
    expect(transaction["method"]).toBeNull()
    expect(transaction["gasPrice"]).toBe("0x35f207b9")
  })

  test("an unknown chain is invalid params: no fetch, no quota", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(txDetailBody))
    const outcome = await adapter.attempt(
      group("kiseki_getTransactionByHash", [{ transactionHash: COW_TX }], "not-a-chain"),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000])
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("kiseki_getBlockByNumber (Phase 2)", () => {
  test("a verbatim block maps, with the hex height sent as a decimal path", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(blockBody))
    const outcome = await adapter.attempt(
      group("kiseki_getBlockByNumber", [{ blockNumber: "0x1953be9" }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://api.blockscout.com/1/api/v2/blocks/26557417")
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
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
          },
        },
      ],
    })
  })

  test("an unknown chain is invalid params: no fetch", async () => {
    const { adapter, calls } = harness(universalCfg, () => json(blockBody))
    const outcome = await adapter.attempt(
      group("kiseki_getBlockByNumber", [{ blockNumber: "0x1953be9" }], "not-a-chain"),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("kiseki_getAddressCounters (Phase 2)", () => {
  test("verbatim counters map as decimal strings, and the call costs 20 credits", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(countersEth))
    const outcome = await adapter.attempt(
      group("kiseki_getAddressCounters", [{ address: VITALIK }]),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      `https://api.blockscout.com/1/api/v2/addresses/${VITALIK}/counters`,
    )
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000 - 20])
    expect(outcome).toEqual({
      kind: "success",
      entries: [
        {
          originalIndex: 0,
          ok: true,
          result: {
            chain: "ethereum",
            address: VITALIK,
            transactionsCount: "78449",
            tokenTransfersCount: "404320",
            gasUsageCount: "1211194177",
            validationsCount: "0",
          },
        },
      ],
    })
  })

  test("the Base counters come from the public instance at cost 0", async () => {
    const { adapter, registry, calls } = harness(basePublicCfg, () => json(countersBase))
    const outcome = await adapter.attempt(
      group("kiseki_getAddressCounters", [{ address: VITALIK }], "base"),
      ctx,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      `https://base.blockscout.com/api/v2/addresses/${VITALIK}/counters`,
    )
    expect(registry.peek("blockscout", "public")!.credits(0)).toEqual([180])
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    const result = outcome.entries[0] as {
      ok: true
      result: { transactionsCount: string; tokenTransfersCount: string }
    }
    expect(result.result.transactionsCount).toBe("195")
    expect(result.result.tokenTransfersCount).toBe("52697")
  })

  test("an unknown chain is invalid params: no fetch, no quota", async () => {
    const { adapter, registry, calls } = harness(universalCfg, () => json(countersEth))
    const outcome = await adapter.attempt(
      group("kiseki_getAddressCounters", [{ address: VITALIK }], "not-a-chain"),
      ctx,
    )
    expect(calls).toHaveLength(0)
    expect(registry.peek("blockscout", "KEY")!.credits(0)).toEqual([100_000])
    expect(outcome.kind).toBe("domain_error")
  })
})

describe("defaults (simplified form)", () => {
  test("every chain id in the map gets a universal instance, except Base", () => {
    expect(defaults.package).toBe("blockscout")
    for (const [chain, chainId] of Object.entries(BLOCKSCOUT_CHAIN_IDS)) {
      if (chain === "base") continue // public-only (see the next test)
      const templates = defaults.chains[chain]!
      expect(templates.length).toBeGreaterThanOrEqual(1)
      expect(templates[0]!.url_template).toContain(`/api.blockscout.com/${chainId}/api/v2`)
    }
  })

  test("Base is public-only; ethereum keeps both hosts", () => {
    const base = defaults.chains.base!
    expect(base).toHaveLength(1)
    expect(base[0]!.suffix).toBe("public")
    expect(base[0]!.url_template).toBe("https://base.blockscout.com/api/v2")
    expect(base[0]!.publicKey).toBe(true)
    expect(base[0]!.costs).toEqual({ "blockscout_*": 0 })
    expect(base[0]!.buckets).toEqual([{ capacity: 180, refill_per_second: 3 }])

    const ethereum = defaults.chains.ethereum!
    expect(ethereum.map((template) => template.suffix)).toEqual(["", "public"])
    expect(ethereum[1]!.url_template).toBe("https://eth.blockscout.com/api/v2")
  })

  test("featured chains without a measured public host get the universal host only", () => {
    expect(defaults.chains.polygon!.map((template) => template.suffix)).toEqual([""])
    expect(defaults.chains.zksync!.map((template) => template.suffix)).toEqual([""])
  })
})
