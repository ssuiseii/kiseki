/**
 * BSCTrace conformance: every translation in `BSCTRACE_TRANSLATIONS` is run
 * through the testkit's `checkTranslation` — `buildHttpRequest` must build
 * the right REST path(s) and `mapResponse` must produce a result that
 * validates against the canonical schema. Fixtures are copied verbatim from
 * the old repo's `packages/upstream-bsctrace/test/bsctrace.test.ts` (live
 * responses, 2026-12-06; mapped fields only, per that file's header
 * comment).
 *
 * The negative guard this suite exists for: `kiseki_getNFTsByOwner` must
 * NOT be in the table. BSCTrace's `tokenIdNum` is a per-contract count, not
 * a tokenId (proven 2026-12-06: Ellery "1" via BSCTrace vs correct "16"
 * via Ankr), so serving it would fabricate tokenIds.
 */

import { describe, expect, test } from "vitest"
import { CanonicalDomainError, createPoolAdapter, type ProviderInstanceConfig } from "@kiseki/engine"
import {
  assertTranslationAbsent,
  checkTranslation,
  checkTranslationRejects,
  makeTestDeps,
  smokeAdapter,
} from "@kiseki/testkit"
import { BSCTRACE_TRANSLATIONS } from "../src/translate.js"
import { BSCTRACE_COSTS } from "../src/costs.js"
import { matchBsctraceCapability } from "../src/errors.js"

const VALIDATOR = "0x502aecfe253e6aa0e8d2a06e12438ffed0fe16a0"
const DEAD = "0x000000000000000000000000000000000000dEaD"
const ADDR_745C = "0x745cdf806f158f20c58220c0e3e6c47f3f9cc997"
const CREATOR = "0xef7ba29306bdaa9fcae29028137993c9be7160cd"
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"
const BNB_BEP20 = "0x3376C5632f8047D009713884440c0020f2C66c85"
const PEPE_BSC = "0xb46584e0efdE3092e04010A13f2eAe62aDb3b9F0"
const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955"
const TX_3656 = "0x3656b38d07ce48a3b35931e72258f42d816930e7ae7abfabff499e18cfbdada2"
const TX_CREATION = "0x7dbc6aacdf5d5fbac45e96e122fc78dbe56e1f0177b8f6bf3447e6907bba4843"
const NVA = "0x2ac42c3cda84d207f3663522361c50593c1dce75"
const SYSTEM_1000 = "0x0000000000000000000000000000000000001000"

const translation = (canonical: string) => {
  const found = BSCTRACE_TRANSLATIONS.find((t) => t.canonical === canonical)
  if (found === undefined) throw new Error(`missing translation ${canonical}`)
  return found
}

// One external item, verbatim mapped fields (validator, live 2026-12-06).
const externalItem = {
  hash: "0x684fb92824623281c96fd881196879b48f7201f31e4c2507d3c2091151b5ffac",
  blockNum: "0x835a787",
  blockTimeStamp: 1796547091,
  from: VALIDATOR,
  to: SYSTEM_1000,
  value: "0x07082a47d7a3e6",
}
const externalItem2 = {
  hash: "0xa5c39d41923cf0bce97afb3e77a8adec926af2dfd2f54a9ca57ee694e94ff35b",
  blockNum: "0x835a786",
  blockTimeStamp: 1796547091,
  from: VALIDATOR,
  to: SYSTEM_1000,
  value: "0x06627e41048863",
}

// One ERC-20 item, verbatim mapped fields: `value` is 66.0 tokens at 18
// decimals while `amount` is 0x0 — the amount is `value`, not `amount`.
const transferItem = {
  hash: "0xed8702364732131ad90b6c3c02c4f5b41e9e8a60f5b64a1cf50e97166b4630ea",
  blockNum: "0x834ec36",
  blockTimeStamp: 1796525509,
  from: "0xea1a1b625b167a7e9694375d0a8dceca7f4af732",
  to: VALIDATOR,
  value: "0x00000000000000000000000000000000000000000000000393ef1a5127c80000",
  amount: "0x0",
  decimal: "18",
  contractAddress: "0x390b2628a31fb7c09ca553adc7a474990fd0f715",
  logIndex: 150,
}

