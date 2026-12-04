/**
 * `upstream-blockscout` — the thin provider package for Blockscout (REST API v2).
 *
 * Three things are genuinely Blockscout-specific and live here, nowhere else:
 *
 *  1. **Cost table** — a standard call is 20 credits on the free tier.
 *  2. **Error signatures** — the paid-plan gate (`402 "Featured chain …"`) that
 *     proves the universal host cannot serve a chain, so the item regroups to
 *     the public per-instance host for that chain.
 *  3. **Canonical namespace** — the `kiseki_*` → REST translation table, the
 *     kiseki-chain → numeric chainId map, and the per-instance browser header
 *     set that passes Cloudflare where a bare User-Agent is rejected.
 *
 * The URL template stays in config (`url_template`) in the full form: which
 * host serves which chain is a deployment fact, not a package fact. One
 * instance serves one chain: the universal host with the chainId in the path
 * (`https://api.blockscout.com/{chainId}/api/v2`), or the public per-instance
 * host (`https://{chain}.blockscout.com/api/v2`) for a featured chain.
 * The simplified form uses `defaults` below instead, which declares the
 * same hosts once here.
 *
 * Sources, measured 2026-12-04/05 — see notes/research-notes/blockscout-provider.md:
 *  - cost 20 credits per standard call, free tier 5 RPS (response headers
 *    `x-ratelimit-limit: 5`, `x-credits-remaining` falling by 20 per call).
 *  - `402 {"error":"Featured chain 8453 requires one of the following plans:
 *    Builder, Business, Pro","source":"internal"}` for Base (and 137, 324).
 *  - `402 {"error":"Proceed with API key or make a X402 payment to continue"}`
 *    without a key; `404 {"error":"Network not supported","source":"internal"}`
 *    for BSC (56).
 *  - `422 {"errors":[{"title":"Invalid value","source":{"pointer":"/page_size"},
 *    "detail":"Unexpected field: page_size"}]}` for an unknown query field.
 *  - Browser header set that passes Cloudflare on `base.blockscout.com`
 *    (User-Agent alone → 403, full set → 200), read from a real browser.
 *  - Per-instance rate limit header `x-ratelimit-limit: 180`.
 *  - List pages are fixed at 50 items; `next_page_params` is a keyset object
 *    whose shape differs per endpoint.
 */

import {
  createPoolAdapter,
  isMethodNotFound,
  parseCanonicalParams,
  type AdapterFactory,
  type CapabilityErrorMatcher,
  type CostTable,
  type MethodTranslation,
  type ProviderDefaults,
  type ProviderInstanceDefaults,
} from "upstream-core"
import { z } from "zod"

/* -------------------------------------------------------------------------- */
/* Cost                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Blockscout — 20 credits per standard call (free tier, measured 2026-12-05
 * via the `x-credits-remaining` response header: 100000 → 99980 after one
 * call, and a call whose response was truncated client-side still cost 20).
 *
 * The pattern is `blockscout_*`, not a bare list, so a future Blockscout
 * method is priced the same until measured otherwise. The operator can still
 * override per instance — the public per-instance host has no credits, so its
 * instances override this to 0 in the example config.
 */
export const BLOCKSCOUT_COSTS: CostTable = {
  "blockscout_*": 20,
}

/* -------------------------------------------------------------------------- */
/* Capability signatures                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Blockscout errors that PROVE the universal host cannot serve the chain
 * (recorded from live responses, 2026-12-05):
 *
 *  - `402 "Featured chain 8453 requires one of the following plans: Builder,
 *    Business, Pro"` — the chain needs a paid plan on the free tier. The item
 *    regroups to the public per-instance host for that chain (cap `"method"`:
 *    this universal instance cannot serve the method on this chain).
 *
 * Everything else MUST stay `null` so the generic table (or the final
 * passthrough) handles it. In particular:
 *
 *  - `402 "Proceed with API key or make a X402 payment to continue"` (no key)
 *    and a future `402` for exhausted credits are payment/quota gates, not
 *    proof the method is missing — the engine treats an unmatched 402 as a
 *    rate limit, so the item moves on to the next candidate.
 *  - `422` validation errors are final domain errors, never mismatches.
 *  - `404 "Network not supported"` (BSC) is a final domain error: the chain
 *    is not served by this host at all.
 */
