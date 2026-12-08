/**
 * Generic declares no limit profile: its limits come entirely from the
 * operator's config, so the planner uses its conservative fallback
 * (10 blocks) and the engine's generic limit matcher. A future
 * config-driven profile can be added here without touching the engine.
 */

import type { MethodLimitProfile } from "@kiseki/engine"

export const GENERIC_LIMITS: readonly MethodLimitProfile[] = []
