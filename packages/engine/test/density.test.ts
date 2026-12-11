import { describe, expect, test } from "vitest"
import { DensityHistory, filterFingerprint } from "../src/index.js"

describe("filterFingerprint", () => {
  test("lowercases the address and first topic, and counts topics", () => {
    expect(
      filterFingerprint("ethereum", {
        address: "0xD8DA6BF26964AF9D7EED9E03E53415D37AA96045",
        topics: [
          "0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF",
          "0x0000000000000000000000000000000000000000000000000000000000000001",
        ],
      }),
    ).toBe(
      "ethereum|0xd8da6bf26964af9d7eed9e03e53415d37aa96045|0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef|2",
    )
  })

  test("an empty filter fingerprints to the chain alone", () => {
    expect(filterFingerprint("ethereum", {})).toBe("ethereum|||0")
  })

  test("address-only and topics-only filters differ", () => {
    const address = "0x0000000000000000000000000000000000000001"
    expect(filterFingerprint("ethereum", { address })).not.toBe(
      filterFingerprint("ethereum", { topics: ["0x01"] }),
    )
    expect(filterFingerprint("ethereum", { address })).not.toBe(
      filterFingerprint("base", { address }),
    )
  })

  test("only the first topic and the count matter, not later topics", () => {
    // The fingerprint is (chain, address, topics[0], number of topics):
    // a different second topic is the same filter for density purposes.
    expect(filterFingerprint("ethereum", { topics: ["0x01", "0xaa"] })).toBe(
      filterFingerprint("ethereum", { topics: ["0x01", "0xbb"] }),
    )
    expect(filterFingerprint("ethereum", { topics: ["0x01"] })).not.toBe(
      filterFingerprint("ethereum", { topics: ["0x02"] }),
    )
    expect(filterFingerprint("ethereum", { topics: ["0x01"] })).not.toBe(
      filterFingerprint("ethereum", { topics: ["0x01", "0x02"] }),
    )
  })
})

describe("DensityHistory", () => {
  test("one sample: ewma, p90 and count all read it back", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", 63.6)
    const estimate = history.estimate("ethereum|||0")
    expect(estimate).toEqual({ ewma: 63.6, p90: 63.6, count: 1 })
    expect(history.sizingDensity("ethereum|||0")).toBe(63.6)
  })

  test("an unknown fingerprint has no estimate", () => {
    const history = new DensityHistory()
    expect(history.estimate("ethereum|||0")).toBeUndefined()
    expect(history.sizingDensity("ethereum|||0")).toBeUndefined()
  })

  test("the ewma follows new samples with weight 0.2", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", 10)
    history.record("ethereum|||0", 20)
    expect(history.estimate("ethereum|||0")?.ewma).toBeCloseTo(12, 10)
    history.record("ethereum|||0", 20)
    expect(history.estimate("ethereum|||0")?.ewma).toBeCloseTo(13.6, 10)
  })

  test("p90 is the 90th percentile of the recorded densities", () => {
    const history = new DensityHistory()
    for (let value = 1; value <= 10; value += 1) history.record("ethereum|||0", value)
    expect(history.estimate("ethereum|||0")?.p90).toBe(10)
    expect(history.estimate("ethereum|||0")?.count).toBe(10)
  })

  test("sizing uses the ewma below 20 samples and the p90 at 20", () => {
    const history = new DensityHistory()
    for (let i = 0; i < 19; i += 1) history.record("ethereum|||0", 1)
    history.record("ethereum|||0", 100)
    // 20 samples: the ewma was pulled up by the 100, the p90 was not.
    const estimate = history.estimate("ethereum|||0")!
    expect(estimate.count).toBe(20)
    expect(estimate.ewma).toBeCloseTo(20.8, 10)
    expect(estimate.p90).toBe(1)
    expect(history.sizingDensity("ethereum|||0")).toBe(1)
  })

  test("sizing uses the ewma while samples are still few", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", 10)
    history.record("ethereum|||0", 20)
    expect(history.sizingDensity("ethereum|||0")).toBeCloseTo(12, 10)
  })

  test("invalid samples are ignored", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", Number.NaN)
    history.record("ethereum|||0", -1)
    history.record("ethereum|||0", Number.POSITIVE_INFINITY)
    expect(history.estimate("ethereum|||0")).toBeUndefined()
    history.record("ethereum|||0", 5)
    expect(history.estimate("ethereum|||0")?.count).toBe(1)
  })

  test("zero density is a valid sample", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", 0)
    expect(history.estimate("ethereum|||0")).toEqual({ ewma: 0, p90: 0, count: 1 })
  })

  test("samples are capped at 200, oldest first", () => {
    const history = new DensityHistory()
    for (let i = 0; i < 201; i += 1) history.record("ethereum|||0", i + 1)
    const estimate = history.estimate("ethereum|||0")!
    expect(estimate.count).toBe(200)
    // The oldest sample (1) fell out, so the kept values are 2..201
    // and the p90 index lands on 182.
    expect(estimate.p90).toBe(182)
  })

  test("fingerprints are independent", () => {
    const history = new DensityHistory()
    history.record("ethereum|||0", 10)
    history.record("base|||0", 20)
    expect(history.estimate("ethereum|||0")?.ewma).toBe(10)
    expect(history.estimate("base|||0")?.ewma).toBe(20)
  })
})