const FEATURED_CHAIN_PATTERN = /featured chain \d+ requires one of the following plans/

export const matchBlockscoutCapability: CapabilityErrorMatcher = (error) => {
  if (isMethodNotFound(error)) return "method"
  if (FEATURED_CHAIN_PATTERN.test(error.message.toLowerCase())) return "method"
  return null
}

/* -------------------------------------------------------------------------- */
/* Chain ids                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * kiseki chain name → Blockscout numeric chain id (the `{chainId}` in the
 * universal host path). A chain with no entry makes `buildHttpRequest` return
 * `undefined` — invalid params, never a guess.
 */
export const BLOCKSCOUT_CHAIN_IDS: Readonly<Record<string, number>> = {
  // Mainnets
  ethereum: 1,
  optimism: 10,
  arbitrum: 42161,
  "arbitrum-one": 42161,
  base: 8453,
  polygon: 137,
  zksync: 324,
  bsc: 56,
  avalanche: 43114,
  gnosis: 100,
  linea: 59144,
  scroll: 534352,
  mantle: 5000,
  blast: 81457,
  mode: 34443,
  zora: 7777777,
  // Testnets
  sepolia: 11155111,
  "base-sepolia": 84532,
  "optimism-sepolia": 11155420,
  "arbitrum-sepolia": 421614,
  "polygon-amoy": 80002,
}

/** Resolve the Blockscout chain id for a kiseki chain, or `undefined`. */
const chainIdFor = (chain: string): number | undefined => BLOCKSCOUT_CHAIN_IDS[chain]

/* -------------------------------------------------------------------------- */
/* Headers                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The full browser header set that passes Cloudflare on the per-instance hosts
 * (measured 2026-12-05: User-Agent alone → 403 on `base.blockscout.com`, this
 * set → 200, with `coin_balance` identical to the browser's value).
 *
 * The exact User-Agent value is not the deciding factor — the desktop Linux UA
 * below and a Chrome Android UA both passed once the set was complete — but the
 * set is sent verbatim as measured. `Referer` is per-request (the address page)
 * and is added by the pool from the translation's `refererPath`, not here.
 * `Accept-Encoding` is left to the fetch implementation, which negotiates and
 * decompresses it.
 */
const BROWSER_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  accept: "*/*",
  "accept-language": "en-GB,en;q=0.9",
  "sec-ch-ua": '"Not.A/Brand";v="24", "Chromium";v="158"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Linux"',
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
}

/** The universal host takes the key as a Bearer token; nothing else is needed. */
const isUniversalHost = (urlTemplate: string): boolean =>
  urlTemplate.includes("api.blockscout.com")

const headersFor =
  (urlTemplate: string) =>
  (token: string): Record<string, string> => {
    if (isUniversalHost(urlTemplate)) {
      return { authorization: `Bearer ${token}` }
    }
    return { ...BROWSER_HEADERS }
  }

/* -------------------------------------------------------------------------- */
/* Upstream payload validation                                                 */
/* -------------------------------------------------------------------------- */

/*
 * Response schemas for the Blockscout payloads this package maps. They are
 * deliberately permissive about fields the canonical shape drops (Blockscout
 * items carry `exchange_rate`, `decoded_input`, `token`, …) and strict about
 * the ones it keeps, so a shape change surfaces as a mapping failure instead
 * of a silently wrong number.
 *
 * Blockscout values are DECIMAL strings or JSON numbers, never hex — the
 * canonical shape wants hex, so every quantity is converted, never copied.
 */

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte address")
const decimalString = z.string().regex(/^(?:0|[1-9][0-9]*)$/, "expected a decimal string")
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte hash")
const isoInstant = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
    "expected an ISO-8601 instant with a zone",
  )

/** JSON integer → hex quantity. */
const hexFromInt = (value: number): string => `0x${value.toString(16)}`

/** Decimal string → hex quantity (Blockscout quantities arrive as decimal strings). */
const hexFromDecimal = (value: string): string => `0x${BigInt(value).toString(16)}`

/**
 * Build a canonical token amount from a Blockscout decimal raw value + decimals.
 *
 * Mirrors Ankr's `amountFromUpstream` on purpose: the canonical `value` is the
 * human-readable amount (raw divided by the decimals) and `valueRaw` is the hex
 * of the raw integer, so the same canonical method returns the same scale
 * whichever of the two providers served it. For native-coin and transaction
 * values the decimals are 0 and 18 respectively, matching Ankr's own call sites.
 */
