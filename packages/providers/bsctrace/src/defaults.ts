import type { ProviderDefaults, ProviderInstanceDefaults } from "@kiseki/engine"

/**
 * Keyless defaults for the simplified form.
 *
 * BSC gets one public instance: the keyless host, the synthetic public key,
 * cost 0, and a bucket (180, refill 3) that is only a safety valve — the
 * Blockscout public-instance reference value from the proposal. No tariff
 * was measured, so no other number is invented here.
 *
 * `keyless: true` is what makes the simplified form omit apikeys entirely
 * (a `publicKey`-only template would still demand a dummy key in the
 * provider entry); the template keeps `publicKey: true` so expansion
 * synthesizes the public key for this instance. The suffix is empty — this
 * is the provider's single instance on the chain, so the derived name is
 * `bsctrace-bsc`, the same name the full-form example in `kiseki.yaml` uses.
 */
// BSCTrace serves indexed history for its canonical methods, so its
// depths are full (it does not serve raw eth_getLogs at all).
const publicInstance: ProviderInstanceDefaults = {
  suffix: "",
  provider: "bsctrace",
  url_template: "https://bsc-explorer-api.nodereal.io/api",
  methods: ["bsctrace_*"],
  logsDepth: Number.POSITIVE_INFINITY,
  stateDepth: Number.POSITIVE_INFINITY,
  buckets: [{ capacity: 180, refill_per_second: 3 }],
  costs: { "bsctrace_*": 0 },
  publicKey: true,
}

export const defaults: ProviderDefaults = {
  package: "@kiseki/bsctrace",
  keyless: true,
  chains: { bsc: [publicInstance] },
}
