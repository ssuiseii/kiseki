/**
 * Canonical namespace — ported verbatim from the old Bun repo
 * (`packages/upstream-bsctrace/src/index.ts`), with imports re-pointed at
 * `@kiseki/engine`. Comments keep their original provenance notes; the code
 * and the provider's real error strings are unchanged.
 */

import {
  CanonicalDomainError,
  canonicalAddress,
  canonicalHexQuantity,
  parseCanonicalParams,
  priceNotAvailable,
  sortCanonicalNewestFirst,
  type HttpRequestResult,
  type HttpRequestStep,
  type MethodTranslation,
} from "@kiseki/engine"
import { z } from "zod"

/* Chain                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The only kiseki chain this host serves. A chain with no entry makes
 * `buildHttpRequest` return `undefined` — invalid params, never a guess.
 * The host has no chain segment in the path: it only ever serves BSC.
 */
const BSCTRACE_CHAIN = "bsc"

/* -------------------------------------------------------------------------- */
/* Upstream payload validation                                                 */
/* -------------------------------------------------------------------------- */

/*
 * Response schemas for the BSCTrace payloads this package maps. They are
 * deliberately permissive about fields the canonical shape drops (BSCTrace
 * items carry `from_meta`, `gasPrice`, `price`, …) and strict about the
 * ones it keeps, so a shape change surfaces as a mapping failure instead
 * of a silently wrong number.
 *
 * BSCTrace values arrive mixed: hex strings (`getAssetTransferByAddress`),
 * decimal strings (`getBalance`, `vin.value`), JSON ints (`getDetail`,
 * `getReceipt`) and JSON numbers (`getPrice`). Every quantity is converted
 * with BigInt, never copied as a JS number.
 */

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte address")
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected a 32-byte hash")
/** Any hex payload, verbatim (upstream values keep their leading zeros). */
const hexPayload = z.string().regex(/^0x[0-9a-fA-F]+$/, "expected a 0x-prefixed hex payload")
const decimalString = z.string().regex(/^(?:0|[1-9][0-9]*)$/, "expected a decimal string")
const isoInstant = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
    "expected an ISO-8601 instant with a zone",
  )

/** The zero address: BSCTrace's marker for "no recipient" (contract creation). */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

/** JSON integer → hex quantity. */
const hexFromInt = (value: number): string => `0x${value.toString(16)}`

/** Hex payload → canonical hex quantity (leading zeros stripped). */
const hexNormalize = (value: string): string => `0x${BigInt(value).toString(16)}`

/** Unix seconds → ISO-8601 instant with a zone. */
const isoFromUnix = (value: number): string => new Date(value * 1000).toISOString()

/**
 * Build a canonical token amount from a raw integer + decimals.
 *
 * `value` is the human-readable amount (raw divided by the decimals) and
 * `valueRaw` is the hex of the raw integer — the same scale Blockscout and
 * Ankr use for balances and token transfers, so the same canonical method
 * returns the same scale whichever provider served it. `valueRaw` is always
 * minimal hex: BSCTrace pads hex values to 32 bytes upstream and the
 * padding is stripped here (namespace.ts), never copied into the answer.
 */
const amountFromBigInt = (raw: bigint, decimals: number, valueRaw: string) => {
  const divisor = 10n ** BigInt(decimals)
  const whole = raw / divisor
  const fraction = raw % divisor
  const value =
    fraction === 0n
      ? whole.toString()
      : `${whole}.${fraction.toString().padStart(decimals, "0").replace(/0+$/, "")}`
  return { value, valueRaw }
}

/** Decimal-string raw value + decimals → canonical amount. */
const amountFromUpstream = (rawDecimal: string, decimals: number) => {
  const raw = BigInt(rawDecimal)
  return amountFromBigInt(raw, decimals, `0x${raw.toString(16)}`)
}

/** Hex raw value + decimals → canonical amount, `valueRaw` minimal hex. */
const amountFromHex = (rawHex: string, decimals: number) =>
  amountFromBigInt(BigInt(rawHex), decimals, canonicalHexQuantity(rawHex))

/**
 * A JSON number as a full decimal string, never in exponent notation.
 *
 * The canonical `DECIMAL_AMOUNT` schema rejects exponents, and `String(n)`
 * emits them for small prices (e.g. `1.0647081726249e-10`), so the exponent
 * is expanded by shifting the decimal point over the mantissa digits.
 * Throws on a non-finite or negative input: that is a mapping failure, not
 * a price.
 */
