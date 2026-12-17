/**
 * Canonical-namespace contract (`kiseki_*`).
 *
 * A provider package declares HOW it serves a canonical method; the pool engine
 * applies the mapping transparently. The router never sees any of this:
 * capability enrichment makes the canonical name look like any other covered
 * method.
 *
 * Two things live here, and nowhere else:
 *
 *  1. **`MethodTranslation`** — the per-method contract a provider package
 *     implements (canonical name, upstream name, param/result mapping).
 *  2. **The canonical Zod schemas** — one source of truth for the wire shape of
 *     every `kiseki_*` method. Providers validate their input with
 *     `parseCanonicalParams` and their output with `parseCanonicalResult`, so
 *     two providers can never drift into two slightly different "canonical"
 *     shapes.
 *
 * Schema rules (canonical, provider-independent):
 *
 *  - **Strict**: an unknown field is invalid params, never silently dropped.
 *  - Addresses, hashes and hex quantities use explicit regexes.
 *  - Token/Wei values are a full decimal string plus `valueRaw` (the hex of
 *    the raw integer, minimal — no leading zeros, `0x0` for zero). A JS
 *    `number` can never hold a uint256; it is not allowed anywhere in a
 *    canonical payload.
 *  - Canonical lists ordered by block are newest-first, addresses are
 *    lowercase, and hex quantities are minimal — see "Canonical ordering +
 *    formatting" below. Providers must sort and normalize explicitly in
 *    `mapResponse`, never rely on the upstream's native order or casing.
 *  - Paging is `nextPage`: an opaque string or `null`. The client returns it
 *    unchanged; its meaning is the provider's business.
 *  - `chain` in a response is the kiseki chain name (`ethereum`, not `eth`).
 */

import { z } from "zod"

import { matchesMethodPattern } from "../methods.js"
import type { JsonRpcError } from "../types/jsonrpc.js"

/** JSON-RPC 2.0 "Invalid params": the canonical request itself is malformed. */
export const ERROR_INVALID_PARAMS = -32602
/** JSON-RPC 2.0 "Internal error": the package could not map a real answer. */
export const ERROR_INTERNAL = -32603

/**
 * Canonical params → upstream params. `undefined` means "these canonical params
 * are invalid" (a client error): the item becomes a domain error and is NOT a
 * capability mismatch, so it is never regrouped.
 *
 * Only JSON-RPC translations use this. An HTTP translation builds its request
 * with `buildHttpRequest` instead and leaves this unset.
 */
