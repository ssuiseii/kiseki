/**
 * Canonical namespace — ported verbatim from the old Bun repo
 * (`packages/upstream-ankr/src/index.ts`), with imports re-pointed at
 * `@kiseki/engine`. The code and the provider's real error strings are
 * unchanged.
 */

import {
  CanonicalDomainError,
  canonicalAddress,
  canonicalHexQuantity,
  parseCanonicalParams,
  priceNotAvailable,
  sortCanonicalNewestFirst,
  unservableRequest,
  type MethodTranslation,
} from "@kiseki/engine"
import { z } from "zod"

/* Chain aliases                                                               */
/* -------------------------------------------------------------------------- */

/**
 * kiseki chain name → Ankr `blockchain` value (verified against the
 * docs and the live endpoint).
 *
 * Note `ethereum → "eth"`: Ankr's `eth` means Ethereum mainnet, and a canonical
 * payload never carries a provider alias (namespace.ts rejects `eth` as a chain
 * name), so this is the single place the two vocabularies meet.
 *
 * A chain with no entry makes `mapRequest` return `undefined` — invalid params,
 * never a guess.
 */
export const ANKR_CHAIN_ALIASES: Readonly<Record<string, string>> = {
  // Mainnets
  ethereum: "eth",
  arbitrum: "arbitrum",
  "arbitrum-one": "arbitrum",
  avalanche: "avalanche",
  base: "base",
  bsc: "bsc",
  "bnb-smart-chain": "bsc",
  fantom: "fantom",
  flare: "flare",
  gnosis: "gnosis",
  linea: "linea",
  optimism: "optimism",
  polygon: "polygon",
  scroll: "scroll",
  "somnia-mainnet": "somnia_mainnet",
  taiko: "taiko",
  telos: "telos",
  xlayer: "xlayer",
  // Testnets
  "avalanche-fuji": "avalanche_fuji",
  "base-sepolia": "base_sepolia",
  sepolia: "eth_sepolia",
  "optimism-sepolia": "optimism_sepolia",
  "polygon-amoy": "polygon_amoy",
}

/* -------------------------------------------------------------------------- */
/* Upstream payload validation                                                 */
/* -------------------------------------------------------------------------- */

/*
 * Response schemas for the Ankr payloads this package maps. They are deliberately
 * permissive about fields the canonical shape drops (Ankr adds `thumbnail`,
 * `syncStatus`, `direction`, …) and strict about the ones it keeps, so a shape
 * change surfaces as a mapping failure instead of a silently wrong number.
 *
 * `valueRawInteger` is a DECIMAL string (not hex) — see `amountFromUpstream`.
 */

/**
 * Ankr lower-cases addresses. Validated here (rather than trusted) so a payload
 * change becomes a mapping failure instead of an address the canonical schema
 * silently rejects later.
 */
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected a 20-byte address")
const decimalString = z.string().regex(/^(?:0|[1-9][0-9]*)$/)
const hexQuantity = z.string().regex(/^0x[0-9a-fA-F]+$/)

/**
 * Build a canonical token amount from Ankr's `valueRawInteger` + `tokenDecimals`.
 *
 * Two normalisations, both verified against live data:
 *
 *  1. `valueRawInteger` is decimal, while the canonical `valueRaw` is hex.
 *  2. Ankr's own `value`/`balance` field is NOT always consistent with
 *     `valueRawInteger` (a live ERC-20 transfer reported `value` 10× smaller
 *     than its raw integer). The canonical value is therefore derived from the
 *     raw integer and decimals, which is self-consistent by construction.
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

/** Unix seconds → ISO-8601 instant with a zone (canonical `timestamp`). */
const instantFromUnixSeconds = (seconds: number): string =>
  new Date(seconds * 1000).toISOString()

const transferSchema = z.object({
  fromAddress: address,
  toAddress: address,
  contractAddress: address.optional(),
  valueRawInteger: decimalString,
  tokenDecimals: z.number().int().min(0).max(255),
  transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  blockHeight: z.number().int().min(0),
  logIndex: z.number().int().min(0).optional(),
  timestamp: z.number().int().min(0).optional(),
})

const transfersResultSchema = z.object({
  transfers: z.array(transferSchema),
  nextPageToken: z.string().optional(),
})