export const decimalStringFromNumber = (value: number): string => {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("price is not a finite non-negative number")
  }
  const text = String(value)
  if (!/[eE]/.test(text)) return normalizeDecimal(text)
  const [mantissa, exponentText] = text.split(/[eE]/) as [string, string]
  const exponent = Number.parseInt(exponentText, 10)
  const [intPart, fracPart = ""] = mantissa.split(".") as [string, string?]
  const digits = `${intPart}${fracPart}`
  const point = intPart.length + exponent
  let expanded: string
  if (point <= 0) {
    expanded = `0.${"0".repeat(-point)}${digits}`
  } else if (point >= digits.length) {
    expanded = `${digits}${"0".repeat(point - digits.length)}`
  } else {
    expanded = `${digits.slice(0, point)}.${digits.slice(point)}`
  }
  return normalizeDecimal(expanded)
}

/** Strip leading zeros from the integer part and trailing zeros from the fraction. */
const normalizeDecimal = (text: string): string => {
  const [intPart, fracPart] = text.split(".") as [string, string?]
  const intNormalized = intPart.replace(/^0+(?=\d)/, "")
  if (fracPart === undefined) return intNormalized
  const fracNormalized = fracPart.replace(/0+$/, "")
  return fracNormalized === "" ? intNormalized : `${intNormalized}.${fracNormalized}`
}

/**
 * A `totalCount` group count: a hex string (`"0x939"` → 2361) or `""` for an
 * empty group (measured: the dead address answers `totalCount: ""` with
 * zero details). Anything else is a shape change → throw.
 */
