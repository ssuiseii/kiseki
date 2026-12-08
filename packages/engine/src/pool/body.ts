/** JSON-RPC request-body builders, split out of the old pool.ts. */

import type { HttpRequestDescriptor } from "../canonical/namespace.js"
import type { Group } from "../types/group.js"
import type { OutboundItem } from "./types.js"

/**
 * Base URL + relative path + query, with values URL-encoded. The base comes
 * from the instance's `url_template` (the `{apikey}` placeholder, if any, was
 * already substituted); the path and query come from the translation.
 */
export const buildHttpUrl = (base: string, http: HttpRequestDescriptor): string => {
  const trimmedBase = base.endsWith("/") ? base.slice(0, -1) : base
  const path = http.path.startsWith("/") ? http.path : `/${http.path}`
  const query =
    http.query === undefined ? "" : `?${new URLSearchParams(http.query).toString()}`
  return `${trimmedBase}${path}${query}`
}

/**
 * Absolute `Referer` for a browser-header upstream, built from the request's
 * own origin plus the page path the translation named (e.g. `/address/0x…`).
 */
export const refererFor = (url: string, refererPath: string): string => {
  const path = refererPath.startsWith("/") ? refererPath : `/${refererPath}`
  try {
    return `${new URL(url).origin}${path}`
  } catch {
    return path
  }
}

/**
 * Single item → object; batch → array. Ids are passed through untouched.
 *
 * Works from the OUTBOUND view of a group, which is the client's items unless a
 * canonical translation rewrote method/params (`prepare`).
 */
export const buildRequests = (items: readonly OutboundItem[]): unknown => {
  const requests = items.map((outbound) => ({
    jsonrpc: "2.0",
    id: outbound.item.id,
    method: outbound.method,
    params: outbound.params,
  }))
  return requests.length === 1 ? requests[0] : requests
}

/** Same body, built straight from a group whose items are all sent as-is. */
export const buildBody = (group: Group): unknown =>
  buildRequests(group.items.map((item) => ({ item, method: item.method, params: item.params })))

