import type { CostTable } from "@kiseki/engine"

/**
 * Bucket costs: 1 credit per request, every method.
 *
 * Read this before "fixing" the numbers below. The documented compute-unit
 * table prices methods for the MONTHLY quota (50 million CU/month):
 * `eth_getLogs` 80 CU, `txpool_content` 500 CU, most `eth_*` 40 CU,
 * `debug_*`/`trace_*` 80 CU, `trace_replay*` 270 CU, cheap reads 10–20
 * CU. The bucket does NOT enforce that quota — like every other provider
 * here, it enforces the RATE limit, and this provider's rate limit is
 * 120 requests per second. A bucket is therefore priced in requests.
 *
 * If this table returned compute units against a 120-credit bucket, a
 * single `eth_getLogs` (80 CU) would eat two thirds of the bucket and
 * the instance would throttle to about 1.5 `eth_getLogs` per second —
 * far below what the upstream allows. That is the trap: the unit of the
 * bucket and the unit of the table must match, and here both are
 * requests. The CU table stays useful only as documentation for the
 * monthly quota, which no bucket in this codebase models.
 *
 * A batch of N items costs N credits, one per item: the upstream
 * checks the whole batch's item count against the same 120 budget
 * (121 items are each answered -32077), so a batch must not be priced
 * as a single request. That is also why this package never sets the
 * batch-counts-as-one flag.
 */
export const VALIDATIONCLOUD_COSTS: CostTable = {
  "eth_*": 1,
  "net_*": 1,
  "web3_*": 1,
  "trace_*": 1,
  "debug_*": 1,
  txpool_content: 1,
}
