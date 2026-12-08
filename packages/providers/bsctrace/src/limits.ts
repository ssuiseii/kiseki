/**
 * BSCTrace declares no `eth_getLogs` limit profile: it serves the
 * canonical namespace over HTTP (`bsctrace_*` methods) and does not
 * serve raw `eth_getLogs` at all, so the dispatcher never picks it for
 * a log range. An empty profile list is the honest declaration — never
 * an invented number. (Its `contract/getLogs` endpoint returns ABI, not
 * logs — see the research note — so it is not a substitute either.)
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export const BSCTRACE_LIMITS: readonly MethodLimitProfile[] = []