const countFromTotalCount = (value: string): number => {
  if (value === "") return 0
  if (!/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("totalCount is not a hex string")
  return Number.parseInt(value.slice(2), 16)
}

/**
 * The `data` field of a BSCTrace success envelope. `undefined` when the
 * envelope carries no `data` at all; the caller decides what an absent
 * `data` means for its method (an empty list, or a mapping failure).
 */
const envelopeData = (body: unknown): unknown => {
  const parsed = z.object({ data: z.unknown().optional() }).safeParse(body)
  if (!parsed.success) throw new Error("unexpected bsctrace envelope")
  return parsed.data.data
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/* --- list endpoints (`tx/getAssetTransferByAddress`) ----------------------- */

const assetTransferItemSchema = z.object({
  hash,
  blockNum: hexPayload,
  blockTimeStamp: z.number().int(),
  from: address,
  to: address,
  value: hexPayload,
  // `amount` is NOT mapped (measured 0x0 while `value` is the amount); the
  // item's own `decimal` scales `value` to the human-readable canonical value.
  decimal: decimalString,
  contractAddress: address,
  logIndex: z.number().int().min(0).optional(),
})

const transactionItemSchema = z.object({
  hash,
  blockNum: hexPayload,
  blockTimeStamp: z.number().int(),
  from: address,
  to: address,
  value: hexPayload,
})

const listDataSchema = z.object({
  total: z.number().int().min(0),
  list: z.array(z.unknown()),
  total_num: z.number().int().min(0),
  pageNum: z.number().int().min(0).optional(),
})

/**
 * Parse a list body: an empty success (`data` null, `{}`, or absent) is an
 * empty page, never an error; anything else must match the list shape.
 */
const parseListBody = <T>(body: unknown, itemSchema: z.ZodType<T>) => {
  const data = envelopeData(body)
  if (data === undefined || data === null || (isRecord(data) && Object.keys(data).length === 0)) {
    return { total: 0, list: [] as T[], total_num: 0 }
  }
  const parsed = listDataSchema.parse(data)
  return { total: parsed.total, list: z.array(itemSchema).parse(parsed.list), total_num: parsed.total_num }
}

/* --- `token/getBalance` ---------------------------------------------------- */

const balanceDataSchema = decimalString

/* --- `token/getTokensByAddress` -------------------------------------------- */

const erc20DetailSchema = z.object({
  tokenAddress: address,
  tokenBalance: hexPayload,
  tokenName: z.string().optional(),
  tokenSymbol: z.string().optional(),
  tokenDecimals: hexPayload.optional(),
})

const nftDetailSchema = z.object({
  tokenAddress: address,
  tokenIdNum: hexPayload,
  tokenName: z.string().optional(),
})

const tokenGroupSchema = <T extends z.ZodType>(detail: T) =>
  z.object({ details: z.array(detail), totalCount: z.string() })

const tokensDataSchema = z.object({
  erc20: tokenGroupSchema(erc20DetailSchema),
  erc721: tokenGroupSchema(nftDetailSchema),
  erc1155: tokenGroupSchema(nftDetailSchema),
})

type TokensData = z.infer<typeof tokensDataSchema>

const emptyTokensData = (): TokensData => ({
  erc20: { details: [], totalCount: "0x0" },
  erc721: { details: [], totalCount: "0x0" },
  erc1155: { details: [], totalCount: "0x0" },
})

/** Parse a `getTokensByAddress` body; an empty success is three empty groups. */
const parseTokensBody = (body: unknown): TokensData => {
  const data = envelopeData(body)
  if (data === undefined || data === null || (isRecord(data) && Object.keys(data).length === 0)) {
    return emptyTokensData()
  }
  return tokensDataSchema.parse(data)
}

/**
 * Fail hard when a group the answer uses is truncated upstream: fewer
 * details than `totalCount` means the list is incomplete, and returning it
 * as complete would be a wrong answer. Throws → final domain error.
 */
const assertGroupComplete = (
  group: { details: readonly unknown[]; totalCount: string },
  label: string,
): void => {
  if (group.details.length < countFromTotalCount(group.totalCount)) {
    throw new Error(`bsctrace ${label} group is truncated upstream`)
  }
}

/* --- `token/getTokenMeta` + `token/getPrice` -------------------------------- */

const tokenMetaSymbolSchema = z.object({
  data: z.object({ symbol: z.string().min(1) }).nullable(),
})

/** The symbol step 1 returned, or `undefined` when it returned none. */
const symbolFromMetaBody = (body: unknown): string | undefined => {
  const parsed = tokenMetaSymbolSchema.safeParse(body)
  if (!parsed.success) return undefined
  return parsed.data.data?.symbol
}

const priceEntrySchema = z.object({
  platform: z
    .object({ token_address: address.nullable().optional() })
    .nullable()
    .optional(),
  quote: z
    .object({ USD: z.object({ price: z.number().nullable() }).optional() })
    .optional(),
  last_updated: z.string().optional(),
})

const priceDataSchema = z.array(priceEntrySchema)

/* --- `tx/getDetail` + `tx/getReceipt` --------------------------------------- */

const detailTransferItemSchema = z.object({
  from: address,
  to: address,
  token: address,
  value: decimalString,
  decimal: z.number().int().min(0).max(255),
})

const transactionDetailDataSchema = z.object({
  hash,
  blockNumber: z.number().int().min(0),
  blockTimeStamp: z.number().int().optional(),
  vin: z.object({ address, value: decimalString }),
  // `vout` is present with a null address on a contract-creation transaction.
  vout: z.object({ address: address.nullable().optional() }).optional(),
  tokenTransfers: z.array(detailTransferItemSchema),
})

const receiptDataSchema = z.object({
  status: z.boolean(),
  gasUsed: z.number().int().min(0).optional(),
})

/* --- `contract/getContractCreation` ---------------------------------------- */

/**
 * The creation record of one address. A contract answers
 * `{creator: {address, txn}}`; an address with no creation record
 * (externally owned account, unused address) answers an empty
 * `data: {}` with `code: 0` — measured 2026-12-12. The record carries
 * no block or timestamp; those come from `tx/getDetail` for `txn`.
 */
const contractCreationDataSchema = z.object({
  creator: z
    .object({
      address,
      txn: hash,
    })
    .optional(),
})

type ContractCreation = { creator: string; transactionHash: string }

/**
 * The creation record in a `getContractCreation` body, or `null` when
 * the upstream has none for the address. Throws on a body that is
 * neither shape, so a shape change fails the item instead of
 * answering a wrong `null`.
 */
const contractCreationFromBody = (body: unknown): ContractCreation | null => {
  const data = envelopeData(body)
  if (data === undefined || data === null) {
    throw new Error("bsctrace answered an empty success for getContractCreation")
  }
  const parsed = contractCreationDataSchema.parse(data)
  if (parsed.creator === undefined) return null
  return { creator: parsed.creator.address, transactionHash: parsed.creator.txn }
}

/** Parse a single-object body: an empty success is a mapping failure, never data. */
const parseObjectBody = <T>(body: unknown, dataSchema: z.ZodType<T>): T => {
  const data = envelopeData(body)
  if (data === undefined || data === null) {
    throw new Error("bsctrace answered an empty success for a single-object method")
  }
  return dataSchema.parse(data)
}

/* -------------------------------------------------------------------------- */
/* Pagination                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * BSCTrace lists take a page number and a page size (default 50, max 500
 * measured). The canonical `nextPage` encodes the next page number plus its
 * endpoint identity, base64url JSON like Blockscout's cursor — a cursor for
 * another endpoint must never be sent to this one.
 */
const BSCTRACE_DEFAULT_PAGE_SIZE = 50
const BSCTRACE_MAX_PAGE_SIZE = 500

/**
 * The asset-transfer lists serve only the newest 500 items of a history
 * (measured 2026-12-14 on both the external and the ERC-20 list: a page
 * crossing item 500 answers short, a page starting past it answers empty
 * with a success code, while `total_num` still reports the full count).
 * A page starting at or past item 500 is therefore unservable here and
 * regroups instead of fetching an empty page that would read as the end
 * of the history.
 */
const BSCTRACE_LIST_WINDOW = 500

const pageStartsPastWindow = (page: number, pageSize: number): boolean =>
  (page - 1) * pageSize >= BSCTRACE_LIST_WINDOW

/**
 * An empty page while `total_num` says items remain at this page's offset
 * contradicts the upstream's own count. Answering it would present a
 * truncated history as complete, so the mapping fails instead.
 */
const assertPageNotEmptyWhileTotalRemains = (
  listLength: number,
  page: number,
  pageSize: number,
  totalNum: number,
): void => {
  if (listLength === 0 && (page - 1) * pageSize < totalNum) {
    throw new Error("bsctrace answered an empty page while its total says items remain")
  }
}

const encodeCursor = (endpoint: string, page: number): string =>
  Buffer.from(JSON.stringify({ ns: "bsctrace", endpoint, page }), "utf8").toString("base64url")

/**
 * What a canonical `nextPage` means here: a page of this provider's
 * listing, a cursor another provider issued (valid params this upstream
 * cannot continue — the item regroups to the issuer), or neither
 * (invalid params). Cursors issued before the `ns` field existed carry
 * no namespace; the legacy shape `{ endpoint, page }` is this provider's,
 * while a legacy `{ endpoint, cursor }` object is another provider's
 * keyset cursor.
 */
type CursorPage =
  | { kind: "page"; page: number }
  | { kind: "foreign" }
  | { kind: "invalid" }

const decodeCursor = (nextPage: string, endpoint: string): CursorPage => {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(nextPage, "base64url").toString("utf8"))
  } catch {
    return { kind: "invalid" }
  }
  if (!isRecord(parsed)) return { kind: "invalid" }
  const ns = parsed["ns"]
  if (typeof ns === "string" && ns !== "bsctrace") return { kind: "foreign" }
  if (ns === undefined && "cursor" in parsed) return { kind: "foreign" }
  if (parsed["endpoint"] !== endpoint) return { kind: "invalid" }
  const page = parsed["page"]
  if (typeof page !== "number" || !Number.isInteger(page) || page < 1) return { kind: "invalid" }
  return { kind: "page", page }
}