export type MethodTranslation = {
  /** Canonical method served, e.g. "kiseki_getTokenTransfers". */
  canonical: string
  /** Real upstream method, e.g. "ankr_getTokenTransfers". */
  upstream: string
  /**
   * Canonical params → upstream params. `undefined` = invalid canonical
   * params (client error) → domain error entry, NOT a capability mismatch.
   * `unservableRequest(detail)` = valid params this upstream cannot
   * represent → the item regroups to another upstream, no request sent,
   * exactly like an HTTP builder returning `{ unservable }`. `detail`
   * names the offending FIELD, never a value.
   *
   * The return value becomes the JSON-RPC `params` field VERBATIM (pool.ts
   * `buildRequests`), so it takes whatever shape the provider documents: an
   * array of positional values (the usual node API) or an object with named
   * fields (e.g. a provider's enhanced API). JSON-RPC 2.0 allows both.
   *
   * Only the UPSTREAM side is free-form. The canonical side stays the array the
   * client sent, which is what `mapResponse` receives back.
   *
   * Required for `transport: "jsonrpc"` (the default) unless the
   * translation declares `buildRpcPlan` instead; unused for `"http"`.
   */
  mapRequest?(params: readonly unknown[], chain: string): unknown | undefined
  /**
   * Canonical params → a sequential JSON-RPC plan, for a translation one
   * upstream call cannot answer (e.g. a trace whose frames carry no block
   * context, so the transaction and its block must be fetched too).
   *
   * The JSON-RPC counterpart of `buildHttpRequest`, with the same result
   * vocabulary: a step (one call), a list of steps (calls in order, in one
   * key attempt), `{ unservable: detail }` (valid params this upstream
   * cannot represent: the item regroups, cap `"params"`, no runtime note),
   * or `undefined` (invalid canonical params: final domain error, no
   * fetch). A step is either a fixed `{ method, params }` call or a
   * function that builds the next call from the results of the steps
   * before it; a step function may return `undefined`, `{ unservable }`,
   * or `{ done: true }` to end the plan early with the results collected
   * so far.
   *
   * When a translation declares `buildRpcPlan`, the plan is what runs —
   * `mapRequest` is not consulted. `mapResponse` receives the step
   * results as an array in step order, always (even for a one-step plan),
   * because a step result may itself be an array and the two shapes must
   * not be confusable.
   *
   * Each step is sent as its own single-object JSON-RPC POST and
   * classified on its own: a step's domain error or capability mismatch
   * ends the item, and a key-level signal (rate limit, sickness, bad
   * config) aborts the attempt so the group retries on the next key from
   * step 1. Plan steps serve canonical reads, so a transport failure is
   * always a safe retry.
   *
   * Only for `transport: "jsonrpc"` (the default); unused for `"http"`.
   */
  buildRpcPlan?(params: readonly unknown[], chain: string): RpcRequestResult
  /**
   * Upstream result → canonical result. Success responses only.
   *
   * For a JSON-RPC translation the argument is the upstream `result` — or,
   * for a `buildRpcPlan` translation, the array of step results in step
   * order. For an HTTP translation it is the parsed JSON body of the REST
   * response — the single body for a one-step plan, or the bodies in step
   * order (an array) for a multi-step plan (`HttpRequestStep[]`).
   *
   * `chain` is the kiseki chain the request was routed for. It is a separate
   * argument because every canonical result schema requires a `chain` field,
   * while the upstream payload often omits it — and when the upstream answer is
   * an empty page there is no payload field to infer it from.
   */
  mapResponse(result: unknown, params: readonly unknown[], chain: string): unknown
  /**
   * Upstream transport. Default "jsonrpc" (rewrite method/params, send via
   * the normal JSON-RPC body). "http" sends one GET per item to a REST
   * endpoint, built by `buildHttpRequest`.
   */
  transport?: "jsonrpc" | "http"
  /**
   * For `transport: "http"` only: canonical params → the GET request(s).
   *
   * Returns the relative path (e.g. `/addresses/{address}/transactions`) and
   * the query parameters, or `undefined` for invalid canonical params (final
   * domain error, exactly like `mapRequest` returning `undefined`).
   *
   * Returns `{ unservable: detail }` when the params are valid canonically but
   * this upstream cannot represent them (e.g. a block-range filter the REST API
   * has no query for). That is NOT an error: the item regroups to another
   * upstream, like a capability mismatch, but scoped to these params — the
   * router records no runtime note for it, so an unfiltered request still
   * reaches this upstream afterwards. `detail` names the offending FIELD,
   * never a value.
   *
   * Returns a list of `HttpRequestStep`s when one GET cannot answer the item:
   * the steps run in order, in one key attempt, and each step is either a
   * fixed descriptor or a function that builds the next GET from the parsed
   * bodies of the steps before it. A step function may itself return
   * `undefined` (final domain error, no fetch for that step) or
   * `{ unservable }` (the whole item regroups).
   *
   * A step function may also return `{ done: true }` to end the plan early:
   * the remaining steps are skipped and `mapResponse` receives the bodies
   * collected so far. That is the paging loop for a translation whose page
   * count is only known after the first page (e.g. a token list): the plan
   * carries one function step per further page up to a provider-chosen cap,
   * each one either fetching the next page or returning `{ done: true }`
   * once the merged pages prove complete. The cap itself is a fail-hard
   * bound — `mapResponse` must still verify completeness and throw when
   * the pages it received do not cover the reported total.
   *
   * Required for `transport: "http"`; unused for `"jsonrpc"`.
   */
  buildHttpRequest?(params: readonly unknown[], chain: string): HttpRequestResult
}

/**
 * A step function returning this ends its plan early: the remaining steps
 * are skipped and `mapResponse` receives the bodies collected so far. See
 * `MethodTranslation.buildHttpRequest`.
 */
export type HttpPlanDone = { done: true }

/** Type guard for the step-completion signal (`HttpPlanDone`). */
export const isHttpPlanDone = (value: unknown): value is HttpPlanDone => {
  if (typeof value !== "object" || value === null) return false
  if (!("done" in value)) return false
  return value.done === true
}

const UNSERVABLE_REQUEST: unique symbol = Symbol("kiseki.unservableRequest")

/**
 * A JSON-RPC translation's `mapRequest` returning this declares the
 * canonical params valid but not representable by this upstream — the
 * JSON-RPC counterpart of an HTTP builder's `{ unservable }`. The item
 * regroups to another upstream instead of failing, and no request is
 * sent. Branded with a symbol so a legitimate upstream params object
 * can never be mistaken for the signal.
 */
export type UnservableRequest = {
  readonly [UNSERVABLE_REQUEST]: true
  readonly unservable: string
}

/** Build the unservable signal for `mapRequest`; `detail` names the params. */
export const unservableRequest = (detail: string): UnservableRequest => ({
  [UNSERVABLE_REQUEST]: true,
  unservable: detail,
})

/** Type guard for the unservable signal (`UnservableRequest`). */
export const isUnservableRequest = (value: unknown): value is UnservableRequest =>
  typeof value === "object" && value !== null && UNSERVABLE_REQUEST in value

/** What an HTTP translation's request builder sends: one GET to this path. */
export type HttpRequestDescriptor = {
  /** Relative path, e.g. `/addresses/0x…/transactions`. */
  path: string
  /** Query parameters; values are URL-encoded by the pool. */
  query?: Record<string, string>
  /**
   * Relative path of the page a browser would show for this request
   * (e.g. `/address/0x…`), used as the `Referer` when the upstream needs a
   * full browser header set. Absent = no `Referer` is sent.
   */
  refererPath?: string
}