const transactionSchema = z.object({
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  blockNumber: hexQuantity,
  from: address,
  to: address.nullable().optional(),
  value: hexQuantity,
  nonce: hexQuantity.optional(),
  timestamp: hexQuantity.optional(),
})

const transactionsResultSchema = z.object({
  transactions: z.array(transactionSchema),
  nextPageToken: z.string().optional(),
})

const assetSchema = z.object({
  contractAddress: address,
  tokenSymbol: z.string().optional(),
  tokenDecimals: z.number().int().min(0).max(255),
  tokenType: z.string(),
  balanceRawInteger: decimalString,
})

const balanceResultSchema = z.object({
  assets: z.array(assetSchema),
  /**
   * Pagination + completeness: Ankr echoes `nextPageToken` while another
   * page exists, and reports the total asset count — as
   * `totalNumberOfAssets` in the current docs, and as `totalCount` in the
   * live 2026-11-22 fixture this suite is built on. Both are parsed so the
   * completeness check below works against either field name.
   */
  nextPageToken: z.string().optional(),
  totalNumberOfAssets: z.number().int().min(0).optional(),
  totalCount: z.number().int().min(0).optional(),
})

type AnkrBalancePage = z.infer<typeof balanceResultSchema>

/**
 * `ankr_getAccountBalance` page size: Ankr's documented max, 10,000 assets.
 * That is also the ceiling of this translation: a wallet holding more than
 * 10,000 assets fails hard (further pages are reported, never silently
 * dropped) instead of answering a complete list, because the translation
 * is a single call and cannot chase `nextPageToken`. Chasing further
 * pages would need a pool-level pagination hook, which is a separate
 * design job and deliberately not built here.
 */
const ANKR_BALANCE_PAGE_SIZE = 10_000

/**
 * Merge `ankr_getAccountBalance` pages into one asset list, failing hard
 * when completeness cannot be proven — the locked rule (2026-12-08):
 * provably complete or fail hard, never a silent partial.
 *
 * A page that is not the last must carry a `nextPageToken`; the last page
 * must not. A total count, when the response carries one, must equal the
 * merged asset count. A throw here becomes the existing -32603 path
 * (pool.ts `mapResponse`), so the item fails instead of answering partial.
 *
 * In production `mapResponse` below passes a single page: the pool's
 * JSON-RPC path sends one call per item and has no fetch loop, so a second
 * page is unreachable from this translation. That is safe only because the
 * request asks for the largest page (10,000 assets): a wallet holding more
 * than that gets a fail-hard instead of a partial list. A true multi-page
 * chase would need a pool-level pagination hook, which is deliberately not
 * added here — see the comment on `mapResponse`.
 */
export const mergeAnkrBalancePages = (
  pages: readonly AnkrBalancePage[],
): AnkrBalancePage["assets"] => {
  if (pages.length === 0) throw new Error("ankr getAccountBalance answered no pages")
  const merged: AnkrBalancePage["assets"] = []
  pages.forEach((page, index) => {
    const isLast = index === pages.length - 1
    const hasNext = page.nextPageToken !== undefined && page.nextPageToken !== ""
    if (!isLast && !hasNext) {
      throw new Error("ankr getAccountBalance page is missing its nextPageToken")
    }
    if (isLast && hasNext) {
      throw new Error(
        "ankr getAccountBalance has further pages this single-call translation cannot follow",
      )
    }
    merged.push(...page.assets)
  })
  const total = pages[0]!.totalNumberOfAssets ?? pages[0]!.totalCount
  if (total !== undefined && merged.length !== total) {
    throw new Error(
      `ankr getAccountBalance asset count mismatch: got ${merged.length}, expected ${total}`,
    )
  }
  return merged
}

/** The zero address Ankr uses for a chain's native coin. */
const NATIVE_PLACEHOLDER = "0x0000000000000000000000000000000000000000"

const nftAssetSchema = z.object({
  contractAddress: address,
  tokenId: decimalString,
  contractType: z.string().optional(),
  name: z.string().optional(),
  imageUrl: z.string().optional(),
  collectionName: z.string().optional(),
})

const nftsResultSchema = z.object({
  assets: z.array(nftAssetSchema),
  nextPageToken: z.string().optional(),
})