const amountFromUpstream = (rawDecimal: string, decimals: number) => {
  const raw = BigInt(rawDecimal)
  const divisor = 10n ** BigInt(decimals)
  const whole = raw / divisor
  const fraction = raw % divisor
  const value =
    fraction === 0n
      ? whole.toString()
      : `${whole}.${fraction.toString().padStart(decimals, "0").replace(/0+$/, "")}`
  return { value, valueRaw: `0x${raw.toString(16)}` }
}

const addressObjectSchema = z.object({ hash: address })

const transactionItemSchema = z.object({
  hash,
  block_number: z.number().int().min(0),
  from: addressObjectSchema,
  // `null` for a contract-creation transaction.
  to: addressObjectSchema.nullable(),
  value: decimalString,
  nonce: z.number().int().min(0).optional(),
  timestamp: isoInstant.optional(),
})

const transferItemSchema = z.object({
  transaction_hash: hash,
  block_number: z.number().int().min(0),
  log_index: z.number().int().min(0).optional(),
  from: addressObjectSchema,
  to: addressObjectSchema,
  token: z.object({ address_hash: address }),
  total: z.object({ value: decimalString, decimals: decimalString }),
  // `null` inside a transaction detail (the list endpoint always sends a string).
  timestamp: isoInstant.nullable().optional(),
})

/** One internal transaction (address list and per-transaction list share the shape). */
const internalTransactionItemSchema = z.object({
  transaction_hash: hash,
  block_number: z.number().int().min(0),
  transaction_index: z.number().int().min(0),
  index: z.number().int().min(0),
  from: addressObjectSchema,
  // `null` for a contract-creation internal transaction.
  to: addressObjectSchema.nullable(),
  created_contract: addressObjectSchema.nullable(),
  value: decimalString,
  gas_limit: decimalString,
  type: z.string().min(1),
  success: z.boolean(),
  error: z.string().nullable(),
  timestamp: isoInstant.optional(),
})

const decodedInputSchema = z.object({
  method_call: z.string().min(1),
  method_id: z.string().min(1),
  parameters: z.array(
    z.object({
      name: z.string().min(1),
      type: z.string().min(1),
      // Verbatim decoded value: a string, or nested arrays for tuple/array types.
      value: z.unknown(),
    }),
  ),
})

/** Single-transaction detail (`GET /transactions/{hash}`). */
const transactionDetailSchema = z.object({
  hash,
  block_number: z.number().int().min(0),
  from: addressObjectSchema,
  // `null` for a contract-creation transaction.
  to: addressObjectSchema.nullable(),
  value: decimalString,
  nonce: z.number().int().min(0).optional(),
  timestamp: isoInstant.optional(),
  status: z.string().min(1),
  result: z.string().min(1),
  revert_reason: z.string().nullable(),
  gas_price: decimalString.optional(),
  gas_used: decimalString.optional(),
  gas_limit: decimalString.optional(),
  fee: z.object({ value: decimalString }).optional(),
  confirmations: z.number().int().min(0).optional(),
  method: z.string().nullable().optional(),
  decoded_input: decodedInputSchema.nullable().optional(),
  token_transfers: z.array(transferItemSchema),
  token_transfers_overflow: z.boolean().optional(),
})

/** Single-block detail (`GET /blocks/{number}`). */
const blockSchema = z.object({
  height: z.number().int().min(0),
  hash,
  parent_hash: hash,
  timestamp: isoInstant,
  miner: addressObjectSchema,
  gas_used: decimalString,
  gas_limit: decimalString,
  transactions_count: z.number().int().min(0),
  internal_transactions_count: z.number().int().min(0),
  withdrawals_count: z.number().int().min(0),
  size: z.number().int().min(0),
  // `null` on pre-London blocks (no base fee); absent never observed.
  base_fee_per_gas: decimalString.nullable().optional(),
})

/** Address counters (`GET /addresses/{address}/counters`). */
const countersSchema = z.object({
  transactions_count: decimalString,
  token_transfers_count: decimalString,
  gas_usage_count: decimalString,
  validations_count: decimalString,
})