/**
 * Resolve the page for a list request: no `nextPage` → page 1; an own
 * cursor → its page; a foreign cursor → regroup; anything else →
 * invalid params, no fetch.
 */
const pageFromCursor = (
  nextPage: string | null | undefined,
  endpoint: string,
): CursorPage => {
  if (nextPage === undefined || nextPage === null) return { kind: "page", page: 1 }
  return decodeCursor(nextPage, endpoint)
}

/** `nextPage` is non-null exactly while another page exists (`total_num` is the real count). */
const nextPageFor = (endpoint: string, page: number, pageSize: number, totalNum: number): string | null =>
  page * pageSize < totalNum ? encodeCursor(endpoint, page + 1) : null

/* -------------------------------------------------------------------------- */
/* Canonical namespace                                                         */
/* -------------------------------------------------------------------------- */

const isBsc = (chain: string): boolean => chain === BSCTRACE_CHAIN

/** Reject a page size BSCTrace cannot serve in one GET — never clamp it. */
const pageSizeGuard = (pageSize: number | undefined): boolean =>
  pageSize === undefined || pageSize <= BSCTRACE_MAX_PAGE_SIZE

/* --- `getAccountBalance` token paging (2026-12-08, completeness rule) --- */

/**
 * `getTokensByAddress` page size for the balance chase: `"0x64"` (100) is
 * the only size measured working on this endpoint (2026-12-06).
 * `pageSize=0x3e8` (1000) is rejected upstream (`-32000` param err), and
 * the 500 max was measured on a different endpoint
 * (`tx/getAssetTransferByAddress`) — limits differ per endpoint, so it is
 * NOT assumed here. The chase below therefore pages at 100.
 */
const BSCTRACE_TOKENS_PAGE_SIZE_HEX = "0x64"

/**
 * Maximum token pages chased for one `getAccountBalance` item: 100 pages
 * at 100 tokens = 10,000 tokens in principle — but the upstream ignores
 * the `page` parameter entirely (measured 12 Dec 2026: pages 1, 2 and 3
 * byte-identical), so in practice the merged set never grows past the
 * first 100 tokens and the effective service limit is 100 ERC-20
 * tokens, not 10,000. A wallet past that still fails hard in
 * `mapResponse` (`assertGroupComplete`) instead of answering partial;
 * the chase just costs up to 100 identical upstream calls before it
 * fails. Stopping early when a page repeats the previous one would
 * cut that cost to 2 calls without changing the answer, but that
 * early abort is a separate decision and is not implemented here.
 */
const BSCTRACE_BALANCE_MAX_TOKEN_PAGES = 100

