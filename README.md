# Kiseki

**A self-hosted, multi-provider EVM JSON-RPC gateway.**

Kiseki provides a single endpoint for your EVM applications, routing requests across configurable node providers and block explorers. It normalizes provider-specific behavior, manages quotas and health, and delivers consistent JSON-RPC responses.


## Features

### Unified RPC endpoint

Route standard `eth_*` methods through multiple upstream node providers using a single endpoint. Configure providers and supported chains in YAML without changing your client configuration.

### Reliable log queries

`eth_getLogs` requests are automatically split into manageable chunks, dispatched across available providers, and merged into a standard JSON-RPC response.

* Provider-specific block-range and result limits are handled internally.

* Failed chunks are split and retried when a provider reports a limit error.

* Results are merged, sorted, and deduplicated.

* Rate-limited or unhealthy providers are skipped in favor of available alternatives.

A request can span up to 100 blocks. Clients such as Foundry receive standard JSON-RPC responses rather than Kiseki-specific instructions to retry smaller ranges.

### Canonical methods

Kiseki exposes thirteen `kiseki_*` methods that normalize explorer and account data across providers:

* `kiseki_getTransactionsByAddress`

* `kiseki_getTransactionByHash`

* `kiseki_getTokenTransfers`

* `kiseki_getInternalTransactionsByAddress`

* `kiseki_getInternalTransactionsByTransaction`

* `kiseki_getNativeBalance`

* `kiseki_getAccountBalance`

* `kiseki_getTokenPrice`

* `kiseki_getNFTsByOwner`

* `kiseki_getNFTMetadata`

* `kiseki_getBlockByNumber`

* `kiseki_getAddressCounters`

* `kiseki_getContractCreation`

Canonical methods provide consistent response shapes regardless of the upstream provider.

Lists are returned newest-first. Balance queries return complete results or fail explicitly, never silently partial data. Tokens without an available price return the same error across providers: `-32603` (`price_not_available`).

### Provider-aware quotas and health

Each provider declares its own rate limits, request costs, and capabilities. Kiseki tracks usage, manages cooldowns, and automatically fails over to another ready provider.

Requests that cannot be served fail promptly instead of waiting indefinitely. When all providers are temporarily unavailable, Kiseki waits for the earliest provider to recover, up to 30 seconds per log-query chunk.

### Simple authentication

Authenticate requests using a key in the URL path:

```text
POST /{chain}/{key}
```

No Bearer token headers are required.

### Architecture

```mermaid
flowchart TB
    client(["Client"])
    gateway["POST /{chain}/{key}"]

    subgraph gateway_layer["Gateway · Hono + Cordis"]
        direction TB
        auth["Authentication"]
        routing["Routing · Configuration · HTTP"]
        auth --- routing
    end

    subgraph engine_layer["Engine"]
        direction TB
        registry["Registry · Quotas"]
        dispatch["Planner · Dispatcher"]
        health["Provider health"]
        registry --> dispatch
        dispatch --- health
    end

    subgraph provider_layer["Provider plugins"]
        direction LR
        alchemy["Alchemy"]
        ankr["Ankr"]
        blockscout["Blockscout"]
        bsctrace["BSCTrace"]
        chainnodes["Chainnodes"]
        generic["Generic"]
        infura["Infura"]
        nodeflare["Nodeflare"]
        tatum["Tatum"]
    end

    upstream[("Upstream APIs")]

    client --> gateway
    gateway --> gateway_layer
    gateway_layer --> engine_layer

    engine_layer --> alchemy
    engine_layer --> ankr
    engine_layer --> blockscout
    engine_layer --> bsctrace
    engine_layer --> chainnodes
    engine_layer --> generic
    engine_layer --> infura
    engine_layer --> nodeflare
    engine_layer --> tatum

    alchemy --> upstream
    ankr --> upstream
    blockscout --> upstream
    bsctrace --> upstream
    chainnodes --> upstream
    generic --> upstream
    infura --> upstream
    nodeflare --> upstream
    tatum --> upstream
```

Kiseki is built around a provider-agnostic engine and a plugin-based provider system.

Each provider is a Cordis plugin that owns its configuration and declares its capabilities, including maximum block ranges, result limits, archive support, and provider-specific error recognition.

The engine consumes these declarations generically. It contains no provider-specific branches, so adding a provider means implementing its plugin and capability profile rather than modifying the routing engine.

### Request dispatch

For `eth_getLogs`, the dispatcher divides the requested range into 10-block chunks and executes them in parallel across ready providers.

When a provider reports a query-limit error, the affected chunk is split in half and retried. Rate-limited or unhealthy providers are excluded from subsequent dispatches.

If no provider is ready, Kiseki waits for the earliest available provider to recover, up to 30 seconds per chunk. If the request still cannot be served, Kiseki returns `-32005` with a `Retry-After` hint.