/** `next_page_params`: a keyset object whose shape differs per endpoint, or null. */
const nextPageParamsSchema = z
  // The internal-transactions cursor also carries `include_zero_value: true`.
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .nullable()

const internalTransactionsListSchema = z.object({
  items: z.array(internalTransactionItemSchema),
  next_page_params: nextPageParamsSchema,
})

const transactionsListSchema = z.object({
  items: z.array(transactionItemSchema),
  next_page_params: nextPageParamsSchema,
})

const transfersListSchema = z.object({
  items: z.array(transferItemSchema),
  next_page_params: nextPageParamsSchema,
})

const addressSchema = z.object({
  coin_balance: decimalString,
})

/* -------------------------------------------------------------------------- */
/* Pagination                                                                  */
/* -------------------------------------------------------------------------- */

/** Blockscout serves exactly 50 items per page and rejects `page_size`. */
const BLOCKSCOUT_MAX_PAGE_SIZE = 50

/**
 * Encode a Blockscout keyset cursor plus its endpoint identity into the opaque
 * canonical `nextPage` string. The endpoint rides along because the cursor
 * shape differs per endpoint — a transactions cursor must never be sent to the
 * transfers endpoint.
 */
const encodeCursor = (
  endpoint: string,
  cursor: Record<string, string | number | boolean> | null,
): string | null => {
  if (cursor === null) return null
  return Buffer.from(JSON.stringify({ endpoint, cursor }), "utf8").toString("base64url")
}

/**
 * Decode a canonical `nextPage` back into query parameters. Returns `undefined`
 * when the cursor cannot be decoded, is not an object of string/number/boolean
 * fields, or names a different endpoint — the caller treats that as invalid params.
 */
const decodeCursor = (
  nextPage: string,
  endpoint: string,
): Record<string, string> | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(nextPage, "base64url").toString("utf8"))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const { endpoint: encodedEndpoint, cursor } = parsed as {
    endpoint?: unknown
    cursor?: unknown
  }
  if (encodedEndpoint !== endpoint) return undefined
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
    return undefined
  }
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(cursor)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return undefined
    }
    query[key] = String(value)
  }
  return query
}

/**
 * Resolve the cursor query for a list request: no `nextPage` → first page;
 * a decodable one → its fields as query parameters; anything else → invalid
 * params (`undefined`).
 */
const cursorQuery = (
  nextPage: string | null | undefined,
  endpoint: string,
): Record<string, string> | undefined | null => {
  if (nextPage === undefined || nextPage === null) return undefined
  const query = decodeCursor(nextPage, endpoint)
  if (query === undefined) return null
  return query
}

/* -------------------------------------------------------------------------- */
/* Canonical namespace                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Reject a page size Blockscout cannot serve in one GET. Reject rather than
 * clamp: silently trimming the request would misrepresent what the client asked
 * for (same rule as Ankr's NFT page-size guard).
 */
const pageSizeGuard = (pageSize: number | undefined): boolean =>
  pageSize === undefined || pageSize <= BLOCKSCOUT_MAX_PAGE_SIZE

/**
 * One upstream transfer item → the canonical transfer shape. Shared by the
 * address transfer list and the token-transfer list inside a transaction
 * detail. A `null` timestamp (transaction detail) is dropped, never copied:
 * the canonical schema wants an ISO instant or nothing.
 */
const mapTransferItem = (transfer: z.infer<typeof transferItemSchema>) => ({
  transactionHash: transfer.transaction_hash,
  blockNumber: hexFromInt(transfer.block_number),
  ...(transfer.log_index === undefined ? {} : { logIndex: transfer.log_index }),
  from: transfer.from.hash,
  to: transfer.to.hash,
  contract: transfer.token.address_hash,
  value: amountFromUpstream(
    transfer.total.value,
    Number.parseInt(transfer.total.decimals, 10),
  ),
  ...(typeof transfer.timestamp === "string" ? { timestamp: transfer.timestamp } : {}),
})

