/**
 * The contract-creation canonical shape: the four creation fields are
 * all present or all null, never a partial record, and the namespace
 * holds thirteen methods.
 */

import { describe, expect, test } from "vitest"
import {
  CANONICAL_METHODS,
  parseCanonicalParams,
  parseCanonicalResult,
} from "../src/canonical/namespace.js"

const ADDRESS = "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f"
const CREATOR = "0x9c33eacc2f50e39940d3afaf2c7b8246b681a374"
const HASH = "0xc31d7e7e85cab1d38ce1b8ac17e821ccd47dbde00f9d57f2bd8613bff9428396"

describe("kiseki_getContractCreation shape", () => {
  test("the namespace holds thirteen canonical methods", () => {
    expect(CANONICAL_METHODS).toHaveLength(13)
    expect(CANONICAL_METHODS).toContain("kiseki_getContractCreation")
  })

  test("params are one strict address object", () => {
    expect(parseCanonicalParams("kiseki_getContractCreation", [{ address: ADDRESS }])).toEqual({
      address: ADDRESS,
    })
    expect(
      parseCanonicalParams("kiseki_getContractCreation", [{ contract: ADDRESS }]),
    ).toBeUndefined()
    expect(
      parseCanonicalParams("kiseki_getContractCreation", [{ address: ADDRESS, extra: 1 }]),
    ).toBeUndefined()
  })

  test("a complete creation record validates", () => {
    const result = {
      chain: "ethereum",
      address: ADDRESS,
      creator: CREATOR,
      creationTransactionHash: HASH,
      blockNumber: "0x9899c3",
      timestamp: "2020-05-04T16:34:02.000000Z",
    }
    expect(parseCanonicalResult("kiseki_getContractCreation", result)).toEqual(result)
  })

  test("an all-null record validates: no creation record upstream", () => {
    const result = {
      chain: "bsc",
      address: ADDRESS,
      creator: null,
      creationTransactionHash: null,
      blockNumber: null,
      timestamp: null,
    }
    expect(parseCanonicalResult("kiseki_getContractCreation", result)).toEqual(result)
  })

  test("a partial record never validates", () => {
    const partials = [
      { creator: CREATOR, creationTransactionHash: null, blockNumber: null, timestamp: null },
      { creator: CREATOR, creationTransactionHash: HASH, blockNumber: null, timestamp: null },
      {
        creator: null,
        creationTransactionHash: HASH,
        blockNumber: "0x9899c3",
        timestamp: "2020-05-04T16:34:02.000000Z",
      },
    ]
    for (const partial of partials) {
      expect(
        parseCanonicalResult("kiseki_getContractCreation", {
          chain: "ethereum",
          address: ADDRESS,
          ...partial,
        }),
      ).toBeUndefined()
    }
  })
})
