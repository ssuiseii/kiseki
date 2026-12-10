# Chains

Which methods exist on a chain depends on that chain and on the gateway's configuration. Check this page before a first call on a chain you have not used before. A method that works on one chain can be `-32601` (method not supported) or `-32006` (no healthy provider) on another.

Chain names in requests and results are Kiseki names (`ethereum`, `base`, `bsc`, …). Short aliases (`eth`, `bnb`, `matic`, …) are rejected in canonical params.

## Chains with all twelve canonical methods

These chains serve all 12 `kiseki_*` methods, plus standard `eth_*` methods:

| Chain | Standard `eth_*` | Canonical methods |
| --- | --- | --- |
| `ethereum` | yes | All 12 |
| `base` | yes | All 12 |
| `polygon` | yes | All 12 |
| `arbitrum` | yes | All 12 |
| `optimism` | yes | All 12 |

`arbitrum-one` is the same chain id as `arbitrum` (42161), but a different Kiseki chain name with different coverage: only the 8 Blockscout canonical methods, no standard `eth_*` methods.

## `bsc`: eight canonical methods, a different eight

`bsc` serves 8 of the 12 canonical methods, plus standard `eth_*` methods. Blockscout does not serve BSC at all, so the methods only Blockscout serves are unavailable there.

The eight available on `bsc` are:

- `kiseki_getTokenTransfers`
- `kiseki_getTransactionsByAddress`
- `kiseki_getAccountBalance`
- `kiseki_getNativeBalance`
- `kiseki_getTokenPrice`
- `kiseki_getNFTsByOwner`
- `kiseki_getNFTMetadata`
- `kiseki_getTransactionByHash`

The four unavailable on `bsc` answer `-32601`:

- `kiseki_getInternalTransactionsByAddress`
- `kiseki_getInternalTransactionsByTransaction`
- `kiseki_getBlockByNumber`
- `kiseki_getAddressCounters`

## Chains with eight canonical methods

These chains serve 8 of the 12 canonical methods, and no standard `eth_*` methods, with the standard provider set (a generic provider configured for the chain could add standard methods):

| Chain | Standard `eth_*` | Canonical methods |
| --- | --- | --- |
| `zksync` | no | 8 (see below) |
| `avalanche` | no | 8 |
| `gnosis` | no | 8 |
| `linea` | no | 8 |
| `scroll` | no | 8 |
| `mantle` | no | 8 |
| `blast` | no | 8 |
| `mode` | no | 8 |
| `zora` | no | 8 |
| `sepolia` | no | 8 |
| `base-sepolia` | no | 8 |
| `optimism-sepolia` | no | 8 |
| `arbitrum-sepolia` | no | 8 |
| `polygon-amoy` | no | 8 |

The last five are testnets.

## Which four methods are missing on the eight-method chains

On the Blockscout-only chains above, these four methods are unavailable and answer `-32601`:

- `kiseki_getAccountBalance`
- `kiseki_getTokenPrice`
- `kiseki_getNFTsByOwner`
- `kiseki_getNFTMetadata`

The eight methods available on the Blockscout-only chains are:

- `kiseki_getTokenTransfers`
- `kiseki_getTransactionsByAddress`
- `kiseki_getNativeBalance`
- `kiseki_getInternalTransactionsByAddress`
- `kiseki_getInternalTransactionsByTransaction`
- `kiseki_getTransactionByHash`
- `kiseki_getBlockByNumber`
- `kiseki_getAddressCounters`

## Traces

`trace_block`, `trace_transaction`, `trace_filter`, and `debug_traceTransaction` are standard methods, not canonical ones. They are served only on `ethereum`, `optimism`, and `bsc`, and only on gateways where a trace-capable provider is configured — on any other chain, or on a gateway without one, they answer `-32601`. `debug_traceTransaction` requires a tracer in params, e.g. `params: ["0x…", {"tracer": "callTracer"}]`; without one the call fails. `callTracer` works on all three chains; `prestateTracer` has only been verified on `ethereum`.