const nftMetadataResultSchema = z.object({
  metadata: z.object({
    blockchain: z.string(),
    contractAddress: address,
    tokenId: decimalString,
    contractType: z.string().optional(),
    collectionName: z.string().optional(),
  }),
  attributes: z
    .object({
      name: z.string().optional(),
      imageUrl: z.string().optional(),
    })
    .optional(),
})

const tokenPriceResultSchema = z.object({
  usdPrice: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/, "expected a decimal price"),
  blockchain: z.string(),
  contractAddress: address.optional(),
  syncStatus: z.object({ timestamp: z.number().int().min(0) }).optional(),
})

/** Ankr pads an empty `name`/`imageUrl` with `""`; the canonical schema rejects it. */
const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value

/* -------------------------------------------------------------------------- */
/* Canonical namespace                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Resolve the Ankr `blockchain` for a kiseki chain, or `undefined` when the chain
 * is not served. Every `mapRequest` starts here: an unknown chain is invalid
 * params, never a guess.
 */
const blockchainFor = (chain: string): string | undefined => ANKR_CHAIN_ALIASES[chain]

/**
 * `ankr_getNFTsByOwner` caps `pageSize` at 50 (docs nft-methods: "default=10,
 * max=50"), which is BELOW the canonical maximum of 1000. Verified live
 * 2026-11-22: `pageSize: 50` succeeds, `51` is rejected with
 * `-32602 "pageSize 51 can't be greater than 50"`.
 *
 * The other four paged methods have no such ceiling under the canonical max —
 * `ankr_getTokenTransfers` and `ankr_getTransactionsByAddress` were probed with
 * `pageSize: 1001` and accepted it — so only this method needs the guard.
 */
const ANKR_NFT_MAX_PAGE_SIZE = 50

/**
 * Translate a canonical block reference (`latest`, `0x…`, `safe`, …) into what
 * Ankr accepts for `fromBlock`/`toBlock`: hex, decimal, `"earliest"`, `"latest"`.
 *
 * `pending`/`safe`/`finalized` have no Ankr equivalent. Dropping them would
 * silently widen the query, so they are rejected (invalid params) instead.
 */
const blockBound = (value: string | undefined): string | undefined | null => {
  if (value === undefined) return undefined
  if (value === "latest" || value === "earliest") return value
  if (/^0x[0-9a-fA-F]+$/.test(value)) return value
  return null // pending | safe | finalized → not representable upstream
}

/**
 * Ankr Advanced API takes `params` as a single OBJECT with named fields
 * (`{ blockchain, address, … }`), not the positional array of the node API —
 * verified against the docs (advanced-api/{token,query,nft}-methods) and the
 * live endpoint. `mapRequest` therefore returns the object itself; the pool
 * sends it as the JSON-RPC `params` verbatim (namespace.ts: the upstream side
 * is free-form, the canonical side stays the client's array).
 *
 * Note the endpoint ALSO tolerates an array today (the Go server unmarshals the
 * first element). That is server behaviour, not the documented contract — do
 * not rely on it.
 */
/**
 * The canonical `nextPage` wraps Ankr's `pageToken` in a namespaced
 * envelope so every provider can tell its own cursors from another
 * provider's: a foreign cursor is valid params this upstream cannot
 * continue, and the item regroups to the issuer instead of sending the
 * foreign string upstream as a page token. A `nextPage` that is not an
 * envelope is a token issued before the envelope existed and is sent
 * verbatim.
 */
const encodeCursor = (token: string): string =>
  Buffer.from(JSON.stringify({ ns: "ankr", token }), "utf8").toString("base64url")

type CursorToken =
  | { kind: "token"; token: string }
  | { kind: "foreign" }
  | { kind: "invalid" }

const decodeCursor = (nextPage: string): CursorToken => {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(nextPage, "base64url").toString("utf8"))
  } catch {
    return { kind: "token", token: nextPage }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "token", token: nextPage }
  }
  const record = parsed as Record<string, unknown>
  const ns = record["ns"]
  if (typeof ns === "string" && ns !== "ankr") return { kind: "foreign" }
  if (ns === undefined && "endpoint" in record) return { kind: "foreign" }
  if (ns !== "ankr") return { kind: "token", token: nextPage }
  const token = record["token"]
  if (typeof token !== "string" || token === "") return { kind: "invalid" }
  return { kind: "token", token }
}