### Providers

| Provider   | Type                    | Supported methods                                                                                |
| ---------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| Alchemy    | Node RPC                | Standard eth_* methods on Ethereum, Base, Arbitrum, and Polygon                                  |
| Ankr       | Node RPC + Advanced API | Standard methods and 6 canonical methods on Ethereum, Base, BSC, Polygon, Arbitrum, and Optimism |
| Blockscout | Explorer                | 9 canonical methods; see defaults.ts for supported chains                                        |
| BSCTrace   | Explorer                | 7 canonical methods on BSC                                                                       |
| Chainnodes | Node RPC                | Standard eth_* methods on Ethereum, Base, and Optimism                                           |
| dRPC       | Node RPC                | Standard eth_* and trace_* methods, plus debug_traceTransaction, on Ethereum, BSC, and Optimism |
| Generic    | JSON-RPC endpoint       | Standard methods through a configurable url_template                                             |
| Infura     | Node RPC                | Standard eth_* methods on Ethereum, BSC, Arbitrum, Optimism, and Polygon                         |
| Nodeflare  | Node RPC                | Standard eth_* methods, plus internal transactions by transaction, on Ethereum and BSC          |
| Tatum      | Node RPC                | Standard eth_* and trace_* methods, plus internal transactions by transaction, on Ethereum and BSC |

## Getting started

### Requirements

* Node.js 24

* pnpm 10

### Installation

```sh
pnpm install
cp apps/gateway/kiseki.example.yaml kiseki.yaml
```

### Configuration

Edit `kiseki.yaml` to configure your providers and the chains they serve.

API keys should be supplied through environment variable references rather than stored directly in the configuration file.

```yaml
server:
  host: "127.0.0.1"
  port: 8181
  auth:
    methods: ["path"]
    keys:
      - label: "local"
        token: "${KISEKI_KEY}"

blocked_methods: []

plugins:
  - package: "@kiseki/alchemy"
    config:
      apikeys: ["${ALCHEMY_KEY}"]
      chains: ["ethereum", "base"]

  - package: "@kiseki/ankr"
    config:
      apikeys: ["${ANKR_KEY}"]
      chains: ["ethereum", "base", "bsc"]

  - package: "@kiseki/bsctrace"
    config:
      apikeys: []
      chains: ["bsc"]
```

Set the environment variables referenced by your configuration before starting the gateway:

```sh
export KISEKI_KEY="..."
export ALCHEMY_KEY="..."
export ANKR_KEY="..."
```

`KISEKI_KEY` is the authentication key used by clients in the URL path.

The `blocked_methods` option rejects specified JSON-RPC methods before any upstream request is made.

### Running Kiseki

Start the gateway in development mode:

```sh
pnpm run dev
```

Or build and run the production version:

```sh
pnpm run start
```

By default, the gateway listens on `127.0.0.1:8181`.

### CLI options

```sh
pnpm run start --config /home/horikita/kiseki/kiseki.yaml --port 8181 --host 127.0.0.1
```

Do not put a literal `--` separator before the flags: the CLI
rejects it as an unknown argument. The config path must be
absolute (or `../../kiseki.yaml` from the repo root): `pnpm
--filter` runs with `apps/gateway` as the working directory, so a
relative `kiseki.yaml` fails with `ENOENT`.

Expand the configuration with tokens redacted:

```sh
pnpm run start --expand
```

The `--watch` option enables live plugin reloading. It requires Node.js `--expose-internals`, which is already enabled by the `dev` and `start` scripts.

Check gateway health:

```sh
curl http://127.0.0.1:8181/healthz
```

A healthy gateway responds with:

```json
{"ok": true}
```

### Usage

All requests use the same endpoint format:

```text
http://127.0.0.1:8181/{chain}/{key}
```

### Standard JSON-RPC

Query the current block number:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
```

### Canonical methods

Retrieve token transfers for an address, ordered newest-first:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"kiseki_getTokenTransfers","params":[{"address":"0x0000000000000000000000000000000000000000"}]}'
```

### Log queries

Query up to 100 blocks in a single request. Kiseki handles chunking and provider-specific limits internally:

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x0","toBlock":"0x63","address":"0x0000000000000000000000000000000000000000"}]}'
```

### Development

Run the test suite:

```sh
pnpm test
```

Typecheck all packages:

```sh
pnpm typecheck
```

Build all packages:

```sh
pnpm build
```

### Project structure

```text
apps/
  gateway/        HTTP gateway, configuration, authentication, routing

packages/
  engine/         Routing, quotas, registry, log planner/dispather, canonical-method contract
  providers/      Alchemy, Ankr, Blockscout, BSCTrace, Chainnodes, dRPC, generic, Infura, Nodeflare, Tatum
  testkit/        Shared provider test harness
```

### Project status

Kiseki is under active development.

Current version: `0.1.0`
