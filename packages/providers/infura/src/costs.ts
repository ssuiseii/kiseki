import type { CostTable } from "@kiseki/engine"

/**
 * Bucket costs: the provider's documented credit table, priced
 * against a bucket of 2,000 credits refilling at 500 credits per
 * second per network.
 *
 * Read this before "fixing" the numbers below. The upstream rate
 * limit is denominated in credits, not requests, and the pricing
 * is real: batch admission followed the table's relative weights
 * live (100 items of a 5-credit method passed whole while
 * 80-credit items were cut after roughly 1,440–1,760 credits),
 * even though no response header exposes the exact charge, so
 * the exact numbers rest on the provider's published table. A
 * bucket priced in requests would misprice both directions: one
 * `eth_getBlockReceipts` (1,000 credits) would look as cheap as
 * one `eth_chainId` (5), and a 500-item batch of `eth_chainId`
 * that the upstream accepts whole would be throttled as if it
 * cost 500 standard calls. Every claimed method is affordable
 * inside the 2,000-credit capacity: the most expensive,
 * `eth_getBlockReceipts` at 1,000, spends half of it.
 *
 * The bucket does not model the daily quota. The free tier
 * allows 3,000,000 credits per account per day (documented;
 * the exhaustion error was not observed live) — about 37,500
 * standard calls or 11,700 `eth_getLogs` calls a day across all
 * five networks. Buckets in this codebase model rates, so the
 * quota is spent invisibly: the per-network buckets keep
 * admitting requests at 500 credits per second until the day's
 * credits run out, and what the upstream answers then is
 * unmeasured. Budget accordingly: treat a free account as a
 * daily allowance shared by every chain, not as standing
 * capacity.
 *
 * Batches are charged per item (each item's own credit cost),
 * never as one request: the upstream admits batch items against
 * the same credit bucket, cutting the tail of an expensive batch
 * while the head succeeds. Archive reads are currently priced
 * the same as recent reads, so no depth surcharge appears here.
 */
export const INFURA_COSTS: CostTable = {
  // Standard reads: the fallback for every claimed namespace.
  "eth_*": 80,
  "net_*": 80,
  "web3_*": 80,
  // Cheap methods at 5 credits.
  eth_chainId: 5,
  eth_syncing: 5,
  eth_mining: 5,
  eth_hashrate: 5,
  eth_protocolVersion: 5,
  net_version: 5,
  net_listening: 5,
  // Filter polling and log reads.
  eth_getFilterChanges: 140,
  eth_getLogs: 255,
  eth_getFilterLogs: 255,
  // Proofs and block-indexed lookups at 150 credits.
  eth_getProof: 150,
  eth_getBlockTransactionCountByNumber: 150,
  eth_getBlockTransactionCountByHash: 150,
  eth_getTransactionByBlockNumberAndIndex: 150,
  eth_getTransactionByBlockHashAndIndex: 150,
  eth_getUncleCountByBlockNumber: 150,
  eth_getUncleCountByBlockHash: 150,
  eth_getUncleByBlockNumberAndIndex: 150,
  eth_getUncleByBlockHashAndIndex: 150,
  // Estimation and blob pricing at 300 credits.
  eth_estimateGas: 300,
  eth_blobBaseFee: 300,
  // Whole-block receipts at 1,000 credits: half the bucket.
  eth_getBlockReceipts: 1000,
}
