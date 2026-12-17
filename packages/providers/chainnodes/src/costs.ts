import type { CostTable } from "@kiseki/engine"

/**
 * Bucket costs: 1 credit per HTTP request, every method.
 *
 * Read this before "fixing" the numbers below. The free tier is
 * sold as 25 requests per second and 12,500,000 requests per month
 * (documented claims; no usage header or per-method price table
 * was observed live). Neither figure is what the bucket models,
 * because neither is what measurement found:
 *
 * The gateway never answered HTTP 429. Instead it serializes
 * requests per key at about 2.6 HTTP requests per second in
 * aggregate across chains (30-call bursts finished together at
 * about 11.8 seconds; a cross-chain load test summed to 2.61 per
 * second). The bucket therefore enforces the measured
 * serialization, not the documented 25 RPS: capacity 12, refill
 * 2.5 per second, one shared budget per account. The refill is
 * the sustained rate; the capacity is burst headroom, sized for
 * a cold `eth_getLogs` request, which spends a head fetch, a
 * probe chunk, and up to four concurrent chunk workers before
 * any refill lands — six credits before steady state, plus
 * whatever single calls share the account at that moment. A
 * capacity below that burst lets a chunk attempt reach the pool
 * with an empty bucket and fail the whole request instead of
 * waiting for refill. Capacity 12 stays well inside what the
 * gateway absorbs by queueing (a 5-call burst drained in about
 * 2.2 seconds, a 30-call burst in 11.8, with no rejections), so
 * the extra headroom costs a few seconds of queueing latency at
 * worst, never a rejection. The monthly request quota is
 * not modeled; buckets in this codebase model rates, and what
 * the upstream answers when the month runs out is unmeasured, so
 * no matcher claims it.
 *
 * Pricing is per HTTP request, not per item, and that choice is
 * the load-bearing one. A batch of 100 items costs the gateway
 * about one serialization slot: sustained 100-item batches ran at
 * 267 items per second. The instance therefore declares
 * `counts_batch_as_one_request`, and this table prices every
 * method at 1, so one HTTP call — single or 100-item batch —
 * charges 1 credit (the engine charges the most expensive item
 * of a batch under that flag). Sustained throughput is then 2.5
 * HTTP requests per second: 2.5 items per second unbatched, up
 * to 250 items per second batched, both at the measured
 * serialization rate. The alternative — 1 credit per item against
 * a capacity-100, refill-2.5 bucket — keeps unbatched throughput
 * identical but caps sustained batched throughput at 2.5 items
 * per second, a hundredfold below what the gateway measurably
 * serves, and spends the bucket's burst on a single batch. Per-
 * request pricing is also what the gateway itself meters: one
 * batch, one slot. Whether the monthly quota counts items or
 * HTTP requests could not be verified without the account
 * dashboard; if it counts items, batched traffic spends quota
 * faster than this bucket admits it, which an operator should
 * keep in mind before pointing a batch-heavy client here.
 */
export const CHAINNODES_COSTS: CostTable = {
  "eth_*": 1,
  "net_*": 1,
  "web3_*": 1,
}
