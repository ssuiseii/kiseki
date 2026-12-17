import type { CostTable } from "@kiseki/engine"

/**
 * Bucket costs: 1 credit per request, every method.
 *
 * The documented pricing is a monthly compute-unit budget
 * (3,000,000 units per month): standard calls 1–2 units, `eth_call`
 * 5, `eth_getLogs` 25, `trace_*`/`debug_*` 100, `txpool_*` and
 * filters 10–20. Those weights could not be verified live —
 * responses carry no usage headers — and no bucket in this codebase
 * models a monthly budget; buckets model rates.
 *
 * The rate limit was measured (about 10 requests per second per
 * account, HTTP 429 beyond it), so the bucket enforces the rate and
 * this table prices requests. Pricing documented units against a
 * 10-credit bucket would make a single `debug_traceTransaction`
 * (100 documented units) unaffordable and disable the BSC
 * internal-transactions route this package exists to serve. The
 * unit table stays useful only as documentation for the monthly
 * budget, which the engine does not model; an operator who exhausts
 * it sees upstream rejections the engine already handles.
 *
 * A batch counts as one request (the upstream meters HTTP requests,
 * and a 100-call batch answered in full), so the instance declares
 * `counts_batch_as_one_request` in `defaults.ts`.
 */
export const NODEFLARE_COSTS: CostTable = {
  "eth_*": 1,
  "net_*": 1,
  "web3_*": 1,
  "trace_*": 1,
  "debug_*": 1,
  "txpool_*": 1,
}
