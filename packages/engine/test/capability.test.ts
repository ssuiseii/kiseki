import { describe, expect, test } from "vitest"
import {
  RuntimeNotes,
  capabilityCovers,
  isDepthEligible,
  matchCapabilityError,
  type JsonRpcError,
} from "../src/index.js"

const error = (code: number, message: string, data?: unknown): JsonRpcError => ({
  code,
  message,
  ...(data === undefined ? {} : { data }),
})

describe("isDepthEligible", () => {
  test("full archive serves any block", () => {
    expect(isDepthEligible(Number.POSITIVE_INFINITY, 10_000_000, 1)).toBe(true)
    expect(isDepthEligible(Number.POSITIVE_INFINITY, 10_000_000, 0)).toBe(true)
  })

  test("a numeric depth is a sliding window from the head, inclusive", () => {
    expect(isDepthEligible(100, 1000, 900)).toBe(true)
    expect(isDepthEligible(100, 1000, 899)).toBe(false)
    expect(isDepthEligible(100, 1000, 1000)).toBe(true)
    expect(isDepthEligible(10_000, 1_000_000, 990_000)).toBe(true)
    expect(isDepthEligible(10_000, 1_000_000, 989_999)).toBe(false)
  })

  test("unknown depth serves only a recent range: 128 blocks", () => {
    expect(isDepthEligible(null, 1000, 872)).toBe(true)
    expect(isDepthEligible(null, 1000, 871)).toBe(false)
    expect(isDepthEligible(null, 1000, 1000)).toBe(true)
  })

  test("an unknown head allows everything: depth cannot be judged", () => {
    expect(isDepthEligible(null, null, 1)).toBe(true)
    expect(isDepthEligible(0, null, 1)).toBe(true)
    expect(isDepthEligible(100, null, 1)).toBe(true)
  })

  test("a zero depth serves only the head itself", () => {
    expect(isDepthEligible(0, 1000, 1000)).toBe(true)
    expect(isDepthEligible(0, 1000, 999)).toBe(false)
  })
})

describe("capabilityCovers", () => {
  const full = {
    methods: ["eth_*"],
    logsDepth: Number.POSITIVE_INFINITY,
    stateDepth: Number.POSITIVE_INFINITY,
  }

  test("a wildcard covers the method, an exclusion wins over it", () => {
    expect(
      capabilityCovers(full, ["eth_getLogs"], { head: null, fromBlock: 0, kind: "logs" }),
    ).toBe(true)
    expect(
      capabilityCovers(
        { ...full, excludedMethods: ["eth_getLogs"] },
        ["eth_getLogs"],
        { head: null, fromBlock: 0, kind: "logs" },
      ),
    ).toBe(false)
    expect(
      capabilityCovers(
        { ...full, excludedMethods: ["eth_*"] },
        ["eth_getLogs"],
        { head: null, fromBlock: 0, kind: "logs" },
      ),
    ).toBe(false)
  })

  test("every method in the group must be covered", () => {
    expect(
      capabilityCovers(
        { methods: ["eth_getLogs"], logsDepth: Infinity, stateDepth: Infinity },
        ["eth_getLogs", "eth_blockNumber"],
        { head: null, fromBlock: 0, kind: "logs" },
      ),
    ).toBe(false)
    expect(
      capabilityCovers(
        { methods: ["eth_getLogs", "eth_blockNumber"], logsDepth: Infinity, stateDepth: Infinity },
        ["eth_getLogs", "eth_blockNumber"],
        { head: null, fromBlock: 0, kind: "logs" },
      ),
    ).toBe(true)
  })

  test("logs and state depths are judged separately", () => {
    const mixed = { methods: ["eth_*"], logsDepth: Number.POSITIVE_INFINITY, stateDepth: 100 }
    expect(
      capabilityCovers(mixed, ["eth_getLogs"], { head: 1000, fromBlock: 1, kind: "logs" }),
    ).toBe(true)
    expect(
      capabilityCovers(mixed, ["eth_getBalance"], { head: 1000, fromBlock: 1, kind: "state" }),
    ).toBe(false)
    expect(
      capabilityCovers(mixed, ["eth_getBalance"], { head: 1000, fromBlock: 950, kind: "state" }),
    ).toBe(true)
  })

  test("unknown depth blocks old history but allows recent ranges", () => {
    const unknown = { methods: ["eth_*"], logsDepth: null, stateDepth: null }
    expect(
      capabilityCovers(unknown, ["eth_getLogs"], { head: 1000, fromBlock: 1, kind: "logs" }),
    ).toBe(false)
    expect(
      capabilityCovers(unknown, ["eth_getLogs"], { head: 1000, fromBlock: 900, kind: "logs" }),
    ).toBe(true)
  })

  test("an unknown head allows everything", () => {
    const shallow = { methods: ["eth_*"], logsDepth: 10, stateDepth: 10 }
    expect(
      capabilityCovers(shallow, ["eth_getLogs"], { head: null, fromBlock: 1, kind: "logs" }),
    ).toBe(true)
  })

  test("an explorer-shaped capability covers no eth_* method", () => {
    const explorer = {
      methods: ["blockscout_*"],
      logsDepth: Number.POSITIVE_INFINITY,
      stateDepth: Number.POSITIVE_INFINITY,
    }
    expect(
      capabilityCovers(explorer, ["eth_getLogs"], { head: null, fromBlock: 0, kind: "logs" }),
    ).toBe(false)
    expect(
      capabilityCovers(explorer, ["eth_blockNumber"], { head: null, fromBlock: 0, kind: "state" }),
    ).toBe(false)
  })
})