/**
 * One step of a sequential-GET plan: either a fixed GET descriptor, or a
 * function that builds the next GET from the parsed bodies of the steps
 * before it (`previousBodies[0]` is the body of step 1, and so on). The
 * function returns the next descriptor — or `undefined` (invalid params:
 * final domain error, no fetch for this step), `{ unservable }` (the whole
 * item regroups, like the top-level builder returning it), or
 * `{ done: true }` (end the plan early; the bodies collected so far are
 * what `mapResponse` receives).
 */
export type HttpRequestStep =
  | HttpRequestDescriptor
  | ((previousBodies: unknown[]) => HttpRequestResult)

/**
 * What an HTTP translation's request builder returns:
 *
 *  - a descriptor → send one GET;
 *  - a list of steps → send the GETs in order, in one key attempt;
 *  - `{ unservable }` → valid params this upstream cannot represent: regroup;
 *  - `undefined` → invalid canonical params: final domain error, no fetch.
 *
 * A step function may additionally return `{ done: true }` (see
 * `HttpPlanDone`); that is only meaningful inside a step list, not as the
 * top-level builder result.
 */
export type HttpRequestResult =
  | HttpRequestDescriptor
  | HttpRequestStep[]
  | { unservable: string }
  | HttpPlanDone
  | undefined

/**
 * A step function returning this ends its RPC plan early: the remaining
 * steps are skipped and `mapResponse` receives the results collected so
 * far. See `MethodTranslation.buildRpcPlan`.
 */
export type RpcPlanDone = { done: true }

/** Type guard for the RPC step-completion signal (`RpcPlanDone`). */
export const isRpcPlanDone = (value: unknown): value is RpcPlanDone => {
  if (typeof value !== "object" || value === null) return false
  if (!("done" in value)) return false
  return value.done === true
}

/** What an RPC plan step sends: one JSON-RPC call to the upstream. */
export type RpcRequestDescriptor = {
  /** Upstream method name, e.g. `debug_traceTransaction`. */
  method: string
  /**
   * The JSON-RPC `params` for this step, verbatim (an array of positional
   * values, or an object with named fields — JSON-RPC 2.0 allows both).
   */
  params: unknown
}

/**
 * One step of a sequential-RPC plan: either a fixed call, or a function
 * that builds the next call from the results of the steps before it
 * (`previousResults[0]` is the `result` of step 1, and so on). The
 * function returns the next call — or `undefined` (invalid params: final
 * domain error, no fetch for this step), `{ unservable }` (the whole
 * item regroups, like the top-level builder returning it), or
 * `{ done: true }` (end the plan early; the results collected so far
 * are what `mapResponse` receives).
 */
export type RpcRequestStep =
  | RpcRequestDescriptor
  | ((previousResults: unknown[]) => RpcRequestResult)

/**
 * What an RPC plan builder returns:
 *
 *  - a call descriptor → send one call;
 *  - a list of steps → send the calls in order, in one key attempt;
 *  - `{ unservable }` → valid params this upstream cannot represent: regroup;
 *  - `undefined` → invalid canonical params: final domain error, no fetch.
 *
 * A step function may additionally return `{ done: true }` (see
 * `RpcPlanDone`); that is only meaningful inside a step list, not as the
 * top-level builder result.
 */
export type RpcRequestResult =
  | RpcRequestDescriptor
  | RpcRequestStep[]
  | { unservable: string }
  | RpcPlanDone
  | undefined

export type NamespaceHooks = {
  /** Empty/absent = package serves no canonical methods. */
  translations?: readonly MethodTranslation[]
}

/* -------------------------------------------------------------------------- */
/* Primitives                                                                  */
/* -------------------------------------------------------------------------- */

/** 20-byte address. Mixed case is allowed: checksum casing is a display detail. */
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/
/** 32-byte hash. */
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/
/** JSON-RPC quantity: `0x` + no leading zeros. */
const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/
/** Any hex payload, verbatim (upstream `valueRaw` — leading zeros preserved). */
const HEX_PAYLOAD = /^0x[0-9a-fA-F]+$/
/** Unsigned integer as a decimal string (uint256-safe). */
const DECIMAL_UINT = /^(?:0|[1-9][0-9]*)$/
/** Decimal string with an optional fraction (prices). */
const DECIMAL_AMOUNT = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/
/** Block reference: a tag or a hex quantity. */
const BLOCK_REF = /^(?:latest|earliest|pending|safe|finalized|0x(?:0|[1-9a-fA-F][0-9a-fA-F]*))$/
/**
 * kiseki chain name (`ethereum`, `arbitrum_one`, …).
 *
 * Provider spellings (`eth`, `bsc`, `avax`, …) are rejected explicitly: a
 * provider alias leaking into a canonical payload is exactly the drift this
 * schema exists to prevent, and the aliases are a small closed set.
 */
