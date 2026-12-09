import type { CostTable } from "@kiseki/engine"

/**
 * dRPC compute-unit costs (docs, NOT measured: no CU header or usage
 * endpoint was observed in any of the 182 probes, so nothing here is
 * TERUKUR — see notes/research-notes/drpc-provider.md §7).
 *
 * The docs price most methods at a flat 20 CU, with a few informational
 * methods at 0 CU (`eth_chainId` is the one named in the docs) and a
 * 10 CU minimum for rate limiting. The bucket is therefore priced in CU
 * (500 CU/s = 25 RPS at 20 CU per call).
 *
 * `net_*` / `web3_*` are not claimed by this package (the other node
 * providers claim `eth_*` only too), so they have no entry here and fall
 * through to the engine's implicit cost of 1.
 */
export const DRPC_CU: CostTable = {
  eth_chainId: 0,
  "eth_*": 20,
  "trace_*": 20,
  "debug_*": 20,
}
