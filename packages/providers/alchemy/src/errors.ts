import { isMethodNotFound, type CapabilityErrorMatcher } from "@kiseki/engine"

/**
 * Free-tier method refusal, e.g. trace_* and debug_* on a Free tier account
 * ("trace_block is not available on the Free tier - upgrade to Pay As You Go,
 * or Enterprise for access."). Anchored on the message content, not the code.
 */
const FREE_TIER_METHOD_PATTERN = / is not available on the free tier/

/**
 * Method refusal naming the network, e.g. "Unsupported method: eth_coinbase on
 * ETH_MAINNET" and "net_peerCount is not available on the ETH_MAINNET..." (the
 * note records that message truncated, so the match is not end-anchored).
 * Requiring the underscore-shaped network token keeps it conservative; a bare
 * "not available" without it stays null.
 */

/**
 * Method refusal naming the network, e.g. "Unsupported method: eth_coinbase on
 * ETH_MAINNET" and "net_peerCount is not available on the ETH_MAINNET..." (the
 * note records that message truncated, so the match is not end-anchored).
 * Requiring the underscore-shaped network token keeps it conservative; a bare
 * "not available" without it stays null.
 */
const UNSUPPORTED_METHOD_PATTERN =
  /(?:unsupported method: .+|is not available) on (?:the )?[a-z]+_[a-z]+/

export const matchAlchemyCapability: CapabilityErrorMatcher = (error) => {
  if (isMethodNotFound(error)) return "method"
  const message = error.message.toLowerCase()
  // Match on message content: -32600 alone proves nothing about the method, so
  // the code by itself is not enough (see the block comment above).
  if (error.code === -32600) {
    if (FREE_TIER_METHOD_PATTERN.test(message)) return "method"
    if (UNSUPPORTED_METHOD_PATTERN.test(message)) return "method"
    // Not a method refusal → not mine.
    return null
  }
  // No Alchemy-specific archive signature beyond the generic ones; returning null
  // means "not mine", and composeMatchers then runs the generic table.
  return null
}