const extPage = {
  data: { total: 500, list: [externalItem, externalItem2], pageNum: 250, total_num: 4186111 },
  code: 0,
  msg: "success",
}

const t20Page = {
  data: { total: 500, list: [transferItem], pageNum: 250, total_num: 3528 },
  code: 0,
  msg: "success",
}

const balanceDead = { data: "18148848918734014257834718", code: 0, msg: "success" }

// `getTokensByAddress` for 0x745c… (live 2026-12-06): 2 ERC-20 tokens, no NFTs.
const tokens745c = {
  data: {
    erc20: {
      details: [
        {
          tokenAddress: WBNB,
          tokenBalance: "0x0000000000000000000000000000000000000000000000000000008629b9980d",
          tokenName: "Wrapped BNB",
          tokenSymbol: "WBNB",
          tokenDecimals: "0x12",
        },
        {
          tokenAddress: "0x51c2a9db58b6976ea8a332f17c6e4109911c0fb3",
          tokenBalance: "0x0000000000000000000000000000000000000000000000000db74b232d85c758",
          tokenName: "DOUGH",
          tokenSymbol: "DOUGH",
          tokenDecimals: "0x12",
        },
      ],
      totalCount: "0x2",
    },
    erc721: { details: [], totalCount: "0x0" },
    erc1155: { details: [], totalCount: "0x0" },
  },
  code: 0,
  msg: "success",
}

