/**
 * Group shapes handed from the router (level 1) to an upstream adapter
 * (level 2): a batch of items for one chain, routed to one provider.
 */

import type { JsonRpcId } from "./jsonrpc.js"
import type { Logger } from "./logger.js"

export type GroupItem = {
  /** Index in the client's original request array — the merge key. */
  originalIndex: number
  id: JsonRpcId
  method: string
  params: unknown[]
  /**
   * Whether the classifier judged this item to touch historical state.
   * Carried internally: it only widens the capability-mismatch
   * signature ("block not found" is a mismatch for historical queries only).
   * Not part of the public taxonomy.
   */
  historical: boolean
}

export type Group = {
  chain: string
  items: GroupItem[]
  needsArchive: boolean
  idempotency: "READ" | "NON_IDEMPOTENT"
  /** Timeout for one attempt, from the classifier. */
  timeoutMs: number
  /**
   * Provider flag `counts_batch_as_one_request`. A group spans several candidate
   * upstreams, so this is only a hint: the adapter's own instance config wins —
   * a provider that bills per HTTP call charges the single most expensive item,
   * not the sum.
   */
  countsBatchAsOne?: boolean
}

export type AttemptCtx = {
  /** 0-based attempt counter for this (upstream, group) pair. */
  attempt: number
  logger: Logger
  now(): number
}