const CHAIN_NAME = /^[a-z][a-z0-9._-]*$/
/** Single-word upstream aliases that must never appear as a kiseki chain name. */
const PROVIDER_CHAIN_ALIASES: ReadonlySet<string> = new Set([
  "eth",
  "bnb",
  "avax",
  "matic",
  "arb",
  "op",
  "ftm",
  "sol",
  "somnia",
])
/** ISO-8601 instant with an explicit zone. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

const addressSchema = z.string().regex(HEX_ADDRESS, "expected a 0x-prefixed 20-byte address")
const hashSchema = z.string().regex(HEX_HASH, "expected a 0x-prefixed 32-byte hash")
const quantitySchema = z.string().regex(HEX_QUANTITY, "expected a 0x-prefixed quantity")
const uintSchema = z.string().regex(DECIMAL_UINT, "expected an unsigned decimal string")
const blockRefSchema = z.string().regex(BLOCK_REF, "expected a block tag or a 0x-prefixed quantity")
const chainSchema = z
  .string()
  .regex(CHAIN_NAME, "expected a kiseki chain name")
  .refine(
    (value) => !PROVIDER_CHAIN_ALIASES.has(value),
    "expected a kiseki chain name, not a provider alias",
  )
const instantSchema = z.string().regex(ISO_INSTANT, "expected an ISO-8601 instant with a zone")
const pageSizeSchema = z.number().int().min(1).max(1000)
const nextPageSchema = z.string().min(1).nullable()

/**
 * A token amount: the exact decimal value plus the upstream hex, untouched.
 * Both fields are strings because a uint256 does not fit in a JS number.
 *
 * `value` is the human-readable amount (raw divided by the token decimals),
 * so it may carry a fraction — Ankr, Blockscout and BSCTrace all map it that
 * way (e.g. Blockscout "11956313.78311444"). The exact integer lives in
 * `valueRaw`, which is the hex of the raw upstream value, minimal (leading
 * zeros stripped — see `canonicalValueRaw`).
 */
export const tokenAmountSchema = z.strictObject({
  value: z.string().regex(DECIMAL_AMOUNT, "expected a decimal string"),
  valueRaw: z.string().regex(HEX_PAYLOAD, "expected a 0x-prefixed hex payload"),
})

export type TokenAmount = z.infer<typeof tokenAmountSchema>

/* -------------------------------------------------------------------------- */
/* Canonical ordering + formatting (single source of truth)                    */
/* -------------------------------------------------------------------------- */

/**
 * Ordering rule (LOCKED 2026-12-08, Veliona): every canonical list ordered
 * by block is NEWEST-FIRST — block explorers (Etherscan/BscScan/Blockscout)
 * show the newest first, and the client pages from the most recent activity
 * backwards.
 *
 * Sort key, in order: `blockNumber` descending, then `transactionIndex`
 * descending, then `logIndex` descending, then `index` descending (the
 * intra-transaction index of an internal transaction). Only the fields that
 * exist in the item's shape participate — a transaction has no
 * `transactionIndex`/`logIndex`, a transfer has no `transactionIndex`.
 *
 * Items tied on every participating key keep their upstream relative order
 * (the sort is stable); a missing index field sorts after a present one.
 *
 * Providers MUST sort explicitly in `mapResponse`, never rely on the
 * upstream's native order: Ankr answers transfers oldest-first, Blockscout
 * and BSCTrace answer newest-first, and only an explicit sort makes the
 * three agree.
 *
 * Lists with no block field (`kiseki_getNFTsByOwner` nfts,
 * `kiseki_getAccountBalance` tokens) have nothing to sort by and keep
 * upstream order.
 *
 * Formatting rules (same consistency rule, 2026-12-06):
 *
 *  - Canonical addresses are lowercase (checksum casing is a display detail
 *    and differs per provider: Ankr lowercases, Blockscout checksums).
 *  - Canonical hex quantities are minimal: `0x` + no leading zeros, `0x0`
 *    for zero. This covers `blockNumber`, gas quantities, and
 *    `valueRaw` — BSCTrace pads `valueRaw` to 32 bytes upstream, Ankr and
 *    Blockscout do not, so the padding is stripped here, never copied.
 *    (`data`/`topics` in an `eth_getLogs` log object stay 32-byte
 *    zero-padded, per the measured log shape; no canonical method carries
 *    them.)
 */

/** A canonical address: lowercase, always (checksum casing is not canonical). */
export const canonicalAddress = (value: string): string => value.toLowerCase()

/** A hex string as a canonical hex quantity: minimal, `0x0` for zero. */
export const canonicalHexQuantity = (value: string): string =>
  `0x${BigInt(value).toString(16)}`

/** A `valueRaw` as canonical: minimal hex, never 32-byte padded. */
export const canonicalValueRaw = (value: string): string => canonicalHexQuantity(value)

/** An item of a canonical list ordered by block. */
export type CanonicalBlockOrderedItem = {
  blockNumber: string
  transactionIndex?: number
  logIndex?: number
  /** Intra-transaction index of an internal transaction. */
  index?: number
}

const compareBigIntDesc = (a: bigint, b: bigint): number => (a > b ? -1 : a < b ? 1 : 0)

/** Descending numeric comparison; a missing field sorts after a present one. */
const compareNumberDesc = (a: number | undefined, b: number | undefined): number => {
  const av = a ?? -1
  const bv = b ?? -1
  return av > bv ? -1 : av < bv ? 1 : 0
}

/**
 * Newest-first comparator: `blockNumber` desc, then `transactionIndex` desc,
 * then `logIndex` desc, then `index` desc. Returns 0 on a full tie, so a
 * stable sort keeps the upstream relative order for tied items.
 */
