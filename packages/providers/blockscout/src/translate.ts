/**
 * Canonical namespace — ported verbatim from the old Bun repo
 * (`packages/upstream-blockscout/src/index.ts`), with imports re-pointed at
 * `@kiseki/engine`. Comments keep their original provenance notes; the code
 * and the provider's real error strings are unchanged.
 */

import {
  canonicalAddress,
  parseCanonicalParams,
  sortCanonicalNewestFirst,
  type MethodTranslation,
} from "@kiseki/engine"
import { BLOCKSCOUT_CHAIN_IDS } from "./defaults.js"

/** Resolve the Blockscout chain id for a kiseki chain, or `undefined`. */
const chainIdFor = (chain: string): number | undefined => BLOCKSCOUT_CHAIN_IDS[chain]
import { z } from "zod"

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

export const headersFor =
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

/**
 * The creation fields of an address body (`GET /addresses/{address}`).
 * Both are `null` when the upstream has no creation record for the
 * address: an externally owned account, an unused address, and a
 * genesis or predeployed contract all answer that way (measured
 * 2026-12-12 on Ethereum and Base; a factory-created contract answers
 * with the factory as creator). Exactly one of the two being `null`
 * is a partial record and fails the item in `mapResponse`.
 */
const contractCreationAddressSchema = z.object({
  creator_address_hash: address.nullable(),
  creation_transaction_hash: hash.nullable(),
})

/**
 * The creation transaction detail (`GET /transactions/{hash}`), only
 * the fields the canonical creation record needs. The timestamp is
 * required here: without it the record would be partial.
 */
const creationTransactionSchema = z.object({
  hash,
  block_number: z.number().int().min(0),
  timestamp: isoInstant,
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
  return Buffer.from(JSON.stringify({ ns: "blockscout", endpoint, cursor }), "utf8").toString("base64url")
}

/**
 * What a canonical `nextPage` means here: a keyset cursor of this
 * provider's listing, a cursor another provider issued (valid params
 * this upstream cannot continue — the item regroups to the issuer), or
 * neither (invalid params). Cursors issued before the `ns` field
 * existed carry no namespace; the legacy shape `{ endpoint, cursor }`
 * is this provider's, while a legacy `{ endpoint, page }` object is
 * another provider's page cursor.
 */
type CursorQuery =
  | { kind: "first" }
  | { kind: "query"; query: Record<string, string> }
  | { kind: "foreign" }
  | { kind: "invalid" }

const decodeCursor = (nextPage: string, endpoint: string): CursorQuery => {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(nextPage, "base64url").toString("utf8"))
  } catch {
    return { kind: "invalid" }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid" }
  }
  const { ns, endpoint: encodedEndpoint, cursor } = parsed as {
    ns?: unknown
    endpoint?: unknown
    cursor?: unknown
  }
  if (typeof ns === "string" && ns !== "blockscout") return { kind: "foreign" }
  if (ns === undefined && "page" in (parsed as Record<string, unknown>)) {
    return { kind: "foreign" }
  }
  if (encodedEndpoint !== endpoint) return { kind: "invalid" }
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
    return { kind: "invalid" }
  }
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(cursor)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return { kind: "invalid" }
    }
    query[key] = String(value)
  }
  return { kind: "query", query }
}

/**
 * Resolve the cursor query for a list request: no `nextPage` → first
 * page; an own cursor → its fields as query parameters; a foreign
 * cursor → regroup; anything else → invalid params.
 */
