import { describe, expect, test } from "vitest"
import {
  limitKindFor,
  matchGenericLimitError,
  type JsonRpcError,
} from "../src/index.js"
import { ALCHEMY_LIMITS } from "../../providers/alchemy/src/limits.js"
import { ankrLimits } from "../../providers/ankr/src/limits.js"

const error = (code: number, message: string): JsonRpcError => ({ code, message })

describe("matchGenericLimitError", () => {
  test("Ankr -32200 verbatim is a result-count limit", () => {
    expect(
      matchGenericLimitError(
        error(-32200, "query exceeds max results 10000, retry with the range 26464256-26464264"),
      ),
    ).toBe("result_count")
  })

  test("Ankr -32062 is NOT a limit error: it is an overshoot signal, so the generic table does not claim it", () => {
    // Re-measured 12 Dec 2026: -32062 only fires when toBlock is past
    // the head, never for a below-head range — splitting on it would
    // retry a request that can never succeed.
    expect(matchGenericLimitError(error(-32062, "Block range is too large"))).toBeNull()
  })

  test("Alchemy -32600 verbatim 10-block message is a block-range limit", () => {
    expect(
      matchGenericLimitError(
        error(
          -32600,
          "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x193d000, 0x193d009]. Upgrade to PAYG for expanded block range.",
        ),
      ),
    ).toBe("block_range")
  })

  test("domain errors and method refusals are not limit errors", () => {
    expect(matchGenericLimitError(error(-32602, "invalid params"))).toBeNull()
    expect(matchGenericLimitError(error(-32601, "the method does not exist"))).toBeNull()
    expect(matchGenericLimitError(error(-32600, "Must be authenticated!"))).toBeNull()
    expect(matchGenericLimitError(error(-32600, "trace_block is not available on the Free tier"))).toBeNull()
  })
})

describe("provider limit profiles", () => {
  test("Alchemy declares 10 blocks, no result cap", () => {
    const profile = ALCHEMY_LIMITS.find((p) => p.method === "eth_getLogs")
    expect(profile?.maxBlockRange).toBe(10)
    expect(profile?.maxResults).toBeNull()
    expect(profile?.logsDepth).toBe(Number.POSITIVE_INFINITY)
    expect(profile?.stateDepth).toBe(Number.POSITIVE_INFINITY)
  })

  test("Ankr declares 10,000 results with an unknown range limit", () => {
    const profile = ankrLimits({
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }).find((p) => p.method === "eth_getLogs")
    expect(profile?.maxBlockRange).toBeNull()
    expect(profile?.maxResults).toBe(10000)
    expect(profile?.unknownRangeLimit).toBe(true)
  })

  test("limitKindFor prefers the provider matcher, then the generic table", () => {
    const ankr = ankrLimits({
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    })[0]!
    expect(limitKindFor(ankr, error(-32200, "query exceeds max results 10000"))).toBe("result_count")
    expect(limitKindFor(ankr, error(-32062, "Block range is too large"))).toBeNull()
    expect(limitKindFor(ankr, error(-32602, "invalid params"))).toBeNull()
    const alchemy = ALCHEMY_LIMITS[0]!
    expect(
      limitKindFor(
        alchemy,
        error(-32600, "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range."),
      ),
    ).toBe("block_range")
  })
})
