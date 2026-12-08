/** BSCTrace declares no provider-specific capability signature: the
 * generic fallback table in @kiseki/engine handles its errors. */

import type { CapabilityErrorMatcher } from "@kiseki/engine"

export const matchBsctraceCapability: CapabilityErrorMatcher = () => null