/** Wrap an upstream page token for the canonical result, or `null` at the end. */
const nextPageFor = (token: string | undefined): string | null =>
  token === undefined || token === "" ? null : encodeCursor(token)

export const ANKR_TRANSLATIONS: readonly MethodTranslation[] = [
  {
    canonical: "kiseki_getTokenTransfers",
    upstream: "ankr_getTokenTransfers",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTokenTransfers", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      const fromBlock = blockBound(parsed.fromBlock)
      const toBlock = blockBound(parsed.toBlock)
      if (fromBlock === null || toBlock === null) return undefined

      // ankr_getTokenTransfers has no contract filter parameter: its
      // documented params are address, blockchain, block/timestamp
      // bounds, and paging. Sending a contractAddress field is silently
      // ignored upstream, which would return transfers of every token
      // as if the filter had applied. Declare the filtered request
      // unservable so it regroups instead of answering wrongly.
      //
      // Future work, if contract-filtered transfers are ever needed on
      // chains only this provider serves: serve them by over-fetching
      // upstream pages (pageSize up to 10000, descOrder for newest
      // first), filtering to the contract, and continuing until the
      // canonical page fills or the upstream is exhausted, with a
      // cursor carrying the upstream page token plus the offset inside
      // that page. That needs multi-fetch support in the pool; a
      // single-shot mapResponse filter would return short or empty
      // pages that still claim a next page.
      if (parsed.contract !== undefined) return unservableRequest("contract")

      const cursor =
        parsed.nextPage === undefined || parsed.nextPage === null
          ? undefined
          : decodeCursor(parsed.nextPage)
      if (cursor?.kind === "foreign") return unservableRequest("nextPage")
      if (cursor?.kind === "invalid") return undefined

      return {
        blockchain,
        // Ankr accepts a string or an array; a single address is the common case.
        address: parsed.address,
        ...(fromBlock === undefined ? {} : { fromBlock }),
        ...(toBlock === undefined ? {} : { toBlock }),
        // Ankr's ceiling (10000) is above the canonical max (1000): no guard.
        ...(parsed.pageSize === undefined ? {} : { pageSize: parsed.pageSize }),
        // The canonical cursor wraps Ankr's pageToken in a namespaced envelope.
        ...(cursor === undefined ? {} : { pageToken: cursor.token }),
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = transfersResultSchema.parse(result)

      return {
        chain,
        // Ankr answers transfers oldest-first: sort explicitly newest-first
        // (namespace.ts) so the client never sees the upstream's order.
        transfers: sortCanonicalNewestFirst(
          parsed.transfers.map((transfer) => ({
            transactionHash: transfer.transactionHash,
            blockNumber: canonicalHexQuantity(`0x${transfer.blockHeight.toString(16)}`),
            ...(transfer.logIndex === undefined ? {} : { logIndex: transfer.logIndex }),
            from: canonicalAddress(transfer.fromAddress),
            to: canonicalAddress(transfer.toAddress),
            ...(transfer.contractAddress === undefined
              ? {}
              : { contract: canonicalAddress(transfer.contractAddress) }),
            value: amountFromUpstream(transfer.valueRawInteger, transfer.tokenDecimals),
            ...(transfer.timestamp === undefined
              ? {}
              : { timestamp: instantFromUnixSeconds(transfer.timestamp) }),
          })),
        ),
        nextPage: nextPageFor(parsed.nextPageToken),
      }
    },
  },

  {
    canonical: "kiseki_getTransactionsByAddress",
    upstream: "ankr_getTransactionsByAddress",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTransactionsByAddress", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      const fromBlock = blockBound(parsed.fromBlock)
      const toBlock = blockBound(parsed.toBlock)
      if (fromBlock === null || toBlock === null) return undefined

      const cursor =
        parsed.nextPage === undefined || parsed.nextPage === null
          ? undefined
          : decodeCursor(parsed.nextPage)
      if (cursor?.kind === "foreign") return unservableRequest("nextPage")
      if (cursor?.kind === "invalid") return undefined

      return {
        blockchain,
        address: parsed.address,
        // Canonical results are newest-first, so the upstream order is pinned.
        descOrder: true,
        ...(fromBlock === undefined ? {} : { fromBlock }),
        ...(toBlock === undefined ? {} : { toBlock }),
        // Ankr's ceiling is above the canonical max (1000): no guard needed.
        ...(parsed.pageSize === undefined ? {} : { pageSize: parsed.pageSize }),
        ...(cursor === undefined ? {} : { pageToken: cursor.token }),
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = transactionsResultSchema.parse(result)

      return {
        chain,
        // Sorted explicitly newest-first even though `descOrder: true` is
        // requested upstream: the canonical order must not depend on the
        // upstream honouring the request parameter.
        transactions: sortCanonicalNewestFirst(
          parsed.transactions.map((transaction) => ({
            hash: transaction.hash,
            blockNumber: canonicalHexQuantity(transaction.blockNumber),
            from: canonicalAddress(transaction.from),
            to:
              transaction.to === undefined || transaction.to === null
                ? null
                : canonicalAddress(transaction.to),
            value: amountFromUpstream(BigInt(transaction.value).toString(), 0),
            // No `nonce` in the canonical shape (see namespace.ts).
            ...(transaction.timestamp === undefined
              ? {}
              : {
                  timestamp: instantFromUnixSeconds(Number.parseInt(transaction.timestamp, 16)),
                }),
          })),
        ),
        nextPage: nextPageFor(parsed.nextPageToken),
      }
    },
  },

  {
    canonical: "kiseki_getAccountBalance",
    upstream: "ankr_getAccountBalance",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getAccountBalance", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      return {
        // Ankr supports a multichain array; kiseki routes per chain, so one value.
        blockchain,
        walletAddress: parsed.address,
        // Deviation from the verbatim port (2026-12-08, completeness rule):
        // `onlyWhitelisted` defaults to true upstream, restricting the
        // answer to CoinGecko-listed tokens — the likely main cause of the
        // E2E 2026-12-06 gap (Ankr answered 34 tokens against thousands
        // held). `false` asks for the full ERC-20 inventory. `pageSize` is
        // the documented max so the answer is complete in one call for any
        // realistic wallet (700 credits per page call).
        onlyWhitelisted: false,
        pageSize: ANKR_BALANCE_PAGE_SIZE,
      }
    },
    mapResponse: (result, params, chain) => {
      // Deviation from the verbatim port (2026-12-08, completeness rule):
      // the single page this translation receives is merged through
      // `mergeAnkrBalancePages`, which fails hard when Ankr reports further
      // pages or a total that does not match the assets received. A true
      // multi-page chase cannot live here: the pool's JSON-RPC path sends
      // one call per item and `mapResponse` has no fetch access, so chasing
      // would need a pool-level pagination hook. With `pageSize` 10000 that
      // hook is unreachable in practice; the fail-hard covers the edge.
      const assets = mergeAnkrBalancePages([balanceResultSchema.parse(result)])
      const canonicalParams = parseCanonicalParams("kiseki_getAccountBalance", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")

      const native = assets.find(
        (asset) => asset.tokenType === "NATIVE" || asset.contractAddress === NATIVE_PLACEHOLDER,
      )
      const tokens = assets
        .filter((asset) => asset !== native)
        .map((asset) => ({
          contract: canonicalAddress(asset.contractAddress),
          ...(nonEmpty(asset.tokenSymbol) === undefined
            ? {}
            : { symbol: asset.tokenSymbol }),
          decimals: asset.tokenDecimals,
          balance: amountFromUpstream(asset.balanceRawInteger, asset.tokenDecimals),
        }))

      return {
        chain,
        address: canonicalAddress(canonicalParams.address),
        // A chain where Ankr reports no native row is a zero balance, not an error.
        balance:
          native === undefined
            ? { value: "0", valueRaw: "0x0" }
            : amountFromUpstream(native.balanceRawInteger, native.tokenDecimals),
        tokens,
      }
    },
  },

  {
    canonical: "kiseki_getNFTsByOwner",
    upstream: "ankr_getNFTsByOwner",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getNFTsByOwner", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      // Reject rather than clamp: silently trimming the request would
      // misrepresent what the client asked for, and the doomed upstream call
      // would still burn 700 credits (invalid params is final, with no fetch).
      if (parsed.pageSize !== undefined && parsed.pageSize > ANKR_NFT_MAX_PAGE_SIZE) {
        return undefined
      }

      const cursor =
        parsed.nextPage === undefined || parsed.nextPage === null
          ? undefined
          : decodeCursor(parsed.nextPage)
      if (cursor?.kind === "foreign") return unservableRequest("nextPage")
      if (cursor?.kind === "invalid") return undefined

      return {
        blockchain,
        walletAddress: parsed.owner,
        // `filter` must be an ARRAY of { contract: tokenIds } maps — a bare
        // object is rejected with -32602 (verified live).
        ...(parsed.contract === undefined ? {} : { filter: [{ [parsed.contract]: [] }] }),
        ...(parsed.pageSize === undefined ? {} : { pageSize: parsed.pageSize }),
        ...(cursor === undefined ? {} : { pageToken: cursor.token }),
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = nftsResultSchema.parse(result)

      return {
        chain,
        // No sort here: an NFT has no block field, so the canonical order
        // rule has nothing to sort by and the list keeps upstream order.
        nfts: parsed.assets.map((asset) => ({
          contract: canonicalAddress(asset.contractAddress),
          tokenId: asset.tokenId,
          ...(asset.contractType === "ERC721" || asset.contractType === "ERC1155"
            ? { tokenType: asset.contractType }
            : {}),
          ...(nonEmpty(asset.name) === undefined ? {} : { name: asset.name }),
          ...(nonEmpty(asset.imageUrl) === undefined ? {} : { image: asset.imageUrl }),
          ...(nonEmpty(asset.collectionName) === undefined
            ? {}
            : { collection: asset.collectionName }),
        })),
        nextPage: nextPageFor(parsed.nextPageToken),
      }
    },
  },

  {
    canonical: "kiseki_getNFTMetadata",
    upstream: "ankr_getNFTMetadata",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getNFTMetadata", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      return {
        blockchain,
        contractAddress: parsed.contract,
        tokenId: parsed.tokenId,
      }
    },
    mapResponse: (result, _params, chain) => {
      const parsed = nftMetadataResultSchema.parse(result)
      const { metadata, attributes } = parsed

      return {
        chain,
        contract: canonicalAddress(metadata.contractAddress),
        tokenId: metadata.tokenId,
        ...(nonEmpty(attributes?.name) === undefined ? {} : { name: attributes?.name }),
        ...(nonEmpty(attributes?.imageUrl) === undefined
          ? {}
          : { image: attributes?.imageUrl }),
        ...(nonEmpty(metadata.collectionName) === undefined
          ? {}
          : { collection: metadata.collectionName }),
      }
    },
  },

  {
    canonical: "kiseki_getTokenPrice",
    upstream: "ankr_getTokenPrice",
    mapRequest: (params, chain) => {
      const parsed = parseCanonicalParams("kiseki_getTokenPrice", params)
      if (parsed === undefined) return undefined
      const blockchain = blockchainFor(chain)
      if (blockchain === undefined) return undefined

      return { blockchain, contractAddress: parsed.contract }
    },
    mapResponse: (result, params, chain) => {
      const canonicalParams = parseCanonicalParams("kiseki_getTokenPrice", params)
      if (canonicalParams === undefined) throw new Error("missing canonical params")
      // A result that does not parse as a price result is a token with no
      // usable price at this provider — the distinguishable
      // `price_not_available` domain error (namespace.ts), identical across
      // providers, not a generic mapping failure.
      const safe = tokenPriceResultSchema.safeParse(result)
      if (!safe.success) {
        throw new CanonicalDomainError(
          priceNotAvailable(canonicalAddress(canonicalParams.contract), chain),
        )
      }
      const parsed = safe.data
      // `updatedAt` is required by the canonical schema; without a sync timestamp
      // the price has no provenance and must not be reported as if it had.
      // This is a price-without-provenance case, not a missing price, so it
      // stays a generic mapping failure.
      const timestamp = parsed.syncStatus?.timestamp
      if (timestamp === undefined) throw new Error("missing syncStatus.timestamp")

      return {
        chain,
        contract: canonicalAddress(canonicalParams.contract),
        priceUsd: parsed.usdPrice,
        updatedAt: instantFromUnixSeconds(timestamp),
      }
    },
  },
]

/* -------------------------------------------------------------------------- */