type Erc20Detail = z.infer<typeof erc20DetailSchema>

/**
 * Merge `getTokensByAddress` pages into one ERC-20 set. Pages are
 * disjoint by construction on a working pager (page N holds items
 * (N-1)*pageSize..N*pageSize-1) — but this upstream ignores the `page`
 * parameter, so page 2 repeats page 1 exactly (measured 12 Dec 2026:
 * pages 1-3 byte-identical, merged set stays at 100 contracts). The
 * dedupe by lowercase contract address therefore does real work here:
 * it keeps the merged set at the true 100 instead of triple-counting.
 * The reported total is the largest `totalCount` seen across pages
 * (it is identical on every page — 2,367 for the rich fixture wallet
 * — the max only guards against tokens arriving between fetches).
 */
const mergeErc20Pages = (
  bodies: readonly unknown[],
): { details: Erc20Detail[]; totalCount: string } => {
  const details: Erc20Detail[] = []
  const seen = new Set<string>()
  let maxTotal = 0
  for (const body of bodies) {
    const tokens = parseTokensBody(body)
    const total = countFromTotalCount(tokens.erc20.totalCount)
    if (total > maxTotal) maxTotal = total
    for (const detail of tokens.erc20.details) {
      const key = detail.tokenAddress.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      details.push(detail)
    }
  }
  return { details, totalCount: `0x${maxTotal.toString(16)}` }
}

/**
 * The paging step for `getAccountBalance`: `previousBodies[0]` is the
 * native balance, the rest are token pages in fetch order. While the merged
 * ERC-20 set is short of the reported total, fetch the next page (page as
 * a decimal string, pageSize as the hex string — the upstream ignores
 * `page`, so later pages repeat page 1 and the merged set stalls at
 * 100 while the total stays 2,367 for the rich fixture wallet; the
 * chase then runs to the 100-page cap and fails hard); once it covers
 * the total, end the plan with `{ done: true }` (namespace.ts
 * `HttpPlanDone`) so no further page is fetched. The first page is
 * sent without a `page` param, exactly as measured; later pages carry
 * `page`.
 */
const nextTokensPage =
  (address: string) =>
  (previousBodies: unknown[]): HttpRequestResult => {
    const tokenBodies = previousBodies.slice(1)
    const merged = mergeErc20Pages(tokenBodies)
    if (merged.details.length >= countFromTotalCount(merged.totalCount)) {
      return { done: true }
    }
    return {
      path: "/token/getTokensByAddress",
      query: {
        address,
        page: String(tokenBodies.length + 1),
        pageSize: BSCTRACE_TOKENS_PAGE_SIZE_HEX,
      },
    }
  }

const zeroAddressToNull = (value: string): string | null =>
  value.toLowerCase() === ZERO_ADDRESS ? null : canonicalAddress(value)