export const compareCanonicalNewestFirst = (
  a: CanonicalBlockOrderedItem,
  b: CanonicalBlockOrderedItem,
): number => {
  const byBlock = compareBigIntDesc(BigInt(a.blockNumber), BigInt(b.blockNumber))
  if (byBlock !== 0) return byBlock
  const byTransaction = compareNumberDesc(a.transactionIndex, b.transactionIndex)
  if (byTransaction !== 0) return byTransaction
  const byLog = compareNumberDesc(a.logIndex, b.logIndex)
  if (byLog !== 0) return byLog
  return compareNumberDesc(a.index, b.index)
}

/** A copy of `items` sorted newest-first (see `compareCanonicalNewestFirst`). */
export const sortCanonicalNewestFirst = <T extends CanonicalBlockOrderedItem>(
  items: readonly T[],
): T[] => [...items].sort(compareCanonicalNewestFirst)

/**
 * Build a canonical token amount from an upstream hex value.
 *
 * Throws on a non-hex input on purpose: providers must validate the upstream
 * payload with their own schema first, and a malformed value is a mapping bug,
 * not a client error (the pool turns a throw into a final domain error).
 * `valueRaw` is normalized to minimal hex (see `canonicalValueRaw`).
 */
export const tokenAmountFromRaw = (valueRaw: string): TokenAmount => ({
  value: BigInt(valueRaw).toString(),
  valueRaw: canonicalValueRaw(valueRaw),
})

/* -------------------------------------------------------------------------- */
/* Canonical methods                                                           */
/* -------------------------------------------------------------------------- */

/** `params` is a JSON-RPC array with exactly one object; `result` is the value. */
const singleObjectParams = <T extends z.ZodType>(shape: T) => z.tuple([shape])

const tokenTransferSchema = z.strictObject({
  transactionHash: hashSchema,
  blockNumber: quantitySchema,
  logIndex: z.number().int().min(0).optional(),
  from: addressSchema,
  to: addressSchema,
  /** Token contract; absent for a native-coin transfer. */
  contract: addressSchema.optional(),
  value: tokenAmountSchema,
  timestamp: instantSchema.optional(),
})

const transactionSchema = z.strictObject({
  hash: hashSchema,
  blockNumber: quantitySchema,
  from: addressSchema,
  /** `null` for a contract-creation transaction. */
  to: addressSchema.nullable(),
  value: tokenAmountSchema,
  // No `nonce`: BSCTrace cannot supply one (its /tx/getAssetTransferByAddress
  // items and tx/getDetail both lack the field, measured 2026-12-06), so a
  // nonce would make the same transaction a different shape per provider.
  // Clients that need a nonce use standard eth_getTransactionByHash.
  timestamp: instantSchema.optional(),
})

const tokenBalanceSchema = z.strictObject({
  contract: addressSchema,
  symbol: z.string().min(1).optional(),
  decimals: z.number().int().min(0).max(255).optional(),
  balance: tokenAmountSchema,
})

const nftSchema = z.strictObject({
  contract: addressSchema,
  /** uint256 token id as a decimal string. */
  tokenId: uintSchema,
  tokenType: z.enum(["ERC721", "ERC1155"]).optional(),
  /** ERC-1155 quantity; absent for ERC-721. */
  balance: uintSchema.optional(),
  name: z.string().min(1).optional(),
  image: z.string().min(1).optional(),
  collection: z.string().min(1).optional(),
})

/**
 * One internal transaction: a value transfer that happens inside a contract
 * call and never appears as a top-level transaction — contract-to-contract
 * calls, contract creation, refunds. The money trail of an exploit usually
 * lives here, not in the top-level transaction list.
 */
const internalTransactionSchema = z.strictObject({
  transactionHash: hashSchema,
  blockNumber: quantitySchema,
  transactionIndex: z.number().int().min(0),
  /** Index of this internal call inside its transaction. */
  index: z.number().int().min(0),
  from: addressSchema,
  /** `null` for a contract-creation internal transaction. */
  to: addressSchema.nullable(),
  /** Contract created by this internal transaction, if any. */
  createdContract: addressSchema.nullable(),
  /** Native-coin value moved, in wei. */
  value: tokenAmountSchema,
  gasLimit: quantitySchema,
  /** "call" | "delegatecall" | "staticcall" | "create" | … (open: new types must not break the schema). */
  type: z.string().min(1),
  success: z.boolean(),
  /** Upstream error message, or `null` on success. */
  error: z.string().nullable(),
  timestamp: instantSchema.optional(),
})

/** One parameter of a decoded contract call. */
const decodedInputParameterSchema = z.strictObject({
  name: z.string().min(1),
  type: z.string().min(1),
  /** Verbatim decoded value: a string, or nested arrays for tuple/array types. */
  value: z.unknown(),
})

/** The decoded form of a transaction's input data, when the target is known. */
const decodedInputSchema = z.strictObject({
  methodCall: z.string().min(1),
  methodId: z.string().min(1),
  parameters: z.array(decodedInputParameterSchema),
})