/** One upstream internal transaction → the canonical shape. */
const mapInternalTransactionItem = (
  item: z.infer<typeof internalTransactionItemSchema>,
) => ({
  transactionHash: item.transaction_hash,
  blockNumber: hexFromInt(item.block_number),
  transactionIndex: item.transaction_index,
  index: item.index,
  from: item.from.hash,
  to: item.to === null ? null : item.to.hash,
  createdContract: item.created_contract === null ? null : item.created_contract.hash,
  value: amountFromUpstream(item.value, 0),
  gasLimit: hexFromDecimal(item.gas_limit),
  type: item.type,
  success: item.success,
  error: item.error,
  ...(item.timestamp === undefined ? {} : { timestamp: item.timestamp }),
})

export const BLOCKSCOUT_TRANSLATIONS: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getTransactionsByAddress",
    upstream: "blockscout_getTransactionsByAddress",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTransactionsByAddress", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      // Blockscout has no block-range query: a filtered request regroups to
      // Ankr instead of being fetched (and silently widened) here.
      if (parsed.fromBlock !== undefined || parsed.toBlock !== undefined) {
        return { unservable: "fromBlock/toBlock" }
      }
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      const cursor = cursorQuery(parsed.nextPage, "transactions")
      if (cursor === null) return undefined
      return {
        path: `/addresses/${parsed.address}/transactions`,
        ...(cursor === undefined ? {} : { query: cursor }),
        refererPath: `/address/${parsed.address}`,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = transactionsListSchema.parse(result)

      return {
        chain,
        transactions: parsed.items.map((transaction) => ({
          hash: transaction.hash,
          blockNumber: hexFromInt(transaction.block_number),
          from: transaction.from.hash,
          to: transaction.to === null ? null : transaction.to.hash,
          value: amountFromUpstream(transaction.value, 0),
          ...(transaction.nonce === undefined
            ? {}
            : { nonce: hexFromInt(transaction.nonce) }),
          ...(transaction.timestamp === undefined
            ? {}
            : { timestamp: transaction.timestamp }),
        })),
        nextPage: encodeCursor("transactions", parsed.next_page_params),
      }
    },
  },

  {
    canonical: "kiseki_getTokenTransfers",
    upstream: "blockscout_getTokenTransfers",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTokenTransfers", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      // Blockscout has no block-range query and no contract filter: a filtered
      // request regroups to Ankr instead of being fetched here.
      if (parsed.fromBlock !== undefined || parsed.toBlock !== undefined) {
        return { unservable: "fromBlock/toBlock" }
      }
      if (parsed.contract !== undefined) {
        return { unservable: "contract" }
      }
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      const cursor = cursorQuery(parsed.nextPage, "token-transfers")
      if (cursor === null) return undefined
      return {
        path: `/addresses/${parsed.address}/token-transfers`,
        // One token type per GET, and the canonical method has no type
        // parameter: ERC-20 is the type this translation serves. ERC-721 and
        // ERC-1155 transfers need a type parameter (or their own method) and
        // are not silently folded into this answer.
        query: { type: "ERC-20", ...(cursor ?? {}) },
        refererPath: `/address/${parsed.address}`,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = transfersListSchema.parse(result)

      return {
        chain,
        transfers: parsed.items.map(mapTransferItem),
        nextPage: encodeCursor("token-transfers", parsed.next_page_params),
      }
    },
  },

  {
    canonical: "kiseki_getNativeBalance",
    upstream: "blockscout_getNativeBalance",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getNativeBalance", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      return {
        path: `/addresses/${parsed.address}`,
        refererPath: `/address/${parsed.address}`,
      }
    },
    mapResponse: (result, params, chain) => {
      const parsed = addressSchema.parse(result)
      const canonicalParams = parseCanonicalParams("kiseki_getNativeBalance", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")

      return {
        chain,
        address: canonicalParams.address,
        // Native coin: 18 decimals on every EVM chain Blockscout serves.
        balance: amountFromUpstream(parsed.coin_balance, 18),
      }
    },
  },

  {
    canonical: "kiseki_getInternalTransactionsByAddress",
    upstream: "blockscout_getInternalTransactionsByAddress",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getInternalTransactionsByAddress", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      // The cursor identity is address-scoped: a cursor from the
      // per-transaction list must never be sent to this endpoint (and
      // vice versa) — the keyset shapes overlap but the scopes differ.
      const cursor = cursorQuery(parsed.nextPage, "internal-transactions-by-address")
      if (cursor === null) return undefined
      return {
        path: `/addresses/${parsed.address}/internal-transactions`,
        ...(cursor === undefined ? {} : { query: cursor }),
        refererPath: `/address/${parsed.address}`,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = internalTransactionsListSchema.parse(result)

      return {
        chain,
        internalTransactions: parsed.items.map(mapInternalTransactionItem),
        nextPage: encodeCursor("internal-transactions-by-address", parsed.next_page_params),
      }
    },
  },

  {
    canonical: "kiseki_getInternalTransactionsByTransaction",
    upstream: "blockscout_getInternalTransactionsByTransaction",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      const cursor = cursorQuery(parsed.nextPage, "internal-transactions-by-transaction")
      if (cursor === null) return undefined
      return {
        path: `/transactions/${parsed.transactionHash}/internal-transactions`,
        ...(cursor === undefined ? {} : { query: cursor }),
        refererPath: `/tx/${parsed.transactionHash}`,
      }
    },
    mapResponse: (result, params, chain) => {
      const parsed = internalTransactionsListSchema.parse(result)
      const canonicalParams = parseCanonicalParams(
        "kiseki_getInternalTransactionsByTransaction",
        params,
      )
      if (canonicalParams === undefined) throw new Error("missing canonical params")

      return {
        chain,
        transactionHash: canonicalParams.transactionHash,
        internalTransactions: parsed.items.map(mapInternalTransactionItem),
        nextPage: encodeCursor(
          "internal-transactions-by-transaction",
          parsed.next_page_params,
        ),
      }
    },
  },

  {
    canonical: "kiseki_getTransactionByHash",
    upstream: "blockscout_getTransactionByHash",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTransactionByHash", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      return {
        path: `/transactions/${parsed.transactionHash}`,
        refererPath: `/tx/${parsed.transactionHash}`,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = transactionDetailSchema.parse(result)

      return {
        chain,
        transaction: {
          hash: parsed.hash,
          blockNumber: hexFromInt(parsed.block_number),
          from: parsed.from.hash,
          to: parsed.to === null ? null : parsed.to.hash,
          value: amountFromUpstream(parsed.value, 0),
          ...(parsed.nonce === undefined ? {} : { nonce: hexFromInt(parsed.nonce) }),
          ...(parsed.timestamp === undefined ? {} : { timestamp: parsed.timestamp }),
          status: parsed.status,
          result: parsed.result,
          revertReason: parsed.revert_reason,
          ...(parsed.gas_price === undefined
            ? {}
            : { gasPrice: hexFromDecimal(parsed.gas_price) }),
          ...(parsed.gas_used === undefined
            ? {}
            : { gasUsed: hexFromDecimal(parsed.gas_used) }),
          ...(parsed.gas_limit === undefined
            ? {}
            : { gasLimit: hexFromDecimal(parsed.gas_limit) }),
          ...(parsed.fee === undefined
            ? {}
            : { fee: amountFromUpstream(parsed.fee.value, 0) }),
          ...(parsed.confirmations === undefined
            ? {}
            : { confirmations: parsed.confirmations }),
          ...(parsed.method === undefined ? {} : { method: parsed.method }),
          ...(parsed.decoded_input === undefined || parsed.decoded_input === null
            ? { decodedInput: parsed.decoded_input ?? null }
            : {
                decodedInput: {
                  methodCall: parsed.decoded_input.method_call,
                  methodId: parsed.decoded_input.method_id,
                  parameters: parsed.decoded_input.parameters,
                },
              }),
          tokenTransfers: parsed.token_transfers.map(mapTransferItem),
          ...(parsed.token_transfers_overflow === undefined
            ? {}
            : { tokenTransfersOverflow: parsed.token_transfers_overflow }),
        },
      }
    },
  },

  {
    canonical: "kiseki_getBlockByNumber",
    upstream: "blockscout_getBlockByNumber",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getBlockByNumber", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      // The canonical param is a hex quantity; the path takes a decimal height.
      const height = BigInt(parsed.blockNumber).toString(10)
      return {
        path: `/blocks/${height}`,
        refererPath: `/block/${height}`,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = blockSchema.parse(result)

      return {
        chain,
        block: {
          height: hexFromInt(parsed.height),
          hash: parsed.hash,
          parentHash: parsed.parent_hash,
          timestamp: parsed.timestamp,
          miner: parsed.miner.hash,
          gasUsed: hexFromDecimal(parsed.gas_used),
          gasLimit: hexFromDecimal(parsed.gas_limit),
          transactionsCount: parsed.transactions_count,
          internalTransactionsCount: parsed.internal_transactions_count,
          withdrawalsCount: parsed.withdrawals_count,
          size: parsed.size,
          ...(parsed.base_fee_per_gas === undefined || parsed.base_fee_per_gas === null
            ? {}
            : { baseFeePerGas: hexFromDecimal(parsed.base_fee_per_gas) }),
        },
      }
    },
  },

  {
    canonical: "kiseki_getAddressCounters",
    upstream: "blockscout_getAddressCounters",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getAddressCounters", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      return {
        path: `/addresses/${parsed.address}/counters`,
        refererPath: `/address/${parsed.address}`,
      }
    },
    mapResponse: (result, params, chain) => {
      const parsed = countersSchema.parse(result)
      const canonicalParams = parseCanonicalParams("kiseki_getAddressCounters", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")

      return {
        chain,
        address: canonicalParams.address,
        // Counts verbatim as decimal strings — no JS number in the payload.
        transactionsCount: parsed.transactions_count,
        tokenTransfersCount: parsed.token_transfers_count,
        gasUsageCount: parsed.gas_usage_count,
        validationsCount: parsed.validations_count,
      }
    },
  },
]