const cursorQuery = (
  nextPage: string | null | undefined,
  endpoint: string,
): CursorQuery => {
  if (nextPage === undefined || nextPage === null) return { kind: "first" }
  return decodeCursor(nextPage, endpoint)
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
  from: canonicalAddress(transfer.from.hash),
  to: canonicalAddress(transfer.to.hash),
  contract: canonicalAddress(transfer.token.address_hash),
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
  from: canonicalAddress(item.from.hash),
  to: item.to === null ? null : canonicalAddress(item.to.hash),
  createdContract:
    item.created_contract === null ? null : canonicalAddress(item.created_contract.hash),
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
      const cursorResult = cursorQuery(parsed.nextPage, "transactions")
      if (cursorResult.kind === "foreign") return { unservable: "nextPage" }
      if (cursorResult.kind === "invalid") return undefined
      const cursor = cursorResult.kind === "query" ? cursorResult.query : undefined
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
        // Sorted explicitly newest-first even though Blockscout already
        // answers that way: the canonical order must not depend on it.
        transactions: sortCanonicalNewestFirst(
          parsed.items.map((transaction) => ({
            hash: transaction.hash,
            blockNumber: hexFromInt(transaction.block_number),
            from: canonicalAddress(transaction.from.hash),
            to: transaction.to === null ? null : canonicalAddress(transaction.to.hash),
            value: amountFromUpstream(transaction.value, 0),
            // No `nonce` in the canonical shape (see namespace.ts).
            ...(transaction.timestamp === undefined
              ? {}
              : { timestamp: transaction.timestamp }),
          })),
        ),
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
      const cursorResult = cursorQuery(parsed.nextPage, "token-transfers")
      if (cursorResult.kind === "foreign") return { unservable: "nextPage" }
      if (cursorResult.kind === "invalid") return undefined
      const cursor = cursorResult.kind === "query" ? cursorResult.query : undefined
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
        transfers: sortCanonicalNewestFirst(parsed.items.map(mapTransferItem)),
        nextPage: encodeCursor("token-transfers", parsed.next_page_params),
      }
    },
  },

  // No `kiseki_getAccountBalance` translation: the native balance below
  // is served, but the token list it needs comes from the upstream
  // `token-balances` endpoint, whose behaviour differs per chain
  // (re-measured 12 Dec 2026, keyless, per-chain public hosts). The
  // universal host is dead without a key (HTTP 402 on every chain).
  // Ethereum fails for every wallet tested, including a near-empty
  // one (HTTP 500 in 0.85s) — the endpoint itself is broken there,
  // not merely slow for large wallets — so Ethereum stays unserved.
  // Polygon and Base answer a rich wallet (1,247 and 3,550 tokens)
  // but hang past ~126s (Cloudflare 524) for the burn address, so
  // serving them is undecided. Arbitrum, Optimism and zkSync answer
  // both wallets completely, worst success 29.77s for ~18,700 tokens,
  // so they are servable with a client timeout of at least 30s — but
  // no translation is added here; that is a per-chain serving
  // decision, and any timeout or 524/500 must fail hard, never answer
  // partial, since the endpoint returns no total to verify against.
  // One quirk for a future translation: two items in the Base rich
  // wallet answer carry `token: null`. Use `kiseki_getNativeBalance`
  // for the native balance alone.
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
        address: canonicalAddress(canonicalParams.address),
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
      const cursorResult = cursorQuery(parsed.nextPage, "internal-transactions-by-address")
      if (cursorResult.kind === "foreign") return { unservable: "nextPage" }
      if (cursorResult.kind === "invalid") return undefined
      const cursor = cursorResult.kind === "query" ? cursorResult.query : undefined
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
        internalTransactions: sortCanonicalNewestFirst(
          parsed.items.map(mapInternalTransactionItem),
        ),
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
      const cursorResult = cursorQuery(parsed.nextPage, "internal-transactions-by-transaction")
      if (cursorResult.kind === "foreign") return { unservable: "nextPage" }
      if (cursorResult.kind === "invalid") return undefined
      const cursor = cursorResult.kind === "query" ? cursorResult.query : undefined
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
        internalTransactions: sortCanonicalNewestFirst(
          parsed.items.map(mapInternalTransactionItem),
        ),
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
          from: canonicalAddress(parsed.from.hash),
          to: parsed.to === null ? null : canonicalAddress(parsed.to.hash),
          value: amountFromUpstream(parsed.value, 0),
          // No `nonce` in the canonical shape (see namespace.ts).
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
          // One transaction's transfers share its block; sort by logIndex
          // descending so the embedded list follows the same newest-first
          // rule as the standalone transfer list.
          tokenTransfers: sortCanonicalNewestFirst(
            parsed.token_transfers.map(mapTransferItem),
          ),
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
          miner: canonicalAddress(parsed.miner.hash),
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
    canonical: "kiseki_getContractCreation",
    upstream: "blockscout_getContractCreation",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getContractCreation", params)
      if (parsed === undefined) return undefined
      if (chainIdFor(chain) === undefined) return undefined
      // Two GETs when a creation record exists: the address body names
      // the creator and the creation transaction, and the transaction
      // detail supplies its block and timestamp, so one canonical call
      // returns the complete record. With no creation record the plan
      // ends after the first GET. A malformed or partial first body
      // also ends the plan here, so `mapResponse` fails the item as a
      // mapping failure instead of the step builder reporting the
      // client's params as invalid.
      return [
        {
          path: `/addresses/${parsed.address}`,
          refererPath: `/address/${parsed.address}`,
        },
        (previousBodies: unknown[]) => {
          const addressBody = contractCreationAddressSchema.safeParse(previousBodies[0])
          if (!addressBody.success) return { done: true }
          const creationHash = addressBody.data.creation_transaction_hash
          if (addressBody.data.creator_address_hash === null || creationHash === null) {
            return { done: true }
          }
          return {
            path: `/transactions/${creationHash}`,
            refererPath: `/tx/${creationHash}`,
          }
        },
      ]
    },
    mapResponse: (result, params, chain) => {
      if (!Array.isArray(result) || result.length < 1 || result.length > 2) {
        throw new Error("expected one or two step bodies for getContractCreation")
      }
      const addressBody = contractCreationAddressSchema.parse(result[0])
      const canonicalParams = parseCanonicalParams("kiseki_getContractCreation", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      const address = canonicalAddress(canonicalParams.address)
      const creator = addressBody.creator_address_hash
      const creationHash = addressBody.creation_transaction_hash
      if (creator === null && creationHash === null) {
        // No creation record upstream. That is a complete answer, not
        // an error, and it does not prove the address is not a contract.
        return {
          chain,
          address,
          creator: null,
          creationTransactionHash: null,
          blockNumber: null,
          timestamp: null,
        }
      }
      if (creator === null || creationHash === null || result.length !== 2) {
        throw new Error("blockscout answered a partial contract creation record")
      }
      const transaction = creationTransactionSchema.parse(result[1])
      if (transaction.hash.toLowerCase() !== creationHash.toLowerCase()) {
        throw new Error("blockscout creation transaction detail does not match the creation hash")
      }
      return {
        chain,
        address,
        creator: canonicalAddress(creator),
        creationTransactionHash: creationHash.toLowerCase(),
        blockNumber: hexFromInt(transaction.block_number),
        timestamp: transaction.timestamp,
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
        address: canonicalAddress(canonicalParams.address),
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