/** Full detail of one transaction: status, revert reason, decoded input, transfers inside. */
const transactionDetailSchema = z.strictObject({
  hash: hashSchema,
  blockNumber: quantitySchema,
  from: addressSchema,
  /** `null` for a contract-creation transaction. */
  to: addressSchema.nullable(),
  value: tokenAmountSchema,
  // No `nonce` here either — see transactionSchema above.
  timestamp: instantSchema.optional(),
  /** "ok" | "error". */
  status: z.string().min(1),
  /** "success" | "error". */
  result: z.string().min(1),
  /** Revert reason, or `null` on success. */
  revertReason: z.string().nullable(),
  gasPrice: quantitySchema.optional(),
  gasUsed: quantitySchema.optional(),
  gasLimit: quantitySchema.optional(),
  fee: tokenAmountSchema.optional(),
  confirmations: z.number().int().min(0).optional(),
  /** Decoded method name (e.g. "settle"), or `null` when the input is empty. */
  method: z.string().nullable().optional(),
  decodedInput: decodedInputSchema.nullable().optional(),
  tokenTransfers: z.array(tokenTransferSchema),
  /** `true` when the token-transfer list is truncated upstream. */
  tokenTransfersOverflow: z.boolean().optional(),
})

/** Full detail of one block. */
const blockSchema = z.strictObject({
  height: quantitySchema,
  hash: hashSchema,
  parentHash: hashSchema,
  timestamp: instantSchema,
  miner: addressSchema,
  gasUsed: quantitySchema,
  gasLimit: quantitySchema,
  transactionsCount: z.number().int().min(0),
  internalTransactionsCount: z.number().int().min(0),
  withdrawalsCount: z.number().int().min(0),
  size: z.number().int().min(0),
  baseFeePerGas: quantitySchema.optional(),
})

/**
 * The canonical method table. Adding a method here is what makes it part of the
 * public namespace; provider packages then supply a `MethodTranslation` for it.
 */
