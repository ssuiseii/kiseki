import type { CostTable } from "@kiseki/engine"

/**
 * Bucket costs: 1 credit per request, every method.
 *
 * Read this before "fixing" the numbers below. The free tier carries
 * a lifetime quota of 100,000 credits per account (operator
 * confirmed; the 1-million-per-month figure in a later changelog
 * does not apply to this account). The documented credit table
 * prices methods against that quota: standard calls 2 credits,
 * `eth_call` 5, `debug_*`/`trace_*` 50. Those prices are documented
 * claims that could not be verified live — responses carry no
 * credit headers — but the arithmetic is worth knowing before
 * pointing real traffic at a free account: 100,000 credits is about
 * 2,000 trace/debug calls, or about 50,000 standard calls, per
 * account LIFETIME. The canonical internal-transactions route costs
 * one trace call per request, so a free account serves roughly
 * 2,000 such requests before it is spent.
 *
 * The bucket does not model that quota. Buckets in this codebase
 * model rates, and the bucket here enforces only what was measured:
 * the rate limit of 3 requests per second per account. A bucket
 * priced in requests needs a cost table priced in requests — if
 * this table returned documented credits against a 3-credit bucket,
 * a single `trace_transaction` (50 documented credits) could never
 * be afforded and the instance would refuse the very method it
 * exists to serve. So the lifetime quota is spent invisibly: the
 * bucket keeps admitting requests at 3/second until the account's
 * credits run out. What the upstream answers at that point is
 * unmeasured — no quota error was observed during measurement
 * (about 600 calls) — so no matcher claims it; the generic handling
 * applies, and an operator should expect the account to stop
 * serving without a Kiseki-side warning. Budget accordingly: treat
 * a free account as a finite, non-renewing allowance, not as
 * standing capacity.
 *
 * Batches need no special pricing: the free plan rejects every array
 * batch whole (code -16402), so a multi-item body charged per item
 * here fails over to another provider — the charge is the cost of
 * learning that, once per attempt.
 */
export const TATUM_COSTS: CostTable = {
  "eth_*": 1,
  "net_*": 1,
  "web3_*": 1,
  "trace_*": 1,
  "debug_*": 1,
  "txpool_*": 1,
}