/* -------------------------------------------------------------------------- */
/* Factory                                                                     */
/* -------------------------------------------------------------------------- */

export const createAdapter: AdapterFactory = (cfg, deps) =>
  createPoolAdapter(cfg, deps, {
    costs: BLOCKSCOUT_COSTS,
    matchCapability: matchBlockscoutCapability,
    headers: headersFor(cfg.url_template),
    translations: BLOCKSCOUT_TRANSLATIONS,
  })

/* -------------------------------------------------------------------------- */
/* Simplified-form defaults                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Free-tier defaults for the simplified form.
 *
 * Every chain in `BLOCKSCOUT_CHAIN_IDS` gets a universal-host instance
 * (bucket 100.000 credits, refill 100). A public per-instance host is
 * added only where one is measured: `eth.blockscout.com` and
 * `base.blockscout.com` (full browser header set, measured 2026-12-05).
 * Public hosts for other featured chains (Polygon, zkSync) are unmeasured,
 * so those chains get the universal instance only until measured — the
 * 402 regroup then has no public candidate there, exactly as in the
 * full-form example.
 *
 * Base is public-only: it is a verified featured chain, so the universal
 * host deterministically answers 402 there and is not a useful candidate.
 * The public instance uses the synthetic public key, costs 0, and its
 * bucket (180, refill 3) is only a safety valve.
 */