export const canonicalSchemas = {
  kiseki_getTokenTransfers: {
    params: singleObjectParams(
      z.strictObject({
        address: addressSchema,
        /** Restrict to one token contract. */
        contract: addressSchema.optional(),
        fromBlock: blockRefSchema.optional(),
        toBlock: blockRefSchema.optional(),
        pageSize: pageSizeSchema.optional(),
        nextPage: nextPageSchema.optional(),
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      transfers: z.array(tokenTransferSchema),
      nextPage: nextPageSchema,
    }),
  },

  kiseki_getTransactionsByAddress: {
    params: singleObjectParams(
      z.strictObject({
        address: addressSchema,
        fromBlock: blockRefSchema.optional(),
        toBlock: blockRefSchema.optional(),
        pageSize: pageSizeSchema.optional(),
        nextPage: nextPageSchema.optional(),
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      transactions: z.array(transactionSchema),
      nextPage: nextPageSchema,
    }),
  },

  kiseki_getAccountBalance: {
    params: singleObjectParams(z.strictObject({ address: addressSchema })),
    result: z.strictObject({
      chain: chainSchema,
      address: addressSchema,
      /** Native coin balance. */
      balance: tokenAmountSchema,
      tokens: z.array(tokenBalanceSchema),
    }),
  },

  /**
   * Native-coin balance only, no token list. Added for providers whose native
   * balance is measured but whose token-balance endpoint is not (Blockscout):
   * this method promises only what such a provider can serve, instead of
   * answering `kiseki_getAccountBalance` with an empty — and wrong — token list.
   */
  kiseki_getNativeBalance: {
    params: singleObjectParams(z.strictObject({ address: addressSchema })),
    result: z.strictObject({
      chain: chainSchema,
      address: addressSchema,
      /** Native coin balance. */
      balance: tokenAmountSchema,
    }),
  },

  kiseki_getNFTsByOwner: {
    params: singleObjectParams(
      z.strictObject({
        owner: addressSchema,
        contract: addressSchema.optional(),
        pageSize: pageSizeSchema.optional(),
        nextPage: nextPageSchema.optional(),
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      nfts: z.array(nftSchema),
      nextPage: nextPageSchema,
    }),
  },

  kiseki_getNFTMetadata: {
    params: singleObjectParams(
      z.strictObject({
        contract: addressSchema,
        tokenId: uintSchema,
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      contract: addressSchema,
      tokenId: uintSchema,
      name: z.string().min(1).optional(),
      image: z.string().min(1).optional(),
      collection: z.string().min(1).optional(),
    }),
  },

  kiseki_getTokenPrice: {
    params: singleObjectParams(z.strictObject({ contract: addressSchema })),
    result: z.strictObject({
      chain: chainSchema,
      contract: addressSchema,
      /** USD price as a decimal string (never a float). */
      priceUsd: z.string().regex(DECIMAL_AMOUNT, "expected a decimal string"),
      updatedAt: instantSchema,
    }),
  },

  /**
   * Internal transactions of one address, newest first. Blockscout-only:
   * no other provider in the namespace serves them.
   */
  kiseki_getInternalTransactionsByAddress: {
    params: singleObjectParams(
      z.strictObject({
        address: addressSchema,
        pageSize: pageSizeSchema.optional(),
        nextPage: nextPageSchema.optional(),
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      internalTransactions: z.array(internalTransactionSchema),
      nextPage: nextPageSchema,
    }),
  },

  /**
   * Internal transactions inside one transaction hash. Served from
   * explorer indexes and from node traces (`trace_transaction`,
   * `debug_traceTransaction` with callTracer); the trace routes drop
   * precompile frames and report frame-level success, matching the
   * explorer shape field for field.
   */
  kiseki_getInternalTransactionsByTransaction: {
    params: singleObjectParams(
      z.strictObject({
        transactionHash: hashSchema,
        pageSize: pageSizeSchema.optional(),
        nextPage: nextPageSchema.optional(),
      }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      transactionHash: hashSchema,
      internalTransactions: z.array(internalTransactionSchema),
      nextPage: nextPageSchema,
    }),
  },

  /**
   * Full detail of one transaction. Blockscout-only as a canonical method
   * (Ankr has the same data only in non-canonical form).
   */
  kiseki_getTransactionByHash: {
    params: singleObjectParams(
      z.strictObject({ transactionHash: hashSchema }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      transaction: transactionDetailSchema,
    }),
  },

  /**
   * Full detail of one block, by its number. Blockscout-only as a canonical
   * method (Ankr has the same data only in non-canonical form).
   */
  kiseki_getBlockByNumber: {
    params: singleObjectParams(
      z.strictObject({ blockNumber: quantitySchema }),
    ),
    result: z.strictObject({
      chain: chainSchema,
      block: blockSchema,
    }),
  },

  /**
   * Lightweight activity counts for one address: how many transactions,
   * token transfers, gas used, and blocks validated. A screening call
   * before fetching heavy history pages. Blockscout-only.
   */
  kiseki_getAddressCounters: {
    params: singleObjectParams(z.strictObject({ address: addressSchema })),
    result: z.strictObject({
      chain: chainSchema,
      address: addressSchema,
      /** Counts as decimal strings, verbatim from the upstream. */
      transactionsCount: uintSchema,
      tokenTransfersCount: uintSchema,
      gasUsageCount: uintSchema,
      validationsCount: uintSchema,
    }),
  },

  /**
   * Who created a contract, in which transaction, and at which block.
   * The creation block is the lower bound for a history or log scan of
   * the contract: nothing before it can belong to the contract.
   *
   * The four creation fields are all present or all `null`, never a
   * partial record. All `null` means the upstream has no creation
   * record for the address — an externally owned account, an unused
   * address, and a genesis or predeployed contract all answer that
   * way, so `null` is not proof that the address is not a contract.
   * A provider that finds a creator but cannot complete the record
   * fails the call instead of answering the part it has.
   *
   * No proxy or implementation fields: not every provider that serves
   * creation data can supply them, and a field that is `null` for
   * "unknown" on one provider and `null` for "not a proxy" on another
   * would make the same contract a different shape per provider.
   */
  kiseki_getContractCreation: {
    params: singleObjectParams(z.strictObject({ address: addressSchema })),
    result: z
      .strictObject({
        chain: chainSchema,
        address: addressSchema,
        /** The account or contract that created this contract. */
        creator: addressSchema.nullable(),
        creationTransactionHash: hashSchema.nullable(),
        /** Block of the creation transaction, as a hex quantity. */
        blockNumber: quantitySchema.nullable(),
        timestamp: instantSchema.nullable(),
      })
      .refine(
        (value) => {
          const present = [
            value.creator,
            value.creationTransactionHash,
            value.blockNumber,
            value.timestamp,
          ].filter((field) => field !== null).length
          return present === 0 || present === 4
        },
        "creation fields must be all present or all null",
      ),
  },
} as const

export type CanonicalMethod = keyof typeof canonicalSchemas

/** Every canonical method name, in declaration order. */
export const CANONICAL_METHODS = Object.keys(canonicalSchemas) as CanonicalMethod[]

export type CanonicalParamsOf<M extends CanonicalMethod> =
  z.infer<(typeof canonicalSchemas)[M]["params"]>[0]
export type CanonicalResultOf<M extends CanonicalMethod> = z.infer<
  (typeof canonicalSchemas)[M]["result"]
>

/** Is `method` a canonical `kiseki_*` method this contract defines? */
export const isCanonicalMethod = (method: string): method is CanonicalMethod =>
  Object.hasOwn(canonicalSchemas, method)

/**
 * Validate a canonical params ARRAY (the JSON-RPC `params`). Returns `undefined`
 * when the params are invalid — exactly what `mapRequest` must return then.
 */
export const parseCanonicalParams = <M extends CanonicalMethod>(
  method: M,
  params: readonly unknown[],
): CanonicalParamsOf<M> | undefined => {
  const parsed = canonicalSchemas[method].params.safeParse(params)
  if (!parsed.success) return undefined
  return parsed.data[0] as CanonicalParamsOf<M>
}

/** Validate a canonical result. Returns `undefined` when the shape is wrong. */
export const parseCanonicalResult = <M extends CanonicalMethod>(
  method: M,
  result: unknown,
): CanonicalResultOf<M> | undefined => {
  const parsed = canonicalSchemas[method].result.safeParse(result)
  return parsed.success ? (parsed.data as CanonicalResultOf<M>) : undefined
}

/* -------------------------------------------------------------------------- */
/* Proxy-authored errors                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Canonical params could not be mapped (client error). `detail` may name the
 * offending FIELD — never a value, and never a token.
 */
export const invalidCanonicalParams = (method: string, detail?: string): JsonRpcError => ({
  code: ERROR_INVALID_PARAMS,
  message: "invalid params",
  data: detail === undefined ? { method } : { method, detail },
})

/**
 * The package mapped a real answer into something that is not the canonical
 * shape (or threw). That is a package bug, not the client's fault, but it is
 * final: retrying another upstream cannot fix a mapping function.
 */
export const canonicalMappingFailed = (method: string): JsonRpcError => ({
  code: ERROR_INTERNAL,
  message: "canonical response mapping failed",
  data: { method },
})

/**
 * A translation can raise a domain error that is NOT a mapping bug: the
 * upstream answered, but the requested thing does not exist there. The pool
 * surfaces the carried error verbatim instead of `canonicalMappingFailed`,
 * so a client can tell a missing datum apart from a broken mapper.
 *
 * Follows the `HttpPlanDone` precedent: the pool recognizes the error by a
 * type guard (`isCanonicalDomainError`), not by a provider name.
 */
export class CanonicalDomainError extends Error {
  readonly error: JsonRpcError
  constructor(error: JsonRpcError) {
    super(error.message)
    this.name = "CanonicalDomainError"
    this.error = error
  }
}

export const isCanonicalDomainError = (value: unknown): value is CanonicalDomainError =>
  value instanceof Error &&
  value.name === "CanonicalDomainError" &&
  "error" in value &&
  typeof (value as { error: unknown }).error === "object" &&
  (value as { error: unknown }).error !== null &&
  typeof ((value as { error: { code?: unknown } }).error).code === "number" &&
  typeof ((value as { error: { message?: unknown } }).error).message === "string"

/** Reason code for a token with no price entry at a provider. */
export const PRICE_NOT_AVAILABLE_REASON = "price_not_available"

/**
 * `kiseki_getTokenPrice` rule (locked 8 Dec 2026): a token with no price
 * entry at a provider fails with the SAME error across providers — code
 * -32603 with data {reason: "price_not_available", contract, chain} —
 * never a silently wrong price, and never a price from another chain.
 * `contract` must be the canonical (lowercase) address.
 *
 * Coverage behind the rule: Blockscout does not serve `getTokenPrice` at
 * all. BSCTrace is BSC-only and prices by symbol, so its index may omit
 * the BSC entry for a token — USDT, measured 6 Dec 2026: the index
 * returned Ethereum + JuChain entries and no BSC entry for
 * 0x55d398326f99059fF775485246999027B3197955, while Ankr answered
 * $0.9855. Ankr uses its own multichain pricing service.
 */
export const priceNotAvailable = (contract: string, chain: string): JsonRpcError => ({
  code: ERROR_INTERNAL,
  message: "token price not available",
  data: { reason: PRICE_NOT_AVAILABLE_REASON, contract, chain },
})

/**
 * Canonical params are valid but no remaining upstream can serve them with
 * these parameters (e.g. every candidate regrouped them away as unservable).
 * That is a proxy-side dead end, not the client's fault — but it is final:
 * retrying cannot make an unrepresentable parameter representable.
 */
export const unservableParams = (method: string, detail?: string): JsonRpcError => ({
  code: ERROR_INTERNAL,
  message: "params cannot be served by this provider",
  data: detail === undefined ? { method } : { method, detail },
})

/**
 * A translation declared a transport this engine cannot send (`"http"`).
 *
 * `capability()` already refuses to advertise such a method, so the router never
 * routes it here; this is the belt-and-braces answer that keeps a mis-built
 * adapter from posting a JSON-RPC envelope to a REST endpoint.
 */
export const canonicalTransportUnsupported = (method: string): JsonRpcError => ({
  code: ERROR_INTERNAL,
  message: "canonical transport not implemented",
  data: { method },
})

/* -------------------------------------------------------------------------- */
/* Capability coverage                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Which canonical names a provider instance covers, derived from its config
 * method patterns and its translation table (never hardcoded globally).
 *
 * A canonical method is covered only when the upstream method it translates to
 * is itself covered by the configured patterns — that is what makes coverage
 * per (provider × plan): a lower plan simply lists fewer translations, or the
 * operator narrows `methods:`.
 *
 * Both transports count: a "http" translation is advertised like a "jsonrpc"
 * one now that the engine can send GETs.
 */
export const coveredCanonicalMethods = (
  methods: readonly string[],
  translations: readonly MethodTranslation[],
): string[] => {
  const covered: string[] = []
  for (const translation of translations) {
    if (!methods.some((pattern) => matchesMethodPattern(pattern, translation.upstream))) continue
    if (methods.some((pattern) => matchesMethodPattern(pattern, translation.canonical))) continue
    if (covered.includes(translation.canonical)) continue
    covered.push(translation.canonical)
  }
  return covered
}
