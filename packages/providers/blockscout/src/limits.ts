/**
 * Blockscout declares no `eth_getLogs` limit profile: it serves the
 * canonical namespace over HTTP (`blockscout_*` methods) and does not
 * serve raw `eth_getLogs` at all, so the dispatcher never picks it for
 * a log range. An empty profile list is the honest declaration — never
 * an invented number.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export const BLOCKSCOUT_LIMITS: readonly MethodLimitProfile[] = []