const universalInstance = (chainId: number): ProviderInstanceDefaults => ({
  suffix: "",
  provider: "blockscout",
  url_template: `https://api.blockscout.com/${chainId}/api/v2`,
  methods: ["blockscout_*"],
  archive: false,
  buckets: [{ capacity: 100000, refill_per_second: 100 }],
})

const publicInstance = (host: string): ProviderInstanceDefaults => ({
  suffix: "public",
  provider: "blockscout",
  url_template: `https://${host}/api/v2`,
  methods: ["blockscout_*"],
  archive: false,
  buckets: [{ capacity: 180, refill_per_second: 3 }],
  costs: { "blockscout_*": 0 },
  publicKey: true,
})

/** Public per-instance hosts measured from this repo (chain → host). */
const PUBLIC_HOSTS: Readonly<Record<string, string>> = {
  ethereum: "eth.blockscout.com",
  base: "base.blockscout.com",
}

const blockscoutChains = (): ProviderDefaults["chains"] => {
  const chains: Record<string, ProviderInstanceDefaults[]> = {}
  for (const [chain, chainId] of Object.entries(BLOCKSCOUT_CHAIN_IDS)) {
    const host = PUBLIC_HOSTS[chain]
    if (chain === "base" && host !== undefined) {
      chains[chain] = [publicInstance(host)]
    } else if (host !== undefined) {
      chains[chain] = [universalInstance(chainId), publicInstance(host)]
    } else {
      chains[chain] = [universalInstance(chainId)]
    }
  }
  return chains
}

export const defaults: ProviderDefaults = {
  package: "blockscout",
  chains: blockscoutChains(),
}