export const BSCTRACE_TRANSLATIONS: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getTransactionsByAddress",
    upstream: "bsctrace_getTransactionsByAddress",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTransactionsByAddress", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // BSCTrace has no block-range query: a filtered request regroups to
      // Ankr instead of being fetched (and silently widened) here.
      if (parsed.fromBlock !== undefined || parsed.toBlock !== undefined) {
        return { unservable: "fromBlock/toBlock" }
      }
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      const cursorPage = pageFromCursor(parsed.nextPage, "transactions")
      if (cursorPage.kind === "foreign") return { unservable: "nextPage" }
      if (cursorPage.kind === "invalid") return undefined
      const page = cursorPage.page
      const pageSize = parsed.pageSize ?? BSCTRACE_DEFAULT_PAGE_SIZE
      if (pageStartsPastWindow(page, pageSize)) {
        return { unservable: "nextPage beyond the 500-item list window" }
      }
      return {
        path: "/tx/getAssetTransferByAddress",
        query: {
          address: parsed.address,
          type: "external",
          page: String(page),
          pageSize: String(pageSize),
        },
      }
    },
    mapResponse: (result, params, chain) => {
      const parsed = parseListBody(result, transactionItemSchema)
      const canonicalParams = parseCanonicalParams("kiseki_getTransactionsByAddress", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      const cursorPage = pageFromCursor(canonicalParams.nextPage, "transactions")
      if (cursorPage.kind !== "page") throw new Error("missing canonical params")
      const page = cursorPage.page
      const pageSize = canonicalParams.pageSize ?? BSCTRACE_DEFAULT_PAGE_SIZE
      assertPageNotEmptyWhileTotalRemains(parsed.list.length, page, pageSize, parsed.total_num)

      return {
        chain,
        // Sorted explicitly newest-first even though BSCTrace already
        // answers that way: the canonical order must not depend on it.
        transactions: sortCanonicalNewestFirst(
          parsed.list.map((transaction) => ({
            hash: transaction.hash,
            blockNumber: hexNormalize(transaction.blockNum),
            from: canonicalAddress(transaction.from),
            to: zeroAddressToNull(transaction.to),
            // Native-coin value in wei, raw units (decimals 0, like Blockscout).
            value: amountFromHex(transaction.value, 0),
            timestamp: isoFromUnix(transaction.blockTimeStamp),
          })),
        ),
        nextPage: nextPageFor("transactions", page, pageSize, parsed.total_num),
      }
    },
  },

  {
    canonical: "kiseki_getTokenTransfers",
    upstream: "bsctrace_getTokenTransfers",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTokenTransfers", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // BSCTrace has no block-range query and no contract filter: a filtered
      // request regroups to Ankr instead of being fetched here.
      if (parsed.fromBlock !== undefined || parsed.toBlock !== undefined) {
        return { unservable: "fromBlock/toBlock" }
      }
      if (parsed.contract !== undefined) {
        return { unservable: "contract" }
      }
      if (!pageSizeGuard(parsed.pageSize)) return undefined
      const cursorPage = pageFromCursor(parsed.nextPage, "token-transfers")
      if (cursorPage.kind === "foreign") return { unservable: "nextPage" }
      if (cursorPage.kind === "invalid") return undefined
      const page = cursorPage.page
      const pageSize = parsed.pageSize ?? BSCTRACE_DEFAULT_PAGE_SIZE
      if (pageStartsPastWindow(page, pageSize)) {
        return { unservable: "nextPage beyond the 500-item list window" }
      }
      return {
        path: "/tx/getAssetTransferByAddress",
        // One token type per GET, and the canonical method has no type
        // parameter: ERC-20 is the type this translation serves. Only the
        // 6 `type` values that work upstream are ever sent; this one sends
        // "20". ERC-721 and ERC-1155 transfers are not silently folded in.
        query: {
          address: parsed.address,
          type: "20",
          page: String(page),
          pageSize: String(pageSize),
        },
      }
    },
    mapResponse: (result, params, chain) => {
      const parsed = parseListBody(result, assetTransferItemSchema)
      const canonicalParams = parseCanonicalParams("kiseki_getTokenTransfers", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      const cursorPage = pageFromCursor(canonicalParams.nextPage, "token-transfers")
      if (cursorPage.kind !== "page") throw new Error("missing canonical params")
      const page = cursorPage.page
      const pageSize = canonicalParams.pageSize ?? BSCTRACE_DEFAULT_PAGE_SIZE
      assertPageNotEmptyWhileTotalRemains(parsed.list.length, page, pageSize, parsed.total_num)

      return {
        chain,
        transfers: sortCanonicalNewestFirst(
          parsed.list.map((transfer) => ({
            transactionHash: transfer.hash,
            blockNumber: hexNormalize(transfer.blockNum),
            ...(transfer.logIndex === undefined ? {} : { logIndex: transfer.logIndex }),
            from: canonicalAddress(transfer.from),
            to: canonicalAddress(transfer.to),
            contract: canonicalAddress(transfer.contractAddress),
            // The transfer amount is `value`, not `amount`: measured, `value`
            // is exactly the transferred amount (cross-checked against the
            // receipt log) while `amount` is 0x0. Human-readable, scaled by
            // the item's own `decimal`, like Blockscout's transfer mapping.
            value: amountFromHex(transfer.value, Number.parseInt(transfer.decimal, 10)),
            timestamp: isoFromUnix(transfer.blockTimeStamp),
          })),
        ),
        nextPage: nextPageFor("token-transfers", page, pageSize, parsed.total_num),
      }
    },
  },

  {
    canonical: "kiseki_getNativeBalance",
    upstream: "bsctrace_getNativeBalance",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getNativeBalance", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      return {
        path: "/token/getBalance",
        query: { address: parsed.address },
      }
    },
    mapResponse: (result, params, chain) => {
      const raw = parseObjectBody(result, balanceDataSchema)
      const canonicalParams = parseCanonicalParams("kiseki_getNativeBalance", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")

      return {
        chain,
        address: canonicalAddress(canonicalParams.address),
        // Native coin: 18 decimals, human-readable value + hex raw.
        balance: amountFromUpstream(raw, 18),
      }
    },
  },

  {
    canonical: "kiseki_getAccountBalance",
    upstream: "bsctrace_getAccountBalance",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getAccountBalance", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // The native balance and the token list: the token list carries no
      // native balance, and the balance carries no token list, so neither
      // GET alone answers the item. The token list is chased page by page
      // (2026-12-08, completeness rule): one function step per further page
      // up to `BSCTRACE_BALANCE_MAX_TOKEN_PAGES`, each either fetching the
      // next page or ending the plan with `{ done: true }` once the merged
      // pages cover the reported total. The array is typed explicitly: the
      // inferred union would add `pageSize?: undefined` to the first query,
      // which `Record<string, string>` rejects.
      const steps: HttpRequestStep[] = [
        { path: "/token/getBalance", query: { address: parsed.address } },
        {
          path: "/token/getTokensByAddress",
          query: { address: parsed.address, pageSize: BSCTRACE_TOKENS_PAGE_SIZE_HEX },
        },
        ...Array.from(
          { length: BSCTRACE_BALANCE_MAX_TOKEN_PAGES - 1 },
          () => nextTokensPage(parsed.address),
        ),
      ]
      return steps
    },
    mapResponse: (result, params, chain) => {
      if (!Array.isArray(result) || result.length < 2) {
        throw new Error("expected at least two step bodies for getAccountBalance")
      }
      const raw = parseObjectBody(result[0], balanceDataSchema)
      // Bodies after the first are token pages in fetch order; merging them
      // (dedupe by contract, largest reported total) is what makes the
      // answer complete. A wallet past the page cap still fails below.
      const tokens = mergeErc20Pages(result.slice(1))
      const canonicalParams = parseCanonicalParams("kiseki_getAccountBalance", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      // Only the ERC-20 group is part of this answer; a truncated ERC-20
      // group fails the item instead of returning a list that looks complete.
      assertGroupComplete(tokens, "erc20")

      return {
        chain,
        address: canonicalAddress(canonicalParams.address),
        balance: amountFromUpstream(raw, 18),
        tokens: tokens.details.map((token) => {
          const decimals =
            token.tokenDecimals === undefined
              ? 0
              : Number.parseInt(token.tokenDecimals.slice(2), 16)
          return {
            contract: canonicalAddress(token.tokenAddress),
            ...(token.tokenSymbol === undefined || token.tokenSymbol === ""
              ? {}
              : { symbol: token.tokenSymbol }),
            ...(token.tokenDecimals === undefined ? {} : { decimals }),
            balance: amountFromHex(token.tokenBalance, decimals),
          }
        }),
      }
    },
  },

  {
    canonical: "kiseki_getTokenPrice",
    upstream: "bsctrace_getTokenPrice",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTokenPrice", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // Two chained GETs: contract → symbol first, then symbol → price.
      // The second GET is built from the first step's body.
      return [
        { path: "/token/getTokenMeta", query: { address: parsed.contract } },
        (previousBodies: unknown[]) => {
          // A non-token address answers 200 with `data: null`: there is no
          // symbol to price, so the item fails here with no second fetch.
          const symbol = symbolFromMetaBody(previousBodies[0])
          if (symbol === undefined) return undefined
          return {
            path: "/token/getPrice",
            query: { symbol, data: "total" },
          }
        },
      ]
    },
    mapResponse: (result, params, chain) => {
      if (!Array.isArray(result) || result.length !== 2) {
        throw new Error("expected two step bodies for getTokenPrice")
      }
      const canonicalParams = parseCanonicalParams("kiseki_getTokenPrice", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      const data = envelopeData(result[1])
      // No price data at all is the same as no entry for this contract:
      // the token has no price in this provider's index.
      if (data === undefined || data === null) {
        throw new CanonicalDomainError(
          priceNotAvailable(canonicalAddress(canonicalParams.contract), chain),
        )
      }
      const entries = priceDataSchema.parse(data)
      // `getPrice` answers cross-chain by symbol: only the entry whose
      // `platform.token_address` is the requested contract is the BSC price.
      // A price on another chain is never used to answer a BSC token, and a
      // missing BSC entry fails the item instead of answering with it.
      // The failure is the distinguishable `price_not_available` domain
      // error (namespace.ts), identical across providers.
      const contract = canonicalParams.contract.toLowerCase()
      const entry = entries.find(
        (candidate) =>
          candidate.platform?.token_address?.toLowerCase() === contract &&
          typeof candidate.quote?.USD?.price === "number",
      )
      if (entry === undefined) {
        throw new CanonicalDomainError(
          priceNotAvailable(canonicalAddress(canonicalParams.contract), chain),
        )
      }
      const price = entry.quote?.USD?.price
      if (typeof price !== "number" || !Number.isFinite(price)) {
        throw new CanonicalDomainError(
          priceNotAvailable(canonicalAddress(canonicalParams.contract), chain),
        )
      }
      if (entry.last_updated === undefined || !isoInstant.safeParse(entry.last_updated).success) {
        throw new Error("bsctrace price entry has no usable updatedAt")
      }

      return {
        chain,
        contract: canonicalAddress(canonicalParams.contract),
        // The JSON number is expanded to a full decimal string: the canonical
        // schema rejects exponent notation, so `String(n)` is never used raw.
        priceUsd: decimalStringFromNumber(price),
        updatedAt: entry.last_updated,
      }
    },
  },

  {
    canonical: "kiseki_getTransactionByHash",
    upstream: "bsctrace_getTransactionByHash",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTransactionByHash", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // Two independent GETs, both keyed by the hash: the detail and the receipt.
      return [
        { path: "/tx/getDetail", query: { hash: parsed.transactionHash } },
        { path: "/tx/getReceipt", query: { hash: parsed.transactionHash } },
      ]
    },
    mapResponse: (result, _params, chain) => {
      if (!Array.isArray(result) || result.length !== 2) {
        throw new Error("expected two step bodies for getTransactionByHash")
      }
      const detail = parseObjectBody(result[0], transactionDetailDataSchema)
      const receipt = parseObjectBody(result[1], receiptDataSchema)

      return {
        chain,
        transaction: {
          hash: detail.hash,
          blockNumber: hexFromInt(detail.blockNumber),
          from: canonicalAddress(detail.vin.address),
          to:
            detail.vout?.address === undefined || detail.vout?.address === null
              ? null
              : canonicalAddress(detail.vout.address),
          // `vin.value` is a decimal string; decimals 0 (raw units).
          value: amountFromUpstream(detail.vin.value, 0),
          ...(detail.blockTimeStamp === undefined
            ? {}
            : { timestamp: isoFromUnix(detail.blockTimeStamp) }),
          status: receipt.status ? "ok" : "error",
          result: receipt.status ? "success" : "error",
          revertReason: null,
          ...(receipt.gasUsed === undefined
            ? {}
            : { gasUsed: hexFromInt(receipt.gasUsed) }),
          // The transfers inside carry no hash/blockNumber/logIndex: those
          // come from the enclosing detail. Their values are decimal strings,
          // scaled by each item's own `decimal`. Sorted like the standalone
          // list (same block, no logIndex → stable upstream order).
          tokenTransfers: sortCanonicalNewestFirst(
            detail.tokenTransfers.map((transfer) => ({
              transactionHash: detail.hash,
              blockNumber: hexFromInt(detail.blockNumber),
              from: canonicalAddress(transfer.from),
              to: canonicalAddress(transfer.to),
              contract: canonicalAddress(transfer.token),
              value: amountFromUpstream(transfer.value, transfer.decimal),
            })),
          ),
        },
      }
    },
  },

  {
    canonical: "kiseki_getContractCreation",
    upstream: "bsctrace_getContractCreation",
    transport: "http",
    buildHttpRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getContractCreation", params)
      if (parsed === undefined) return undefined
      if (!isBsc(chain)) return undefined
      // Two GETs when a creation record exists: the creation record
      // names the creator and the creation transaction, and the
      // transaction detail supplies its block and timestamp, so one
      // canonical call returns the complete record. With no creation
      // record the plan ends after the first GET. A malformed first
      // body also ends the plan here, so `mapResponse` fails the item
      // as a mapping failure instead of the step builder reporting
      // the client's params as invalid.
      return [
        {
          path: "/contract/getContractCreation",
          query: { address: parsed.address },
        },
        (previousBodies: unknown[]) => {
          let creation: ContractCreation | null
          try {
            creation = contractCreationFromBody(previousBodies[0])
          } catch {
            return { done: true }
          }
          if (creation === null) return { done: true }
          return {
            path: "/tx/getDetail",
            query: { hash: creation.transactionHash },
          }
        },
      ]
    },
    mapResponse: (result, params, chain) => {
      if (!Array.isArray(result) || result.length < 1 || result.length > 2) {
        throw new Error("expected one or two step bodies for getContractCreation")
      }
      const creation = contractCreationFromBody(result[0])
      const canonicalParams = parseCanonicalParams("kiseki_getContractCreation", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      const address = canonicalAddress(canonicalParams.address)
      if (creation === null) {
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
      if (result.length !== 2) {
        throw new Error("bsctrace answered a partial contract creation record")
      }
      const detail = parseObjectBody(result[1], transactionDetailDataSchema)
      if (detail.hash.toLowerCase() !== creation.transactionHash.toLowerCase()) {
        throw new Error("bsctrace creation transaction detail does not match the creation hash")
      }
      if (detail.blockTimeStamp === undefined) {
        throw new Error("bsctrace creation transaction detail has no timestamp")
      }
      return {
        chain,
        address,
        creator: canonicalAddress(creation.creator),
        creationTransactionHash: creation.transactionHash.toLowerCase(),
        blockNumber: hexFromInt(detail.blockNumber),
        timestamp: isoFromUnix(detail.blockTimeStamp),
      }
    },
  },
]

/* -------------------------------------------------------------------------- */
