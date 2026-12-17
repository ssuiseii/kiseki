# Chains

Which methods exist on a chain depends on that chain and on the gateway's configuration. Check this page before a first call on a chain you have not used before. A method that works on one chain can be `-32601` (method not supported) or `-32006` (no healthy provider) on another.

Chain names in requests and results are Kiseki names (`ethereum`, `base`, `bsc`, …). Short aliases (`eth`, `bnb`, `matic`, …) are rejected in canonical params.

## Chains with all thirteen canonical methods

These chains serve all 13 `kiseki_*` methods, plus standard `eth_*` methods:

| Chain | Standard `eth_*` | Canonical methods |
| --- | --- | --- |
| `ethereum` | yes | All 13 |
| `base` | yes | All 13 |
| `polygon` | yes | All 13 |
| `arbitrum` | yes | All 13 |
| `optimism` | yes | All 13 |

`arbitrum-one` is the same chain id as `arbitrum` (42161), but a different Kiseki chain name with different coverage: only 9 canonical methods, no standard `eth_*` methods.

## `bsc`: ten canonical methods

`bsc` serves 10 of the 13 canonical methods, plus standard `eth_*` methods. The three methods missing there are the ones no provider on this gateway serves on BSC.

The ten available on `bsc` are:

- `kiseki_getTokenTransfers`
- `kiseki_getTransactionsByAddress`
- `kiseki_getAccountBalance`
- `kiseki_getNativeBalance`
- `kiseki_getTokenPrice`
- `kiseki_getNFTsByOwner`
- `kiseki_getNFTMetadata`
- `kiseki_getTransactionByHash`
- `kiseki_getContractCreation`
- `kiseki_getInternalTransactionsByTransaction`

`kiseki_getInternalTransactionsByTransaction` on `bsc` needs a trace-capable provider configured on the gateway; without one it answers `-32601` like the missing methods below.

The three unavailable on `bsc` answer `-32601`:

- `kiseki_getInternalTransactionsByAddress`
- `kiseki_getBlockByNumber`
- `kiseki_getAddressCounters`

## Chains with nine canonical methods

These chains serve 9 of the 13 canonical methods, and no standard `eth_*` methods, with the standard provider set (a generic provider configured for the chain could add standard methods):

| Chain | Standard `eth_*` | Canonical methods |
| --- | --- | --- |
| `zksync` | no | 9 (see below) |
| `avalanche` | no | 9 |
| `gnosis` | no | 9 |
| `linea` | no | 9 |
| `scroll` | no | 9 |
| `mantle` | no | 9 |
| `blast` | no | 9 |
| `mode` | no | 9 |
| `zora` | no | 9 |
| `sepolia` | no | 9 |
| `base-sepolia` | no | 9 |
| `optimism-sepolia` | no | 9 |
| `arbitrum-sepolia` | no | 9 |
| `polygon-amoy` | no | 9 |

The last five are testnets.

## Which four methods are missing on the nine-method chains

On the nine-method chains above, these four methods are unavailable and answer `-32601`:

- `kiseki_getAccountBalance`
- `kiseki_getTokenPrice`
- `kiseki_getNFTsByOwner`
- `kiseki_getNFTMetadata`

The nine methods available on those chains are:

- `kiseki_getTokenTransfers`
- `kiseki_getTransactionsByAddress`
- `kiseki_getNativeBalance`
- `kiseki_getInternalTransactionsByAddress`
- `kiseki_getInternalTransactionsByTransaction`
- `kiseki_getTransactionByHash`
- `kiseki_getBlockByNumber`
- `kiseki_getAddressCounters`
- `kiseki_getContractCreation`

## Traces

`trace_block`, `trace_transaction`, `trace_filter`, and `debug_traceTransaction` are standard methods, not canonical ones. With the standard provider set, `trace_*` is served on `ethereum`, `optimism`, `bsc`, and `base`; `debug_traceTransaction` is served on those four plus `polygon`. All of them also need a trace-capable provider configured on the gateway — on any other chain, or on a gateway without one, they answer `-32601`. `debug_traceTransaction` takes an optional tracer in params, e.g. `params: ["0x…", {"tracer": "callTracer"}]`; without one it returns raw struct logs, which are large (megabytes for a complex transaction) and may fail on some gateways. `callTracer` is the safe default; `prestateTracer` has only been verified on `ethereum`.