// `getDetail` + `getReceipt` for 0x3656b38d… (live 2026-12-06).
const detail3656 = {
  data: {
    hash: TX_3656,
    blockNumber: 137587842,
    blockTimeStamp: 1796481289,
    vin: { address: "0x44441d8df0aed10b699530ec192b5ff7176a388d", value: "50" },
    vout: { address: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", value: "50" },
    tokenTransfers: [
      { from: "0x43beb5b09ac912c4288db731fe7c30507e252c2a", to: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", token: WBNB, value: "28024394975184132", decimal: 18 },
      { from: "0x0e1893beeb4d0913d26b9614b18aea29c56d94b9", to: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", token: "0xf8a0bf9cf54bb92f17374d9e9a321e6a111a51bd", value: "1636715094245087349", decimal: 18 },
      { from: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", to: "0x0e1893beeb4d0913d26b9614b18aea29c56d94b9", token: WBNB, value: "27940983221408659", decimal: 18 },
      { from: "0x5c2cbbb35826b44054d0e43ce9f80a9043f2daa0", to: "0x43beb5b09ac912c4288db731fe7c30507e252c2a", token: "0x76a797a59ba2c17726896976b7b3747bfd1d220f", value: "15076425186", decimal: 9 },
      { from: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", to: "0x2ad5004c60e16e54d5007c80ce329adde5b51ef5", token: "0xf8a0bf9cf54bb92f17374d9e9a321e6a111a51bd", value: "1636742663110901477", decimal: 18 },
      { from: "0x2ad5004c60e16e54d5007c80ce329adde5b51ef5", to: "0x90cbe4bdd538d6e9b379bff5fe72c3d67a521de5", token: "0xf8a0bf9cf54bb92f17374d9e9a321e6a111a51bd", value: "3266951423375052", decimal: 18 },
      { from: "0x2ad5004c60e16e54d5007c80ce329adde5b51ef5", to: "0x5c2cbbb35826b44054d0e43ce9f80a9043f2daa0", token: "0xf8a0bf9cf54bb92f17374d9e9a321e6a111a51bd", value: "1633475711687526425", decimal: 18 },
      { from: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f", to: "0xffff9fcf60cd147f204d57cdc89905e9b1ff7fd6", token: WBNB, value: "83411753775473", decimal: 18 },
    ],
  },
  code: 0,
  msg: "success",
}
const receipt3656 = {
  data: {
    status: true,
    gasUsed: 295233,
    blockNumber: 137587842,
    transactionHash: TX_3656,
    from: "0x44441d8df0aed10b699530ec192b5ff7176a388d",
    to: "0x0000000001a96c9ffe07432f23b5cdf06e823a1f",
  },
  code: 0,
  msg: "success",
}

// `getDetail` + `getReceipt` for the contract-creation tx 0x7dbc6aac…
const detailCreation = {
  data: {
    hash: TX_CREATION,
    blockNumber: 136216566,
    blockTimeStamp: 1795862616,
    vin: { address: CREATOR, value: "0" },
    vout: { address: null, value: "0" },
    tokenTransfers: [],
  },
  code: 0,
  msg: "success",
}
const receiptCreation = {
  data: {
    status: true,
    gasUsed: 2240607,
    blockNumber: 136216566,
    transactionHash: TX_CREATION,
    from: CREATOR,
    contractAddress: NVA,
  },
  code: 0,
  msg: "success",
}

const metaBnbBep20 = {
  data: { name: "BNB AI", symbol: "BNB", decimals: 18, tokenType: "ERC20" },
  code: 0,
  msg: "success",
}
// The native-BNB entry (439.25) must NOT win over the BEP-20 entry for 0x3376….
const priceBnb = {
  data: [
    {
      id: 1839,
      symbol: "BNB",
      platform: null,
      last_updated: "2026-12-06T08:53:57.246Z",
      quote: { USD: { price: 439.2553029214653 } },
    },
    {
      id: 38157,
      symbol: "BNB",
      platform: { name: "BNB Smart Chain (BEP20)", token_address: BNB_BEP20 },
      last_updated: "2026-12-06T08:53:48.206Z",
      quote: { USD: { price: 1.8527516644313e-05 } },
    },
    {
      id: 38210,
      symbol: "BNB",
      platform: { name: "BNB Smart Chain (BEP20)", token_address: "0xa05cCD2F8ac92afE092A7240E948aA3E17cEF843" },
      last_updated: "2026-12-06T08:53:48.132Z",
      quote: { USD: { price: 1.4436472172746e-05 } },
    },
    {
      id: 39373,
      symbol: "BNB",
      platform: { name: "BNB Smart Chain (BEP20)", token_address: "0x3FCd985006D57c8164e82d8cb86339562B5BEd8c" },
      last_updated: "2026-02-09T15:43:00.000Z",
      quote: { USD: { price: null } },
    },
  ],
  code: 0,
  msg: "success",
}

const metaPepe = {
  data: { name: "Pepe Coin", symbol: "PEPE", decimals: 18, tokenType: "ERC20" },
  code: 0,
  msg: "success",
}
// The match is by token_address, not by lowest price.
const pricePepe = {
  data: [
    {
      id: 32198,
      symbol: "PEPE",
      platform: null,
      last_updated: "2026-12-06T08:09:57.095Z",
      quote: { USD: { price: 0.00576492058155752 } },
    },
    {
      id: 22454,
      symbol: "PEPE",
      platform: { name: "BNB Smart Chain (BEP20)", token_address: "0xef00278d7eadf3b2c05267a2f185e468ad7eab7d" },
      last_updated: "2026-12-06T08:47:48.156Z",
      quote: { USD: { price: 3.125769508427e-06 } },
    },
    {
      id: 25359,
      symbol: "PEPE",
      platform: { name: "BNB Smart Chain (BEP20)", token_address: PEPE_BSC },
      last_updated: "2026-12-06T08:47:48.076Z",
      quote: { USD: { price: 1.0647081726249e-10 } },
    },
    {
      id: 30890,
      symbol: "PEPE",
      platform: { name: "Base", token_address: "0x698dc45e4f10966f6d1d98e3bfd7071d8144c233" },
      last_updated: "2026-12-06T08:47:48.022Z",
      quote: { USD: { price: 2.6245151713176e-10 } },
    },
  ],
  code: 0,
  msg: "success",
}

// Contract creation, mapped fields verbatim (live 2026-12-12): the
// PancakeSwap V2 factory creation record and its transaction detail.
const PANCAKE_FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73"
const pancakeCreation = {
  data: {
    creator: {
      address: "0xdb6f5fb9311ae8885620ee893887c3d85c8293d6",
      txn: "0x545b7a8ea077af942e8e42455b4ac76b7df87b6fcb0cbf22a38efca9b6f9a2f9",
    },
  },
  code: 0,
  msg: "success",
}
const pancakeCreationDetail = {
  data: {
    hash: "0x545b7a8ea077af942e8e42455b4ac76b7df87b6fcb0cbf22a38efca9b6f9a2f9",
    blockNumber: 6809737,
    blockTimeStamp: 1619164516,
    vin: { address: "0xdb6f5fb9311ae8885620ee893887c3d85c8293d6", value: "0" },
    vout: { address: null },
    tokenTransfers: [],
  },
  code: 0,
  msg: "success",
}
// No creation record: an empty data object, still code 0 (live 2026-12-12).
const noCreation = { data: {}, code: 0, msg: "success" }

describe("BSCTrace translations", () => {
  test("kiseki_getTransactionsByAddress maps two external items", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VALIDATOR }],
      "bsc",
      extPage,
    ) as { transactions: { hash: string }[]; nextPage: string | null }
    expect(result.transactions).toHaveLength(2)
    expect(result.transactions[0]!.hash).toBe(externalItem.hash)
    expect(typeof result.nextPage).toBe("string")
  })

  test("kiseki_getTokenTransfers reads the amount from value, not amount", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VALIDATOR }],
      "bsc",
      t20Page,
    ) as { transfers: { value: { value: string } }[] }
    expect(result.transfers[0]!.value.value).toBe("66")
  })

  test("kiseki_getTransactionsByAddress returns newest-first", () => {
    // The fixture page lists the higher block first; feed it ascending and
    // the canonical answer must still come back newest-first.
    const ascending = {
      data: { total: 500, list: [externalItem2, externalItem], pageNum: 250, total_num: 4186111 },
      code: 0,
      msg: "success",
    }
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VALIDATOR }],
      "bsc",
      ascending,
    ) as { transactions: { hash: string; blockNumber: string }[] }
    expect(result.transactions.map((t) => t.hash)).toEqual([
      externalItem.hash,
      externalItem2.hash,
    ])
    expect(result.transactions.map((t) => t.blockNumber)).toEqual(["0x835a787", "0x835a786"])
  })

  test("list pages starting past the 500-item window are unservable, not fetched", () => {
    // The asset-transfer lists serve only the newest 500 items (measured
    // 2026-12-14): page 6 at size 100 starts at item 501, where the
    // upstream answers an empty success page. The translation must regroup
    // that page instead of fetching it.
    const cursor = (endpoint: string, page: number) =>
      Buffer.from(JSON.stringify({ endpoint, page }), "utf8").toString("base64url")
    const tx = translation("kiseki_getTransactionsByAddress")
    expect(
      tx.buildHttpRequest?.(
        [{ address: VALIDATOR, pageSize: 100, nextPage: cursor("transactions", 6) }],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage beyond the 500-item list window" })
    // A page crossing the window edge still serves: page 2 at size 300
    // starts at item 301, inside the window.
    const crossing = tx.buildHttpRequest?.(
      [{ address: VALIDATOR, pageSize: 300, nextPage: cursor("transactions", 2) }],
      "bsc",
    )
    expect(crossing).toMatchObject({ path: "/tx/getAssetTransferByAddress" })
    const transfers = translation("kiseki_getTokenTransfers")
    expect(
      transfers.buildHttpRequest?.(
        [{ address: VALIDATOR, pageSize: 500, nextPage: cursor("token-transfers", 2) }],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage beyond the 500-item list window" })
  })

  test("a foreign cursor regroups instead of failing as invalid params", () => {
    // A page-2 request can reach this provider first even when another
    // provider issued the cursor. That is valid params this upstream
    // cannot continue: regroup to the issuer, never a final error.
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
    const tx = translation("kiseki_getTransactionsByAddress")
    expect(
      tx.buildHttpRequest?.(
        [{ address: VALIDATOR, nextPage: encode({ ns: "ankr", token: "tok" }) }],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage" })
    // Legacy cursors without a namespace: the keyset shape is foreign,
    // the page shape is this provider's and still serves.
    expect(
      tx.buildHttpRequest?.(
        [
          {
            address: VALIDATOR,
            nextPage: encode({ endpoint: "transactions", cursor: { block_number: 1 } }),
          },
        ],
        "bsc",
      ),
    ).toEqual({ unservable: "nextPage" })
    expect(
      tx.buildHttpRequest?.(
        [{ address: VALIDATOR, nextPage: encode({ endpoint: "transactions", page: 2 }) }],
        "bsc",
      ),
    ).toMatchObject({ path: "/tx/getAssetTransferByAddress", query: { page: "2" } })
    // Own namespaced cursor serves; garbage stays invalid params.
    expect(
      tx.buildHttpRequest?.(
        [
          {
            address: VALIDATOR,
            nextPage: encode({ ns: "bsctrace", endpoint: "transactions", page: 3 }),
          },
        ],
        "bsc",
      ),
    ).toMatchObject({ query: { page: "3" } })
    expect(
      tx.buildHttpRequest?.([{ address: VALIDATOR, nextPage: "not-a-cursor" }], "bsc"),
    ).toBeUndefined()
  })

  test("an empty page while the total says items remain fails instead of truncating", () => {
    const emptyWhileTotalRemains = {
      data: { total: 500, list: [], pageNum: 6, total_num: 73408 },
      code: 0,
      msg: "success",
    }
    const cursor = Buffer.from(
      JSON.stringify({ endpoint: "transactions", page: 6 }),
      "utf8",
    ).toString("base64url")
    expect(() =>
      translation("kiseki_getTransactionsByAddress").mapResponse(
        emptyWhileTotalRemains,
        [{ address: VALIDATOR, pageSize: 100, nextPage: cursor }],
        "bsc",
      ),
    ).toThrow("empty page while its total says items remain")
    // A genuinely empty history is not a contradiction: it maps to an
    // empty list with no further page.
    const emptyHistory = {
      data: { total: 0, list: [], pageNum: 1, total_num: 0 },
      code: 0,
      msg: "success",
    }
    const result = checkTranslation(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VALIDATOR }],
      "bsc",
      emptyHistory,
    ) as { transactions: unknown[]; nextPage: string | null }
    expect(result.transactions).toEqual([])
    expect(result.nextPage).toBeNull()
  })

  test("kiseki_getTokenTransfers strips the 32-byte padding from valueRaw", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenTransfers"),
      [{ address: VALIDATOR }],
      "bsc",
      t20Page,
    ) as { transfers: { value: { value: string; valueRaw: string } }[] }
    expect(result.transfers[0]!.value.value).toBe("66")
    // Upstream value is 32-byte padded; canonical valueRaw is minimal hex.
    expect(result.transfers[0]!.value.valueRaw).toBe("0x393ef1a5127c80000")
  })

  test("kiseki_getNativeBalance converts the dead address's decimal balance", () => {
    const result = checkTranslation(
      translation("kiseki_getNativeBalance"),
      [{ address: DEAD }],
      "bsc",
      balanceDead,
    ) as { balance: { value: string; valueRaw: string } }
    expect(result.balance.value).toBe("18148848.918734014257834718")
    expect(result.balance.valueRaw).toBe(`0x${BigInt("18148848918734014257834718").toString(16)}`)
  })

  test("kiseki_getAccountBalance merges the two GETs into native + tokens", () => {
    const result = checkTranslation(
      translation("kiseki_getAccountBalance"),
      [{ address: ADDR_745C }],
      "bsc",
      [balanceDead, tokens745c],
    ) as { tokens: { symbol?: string }[] }
    expect(result.tokens).toHaveLength(2)
    expect(result.tokens[0]!.symbol).toBe("WBNB")
  })

  // `getTokensByAddress` pages for the completeness chase (2026-12-08):
  // page 1 holds 2 of 3 ERC-20 tokens, page 2 the last one.
  const tokensPage1 = {
    data: {
      erc20: { details: tokens745c.data.erc20.details, totalCount: "0x3" },
      erc721: { details: [], totalCount: "0x0" },
      erc1155: { details: [], totalCount: "0x0" },
    },
    code: 0,
    msg: "success",
  }
  const tokensPage2 = {
    data: {
      erc20: {
        details: [
          {
            tokenAddress: "0xe9e7cea3dedca5984780bafc599bd69add087d56",
            tokenBalance: "0x0000000000000000000000000000000000000000000000000000000000000064",
            tokenName: "Binance USD",
            tokenSymbol: "BUSD",
            tokenDecimals: "0x12",
          },
        ],
        totalCount: "0x3",
      },
      erc721: { details: [], totalCount: "0x0" },
      erc1155: { details: [], totalCount: "0x0" },
    },
    code: 0,
    msg: "success",
  }

  test("kiseki_getAccountBalance merges token pages into one complete list", () => {
    const result = checkTranslation(
      translation("kiseki_getAccountBalance"),
      [{ address: ADDR_745C }],
      "bsc",
      [balanceDead, tokensPage1, tokensPage2],
    ) as { tokens: { symbol?: string }[] }
    expect(result.tokens).toHaveLength(3)
    expect(result.tokens.map((token) => token.symbol)).toEqual(["WBNB", "DOUGH", "BUSD"])
  })

  test("kiseki_getAccountBalance still fails hard on a truncated token list", () => {
    // 2 of 3 tokens and no further page: the item must fail (-32603)
    // instead of answering the partial list as complete.
    expect(() =>
      checkTranslation(
        translation("kiseki_getAccountBalance"),
        [{ address: ADDR_745C }],
        "bsc",
        [balanceDead, tokensPage1],
      ),
    ).toThrow(/truncated/)
  })

  test("kiseki_getAccountBalance paging step fetches page 2, then ends the plan", () => {
    const built = translation("kiseki_getAccountBalance").buildHttpRequest!(
      [{ address: ADDR_745C }],
      "bsc",
    )
    expect(Array.isArray(built)).toBe(true)
    const steps = built as unknown[]
    // Balance + page 1 + one paging step per further page up to the cap.
    expect(steps).toHaveLength(101)
    const page1 = steps[1] as { path: string; query: Record<string, string> }
    expect(page1.path).toBe("/token/getTokensByAddress")
    expect(page1.query["pageSize"]).toBe("0x64")
    expect(page1.query["page"]).toBeUndefined()
    const nextPage = steps[2] as (bodies: unknown[]) => unknown
    expect(typeof nextPage).toBe("function")
    // Complete after page 1: end the plan, no further fetch.
    expect(nextPage([balanceDead, tokens745c])).toEqual({ done: true })
    // 2 of 3 after page 1: fetch page 2 (decimal page, hex pageSize).
    expect(nextPage([balanceDead, tokensPage1])).toEqual({
      path: "/token/getTokensByAddress",
      query: { address: ADDR_745C, page: "2", pageSize: "0x64" },
    })
  })

  test("kiseki_getAccountBalance chases token pages through the real pool", async () => {
    const fetchCalls: string[] = []
    const fetchImpl = (async (input: unknown) => {
      const url = String(input)
      fetchCalls.push(url)
      let body: unknown
      if (url.includes("/token/getBalance")) body = balanceDead
      else if (url.includes("/token/getTokensByAddress")) {
        body = url.includes("page=2") ? tokensPage2 : tokensPage1
      } else throw new Error(`unexpected fetch ${url}`)
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const cfg: ProviderInstanceConfig = {
      name: "test-bsc",
      provider: "bsctrace",
      package: "@kiseki/bsctrace",
      url_template: "https://example.invalid/api",
      apikeys: [{ token: "public", label: "a", buckets: [{ capacity: 100, refill_per_second: 100 }] }],
      methods: ["bsctrace_*"],
      logsDepth: 128,
  stateDepth: 128,
    }
    const adapter = createPoolAdapter(cfg, makeTestDeps(fetchImpl), {
      costs: BSCTRACE_COSTS,
      matchCapability: matchBsctraceCapability,
      translations: BSCTRACE_TRANSLATIONS,
    })
    const outcome = await smokeAdapter(adapter, "bsc", "kiseki_getAccountBalance", [
      { address: ADDR_745C },
    ])
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    expect(outcome.entries[0]?.ok).toBe(true)
    if (outcome.entries[0]?.ok) {
      const result = outcome.entries[0].result as { tokens: { symbol?: string }[] }
      expect(result.tokens).toHaveLength(3)
      expect(result.tokens.map((token) => token.symbol)).toEqual(["WBNB", "DOUGH", "BUSD"])
    }
    // Balance + page 1 + page 2, then the plan ends: exactly 3 GETs.
    expect(fetchCalls).toHaveLength(3)
  })

  test("kiseki_getTokenPrice picks the BEP-20 entry by token_address", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenPrice"),
      [{ contract: BNB_BEP20 }],
      "bsc",
      [metaBnbBep20, priceBnb],
    ) as { priceUsd: string; updatedAt: string }
    expect(result.priceUsd).toBe("0.000018527516644313")
    expect(result.updatedAt).toBe("2026-12-06T08:53:48.206Z")
  })

  test("kiseki_getTokenPrice expands a sub-1e-6 price without exponent notation", () => {
    const result = checkTranslation(
      translation("kiseki_getTokenPrice"),
      [{ contract: PEPE_BSC }],
      "bsc",
      [metaPepe, pricePepe],
    ) as { priceUsd: string }
    expect(result.priceUsd).toBe("0.00000000010647081726249")
  })

  test("kiseki_getTokenPrice fails price_not_available when no BSC entry matches", () => {
    // Measured 6 Dec 2026: the symbol index returned Ethereum + JuChain
    // entries and no BSC entry for USDT_BSC, while Ankr answered $0.9855.
    const metaUsdt = {
      data: { name: "Tether USD", symbol: "USDT", decimals: 18, tokenType: "ERC20" },
      code: 0,
      msg: "success",
    }
    const priceUsdtNoBsc = {
      data: [
        {
          id: 825,
          symbol: "USDT",
          platform: { name: "Ethereum", token_address: "0xdAC17F958D2ee523a2206206994597C13D831ec7" },
          last_updated: "2026-12-06T08:53:57.246Z",
          quote: { USD: { price: 0.9855 } },
        },
        {
          id: 99999,
          symbol: "USDT",
          platform: { name: "JuChain", token_address: "0x2222222222222222222222222222222222222222" },
          last_updated: "2026-12-06T08:53:57.246Z",
          quote: { USD: { price: 0.9991 } },
        },
      ],
      code: 0,
      msg: "success",
    }
    let caught: unknown
    try {
      checkTranslation(
        translation("kiseki_getTokenPrice"),
        [{ contract: USDT_BSC }],
        "bsc",
        [metaUsdt, priceUsdtNoBsc],
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CanonicalDomainError)
    expect((caught as CanonicalDomainError).error).toEqual({
      code: -32603,
      message: "token price not available",
      data: { reason: "price_not_available", contract: USDT_BSC.toLowerCase(), chain: "bsc" },
    })
  })

  test("kiseki_getTokenPrice surfaces price_not_available verbatim through the pool", async () => {
    const metaUsdt = {
      data: { name: "Tether USD", symbol: "USDT", decimals: 18, tokenType: "ERC20" },
      code: 0,
      msg: "success",
    }
    const priceUsdtNoBsc = {
      data: [
        {
          id: 825,
          symbol: "USDT",
          platform: { name: "Ethereum", token_address: "0xdAC17F958D2ee523a2206206994597C13D831ec7" },
          last_updated: "2026-12-06T08:53:57.246Z",
          quote: { USD: { price: 0.9855 } },
        },
      ],
      code: 0,
      msg: "success",
    }
    const fetchImpl = (async (input: unknown) => {
      const url = String(input)
      let body: unknown
      if (url.includes("/token/getTokenMeta")) body = metaUsdt
      else if (url.includes("/token/getPrice")) body = priceUsdtNoBsc
      else throw new Error(`unexpected fetch ${url}`)
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const cfg: ProviderInstanceConfig = {
      name: "test-bsc",
      provider: "bsctrace",
      package: "@kiseki/bsctrace",
      url_template: "https://example.invalid/api",
      apikeys: [{ token: "public", label: "a", buckets: [{ capacity: 100, refill_per_second: 100 }] }],
      methods: ["bsctrace_*"],
      logsDepth: 128,
  stateDepth: 128,
    }
    const adapter = createPoolAdapter(cfg, makeTestDeps(fetchImpl), {
      costs: BSCTRACE_COSTS,
      matchCapability: matchBsctraceCapability,
      translations: BSCTRACE_TRANSLATIONS,
    })
    const outcome = await smokeAdapter(adapter, "bsc", "kiseki_getTokenPrice", [
      { contract: USDT_BSC },
    ])
    // A domain error is final: the outcome is domain_error, not a regroup.
    expect(outcome.kind).toBe("domain_error")
    if (outcome.kind !== "domain_error") return
    expect(outcome.entries[0]?.ok).toBe(false)
    if (outcome.entries[0]?.ok === false) {
      expect(outcome.entries[0].error).toEqual({
        code: -32603,
        message: "token price not available",
        data: { reason: "price_not_available", contract: USDT_BSC.toLowerCase(), chain: "bsc" },
      })
    }
  })

  test("kiseki_getTransactionByHash merges detail + receipt", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionByHash"),
      [{ transactionHash: TX_3656 }],
      "bsc",
      [detail3656, receipt3656],
    ) as { transaction: { hash: string; status: string } }
    expect(result.transaction.hash).toBe(TX_3656)
    expect(result.transaction.status).toBe("ok")
  })

  test("kiseki_getTransactionByHash maps a contract creation (null vout)", () => {
    const result = checkTranslation(
      translation("kiseki_getTransactionByHash"),
      [{ transactionHash: TX_CREATION }],
      "bsc",
      [detailCreation, receiptCreation],
    ) as {
      transaction: {
        hash: string
        to: unknown
        blockNumber: string
        gasUsed: string
        tokenTransfers: unknown[]
      }
    }
    expect(result.transaction.hash).toBe(TX_CREATION)
    expect(result.transaction.to).toBeNull()
    expect(result.transaction.blockNumber).toBe("0x81e7ff6")
    expect(result.transaction.gasUsed).toBe("0x22305f")
    expect(result.transaction.tokenTransfers).toEqual([])
  })

  test("a block-range filter is unservable here, never silently widened", () => {
    checkTranslationRejects(
      translation("kiseki_getTransactionsByAddress"),
      [{ address: VALIDATOR, fromBlock: "0x1" }],
      "bsc",
    )
  })

  test("kiseki_getContractCreation joins the creation record and the transaction detail", () => {
    const result = checkTranslation(
      translation("kiseki_getContractCreation"),
      [{ address: PANCAKE_FACTORY }],
      "bsc",
      [pancakeCreation, pancakeCreationDetail],
    ) as {
      address: string
      creator: string
      creationTransactionHash: string
      blockNumber: string
      timestamp: string
    }
    expect(result.address).toBe(PANCAKE_FACTORY)
    expect(result.creator).toBe("0xdb6f5fb9311ae8885620ee893887c3d85c8293d6")
    expect(result.creationTransactionHash).toBe(pancakeCreationDetail.data.hash)
    expect(result.blockNumber).toBe(`0x${(6809737).toString(16)}`)
    expect(result.timestamp).toBe(new Date(1619164516 * 1000).toISOString())
  })

  test("kiseki_getContractCreation answers all null with no creation record", () => {
    const result = checkTranslation(
      translation("kiseki_getContractCreation"),
      [{ address: DEAD }],
      "bsc",
      [noCreation],
    ) as Record<string, unknown>
    expect(result).toEqual({
      chain: "bsc",
      address: DEAD.toLowerCase(),
      creator: null,
      creationTransactionHash: null,
      blockNumber: null,
      timestamp: null,
    })
  })

  test("kiseki_getContractCreation fails hard when the detail never arrived", () => {
    expect(() =>
      checkTranslation(
        translation("kiseki_getContractCreation"),
        [{ address: PANCAKE_FACTORY }],
        "bsc",
        [pancakeCreation],
      ),
    ).toThrow(/partial/)
  })

  test("kiseki_getContractCreation fetches the creation transaction only when one exists", () => {
    const built = translation("kiseki_getContractCreation").buildHttpRequest!(
      [{ address: PANCAKE_FACTORY }],
      "bsc",
    )
    expect(Array.isArray(built)).toBe(true)
    const steps = built as unknown[]
    expect(steps).toHaveLength(2)
    expect(steps[0]).toEqual({
      path: "/contract/getContractCreation",
      query: { address: PANCAKE_FACTORY },
    })
    const nextStep = steps[1] as (bodies: unknown[]) => unknown
    expect(nextStep([pancakeCreation])).toEqual({
      path: "/tx/getDetail",
      query: { hash: pancakeCreationDetail.data.hash },
    })
    // No creation record: end the plan, no second fetch.
    expect(nextStep([noCreation])).toEqual({ done: true })
  })

  test("kiseki_getNFTsByOwner is NOT served: tokenIdNum is a count, not a tokenId", () => {
    assertTranslationAbsent(BSCTRACE_TRANSLATIONS, "kiseki_getNFTsByOwner")
    expect(BSCTRACE_TRANSLATIONS).toHaveLength(7)
  })
})
