# Chains

Which providers serve a chain, and which canonical methods exist on
it, depends on the providers configured for that chain. This page
describes the built-in providers; the `chains` list in each
provider's config narrows it further (see [config.md](config.md)).

## Providers and their chains

| Provider | Chains | Serves |
| --- | --- | --- |
| Alchemy | `ethereum`, `base`, `arbitrum`, `polygon` | Standard `eth_*` methods only. |
| Ankr | `ethereum`, `base`, `bsc`, `polygon`, `arbitrum`, `optimism` | Standard `eth_*` methods, plus 6 canonical methods. |
| Blockscout | Every chain in its chain-id table (below) | 9 canonical methods. No standard methods. |
| BSCTrace | `bsc` | 7 canonical methods. No standard methods. |
| dRPC | `ethereum`, `bsc`, `optimism` | Standard `eth_*` and `trace_*` methods, plus `debug_traceTransaction`. Archive on Ethereum and Optimism, not on BSC. |
| Generic | As configured | Standard methods, whatever `methods` its config lists. |

Blockscout's chain-id table covers 20 chains: `ethereum`,
`optimism`, `arbitrum`, `arbitrum-one`, `base`, `polygon`, `zksync`,
`avalanche`, `gnosis`, `linea`, `scroll`, `mantle`, `blast`,
`mode`, `zora`, `sepolia`, `base-sepolia`, `optimism-sepolia`,
`arbitrum-sepolia`, `polygon-amoy`. It reaches them through the
universal host (`api.blockscout.com/{chainId}`), plus a public
per-instance host for Ethereum (`eth.blockscout.com`) and Base
(`base.blockscout.com` — public-only: the universal host is not a
useful candidate there). Blockscout does not serve BSC — BSC is
covered by Ankr and BSCTrace instead.

## Canonical methods by provider

| Method | Ankr | Blockscout | BSCTrace |
| --- | --- | --- | --- |
| `kiseki_getTokenTransfers` | yes | yes | yes |
| `kiseki_getTransactionsByAddress` | yes | yes | yes |
| `kiseki_getAccountBalance` | yes | — | yes |
| `kiseki_getNativeBalance` | — | yes | yes |
| `kiseki_getTokenPrice` | yes | — | yes |
| `kiseki_getNFTsByOwner` | yes | — | — |
| `kiseki_getNFTMetadata` | yes | — | — |
| `kiseki_getInternalTransactionsByAddress` | — | yes | — |
| `kiseki_getInternalTransactionsByTransaction` | — | yes | — |
| `kiseki_getTransactionByHash` | — | yes | yes |
| `kiseki_getBlockByNumber` | — | yes | — |
| `kiseki_getAddressCounters` | — | yes | — |
| `kiseki_getContractCreation` | — | yes | yes |

## Per-chain summary

| Chain | Standard `eth_*` | Canonical methods | Notes |
| --- | --- | --- | --- |
| `ethereum` | Alchemy, Ankr, dRPC | All 13 (Ankr + Blockscout) | |
| `base` | Alchemy, Ankr | All 13 (Ankr + Blockscout) | Blockscout is public-host only. |
| `bsc` | Ankr, dRPC | 9 (Ankr + BSCTrace) | Blockscout does not serve BSC. The 4 Blockscout-only methods (`kiseki_getInternalTransactionsByAddress`, `kiseki_getInternalTransactionsByTransaction`, `kiseki_getBlockByNumber`, `kiseki_getAddressCounters`) are unavailable. |
| `polygon` | Alchemy, Ankr | All 13 (Ankr + Blockscout) | |
| `arbitrum` | Alchemy, Ankr | All 13 (Ankr + Blockscout) | `arbitrum-one` is the same chain (id 42161). |
| `optimism` | Ankr, dRPC | All 13 (Ankr + Blockscout) | No Alchemy instance. |
| `zksync` | — | 9 (Blockscout) | No standard node provider: standard methods need a generic provider configured for the chain. |
| `avalanche`, `gnosis`, `linea`, `scroll`, `mantle`, `blast`, `mode`, `zora` | — | 9 (Blockscout) | Blockscout only, universal host. |
| `sepolia`, `base-sepolia`, `optimism-sepolia`, `arbitrum-sepolia`, `polygon-amoy` | — | 9 (Blockscout) | Testnets, Blockscout only. |

"All 13" means the union of Ankr's 6 and Blockscout's 9 canonical
methods covers the whole canonical namespace on that chain: the two
providers overlap on `kiseki_getTokenTransfers` and
`kiseki_getTransactionsByAddress`, so 6 + 9 − 2 = 13. On BSC the
union of Ankr's 6 and BSCTrace's 7 is 9, because they overlap on
four methods. Where only Blockscout serves a chain, the 4 methods
only Ankr serves
(`kiseki_getAccountBalance`, `kiseki_getTokenPrice`,
`kiseki_getNFTsByOwner`, `kiseki_getNFTMetadata`) are unavailable.

Chain names in requests and canonical results are Kiseki names
(`ethereum`, `base`, `bsc`, …). Provider aliases (`eth`, `bnb`,
`matic`, …) are rejected in canonical params.