describe("matchCapabilityError", () => {
  test("-32601 is a method mismatch", () => {
    expect(matchCapabilityError(error(-32601, "the method does not exist"), false)).toBe("method")
    expect(matchCapabilityError(error(-32601, "Method not found"), true)).toBe("method")
  })

  test("missing or pruned state is an archive mismatch", () => {
    expect(matchCapabilityError(error(-32000, "missing trie node"), true)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "state pruned"), true)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "historical state not available"), false)).toBe(
      "archive",
    )
    expect(matchCapabilityError(error(-32000, "archive node required"), false)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "pruning is enabled"), false)).toBe("archive")
  })

  test("a missing block is an archive mismatch only for historical queries", () => {
    expect(matchCapabilityError(error(-32000, "block not found"), true)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "header not found"), true)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "unknown block"), true)).toBe("archive")
    expect(matchCapabilityError(error(-32000, "block not found"), false)).toBeNull()
    expect(matchCapabilityError(error(-32000, "header not found"), false)).toBeNull()
  })

  test("genuine domain errors match nothing", () => {
    expect(matchCapabilityError(error(-32602, "invalid params"), false)).toBeNull()
    expect(matchCapabilityError(error(-32602, "toBlock is in the future"), true)).toBeNull()
    expect(matchCapabilityError(error(-32000, "execution reverted"), true)).toBeNull()
    expect(matchCapabilityError(error(-32600, "Must be authenticated!"), false)).toBeNull()
  })

  test("the error data is searched too, not just the message", () => {
    expect(
      matchCapabilityError(error(-32000, "query failed", { detail: "missing trie node" }), true),
    ).toBe("archive")
  })
})

describe("RuntimeNotes", () => {
  test("a method note is recorded and read back per instance", () => {
    const notes = new RuntimeNotes()
    expect(notes.hasMethodNote("ankr-ethereum", "eth_getLogs")).toBe(false)
    notes.note("ankr-ethereum", "method", "eth_getLogs")
    expect(notes.hasMethodNote("ankr-ethereum", "eth_getLogs")).toBe(true)
    expect(notes.hasMethodNote("ankr-ethereum", "eth_call")).toBe(false)
    expect(notes.hasMethodNote("alchemy-ethereum", "eth_getLogs")).toBe(false)
    expect(notes.methodsFor("ankr-ethereum")).toEqual(["eth_getLogs"])
  })

  test("an archive note disables history for the instance only", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-optimism", "archive", "eth_getBalance")
    expect(notes.isArchiveDisabled("ankr-optimism")).toBe(true)
    expect(notes.isArchiveDisabled("ankr-ethereum")).toBe(false)
    expect(notes.hasMethodNote("ankr-optimism", "eth_getBalance")).toBe(false)
  })

  test("a params regroup proves nothing and records no note", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-ethereum", "params", "eth_getLogs")
    expect(notes.hasMethodNote("ankr-ethereum", "eth_getLogs")).toBe(false)
    expect(notes.isArchiveDisabled("ankr-ethereum")).toBe(false)
    expect(notes.methodsFor("ankr-ethereum")).toEqual([])
  })

  test("a method note without a method records nothing", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-ethereum", "method")
    expect(notes.methodsFor("ankr-ethereum")).toEqual([])
  })

  test("recording the same note twice is a no-op", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-ethereum", "method", "eth_getLogs")
    notes.note("ankr-ethereum", "method", "eth_getLogs")
    expect(notes.methodsFor("ankr-ethereum")).toEqual(["eth_getLogs"])
  })

  test("clearInstance drops both kinds of note for that instance only", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-ethereum", "method", "eth_getLogs")
    notes.note("ankr-ethereum", "archive", "eth_getBalance")
    notes.note("alchemy-ethereum", "method", "eth_getLogs")
    notes.clearInstance("ankr-ethereum")
    expect(notes.hasMethodNote("ankr-ethereum", "eth_getLogs")).toBe(false)
    expect(notes.isArchiveDisabled("ankr-ethereum")).toBe(false)
    expect(notes.hasMethodNote("alchemy-ethereum", "eth_getLogs")).toBe(true)
  })

  test("clear drops every note", () => {
    const notes = new RuntimeNotes()
    notes.note("ankr-ethereum", "method", "eth_getLogs")
    notes.note("ankr-optimism", "archive", "eth_getBalance")
    notes.clear()
    expect(notes.hasMethodNote("ankr-ethereum", "eth_getLogs")).toBe(false)
    expect(notes.isArchiveDisabled("ankr-optimism")).toBe(false)
  })
})
