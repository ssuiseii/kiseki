# Configuration

Kiseki is configured with one YAML file, `kiseki.yaml` by default
(`--config` overrides the path). The full example lives at
`apps/gateway/kiseki.example.yaml`.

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

## `server`

| Field | Default | Meaning |
| --- | --- | --- |
| `host` | `127.0.0.1` | Interface to listen on. |
| `port` | `8181` | Port to listen on. Overridable per run with `--port`. |
| `auth.methods` | `["path"]` | Auth schemes. Only `path` exists: the client key goes in the URL (`POST /{chain}/{key}`). |
| `auth.keys` | `[]` | Client keys. Each entry has a `label` (a name for logs) and a `token` (the key clients put in the URL). A request with an unknown key is rejected with `-32000`. |

## `blocked_methods`

A list of method patterns rejected before any upstream call is
made (and before any quota is charged). Patterns use `*` as a
wildcard, e.g. `eth_sendRawTransaction` or `debug_*`. A provider
whose methods overlap a blocked pattern cannot register at all —
the gateway fails to start instead of starting half-configured.

## `plugins`

One entry per provider. `package` is the provider package name
(`@kiseki/alchemy`, `@kiseki/ankr`, `@kiseki/blockscout`,
`@kiseki/bsctrace`, `@kiseki/generic`); `config` is that
provider's own configuration. Each provider validates its own
`config` — a bad provider slice fails gateway startup, and the
error names the provider.

### Named providers (Alchemy, Ankr, Blockscout, BSCTrace)

| Field | Required | Meaning |
| --- | --- | --- |
| `apikeys` | No (default `[]`) | API keys for the provider. Multiple keys share the load; each key gets its own label (`a`, `b`, …) and its own quota bucket. A provider with no keys is an error unless it is keyless (none of the built-in providers is). |
| `chains` | Yes (at least 1) | Kiseki chain names this instance serves. Must be chains the provider supports — see [chains.md](chains.md). |
| `timeout_ms` | No | Per-instance timeout override, in milliseconds. |

The remaining defaults (endpoint URLs, method patterns, cost
tables, rate-limit buckets) come from the provider package itself.

### Generic provider

The generic provider has no built-in endpoints: everything comes
from its config. Use it for any JSON-RPC endpoint Kiseki does not
have a dedicated package for.

| Field | Required | Meaning |
| --- | --- | --- |
| `apikeys` | Yes (at least 1) | API keys, substituted into `url_template`. |
| `chains` | Yes (at least 1) | Kiseki chain names this instance serves. |
| `url_template` | Yes | Endpoint URL. `{apikey}` is replaced with the key when the request is sent; the chain is part of the URL itself (one instance per chain), not a placeholder. |
| `methods` | Yes (at least 1) | Method patterns this instance serves, e.g. `["eth_*"]`. |
| `archive` | No (default `false`) | Whether this endpoint serves archive (old-block) reads. |
| `timeout_ms` | No | Per-instance timeout override, in milliseconds. |

```yaml
plugins:
  - package: "@kiseki/generic"
    config:
      apikeys: ["${MY_NODE_KEY}"]
      chains: ["zksync"]
      url_template: "https://my-node.example/rpc/zksync/{apikey}"
      methods: ["eth_*"]
      archive: false
```

A generic provider declares no `eth_getLogs` limit profile, so the
planner treats it conservatively (10-block chunks) — see
[getlogs.md](getlogs.md).

## Secrets: `${VAR}`

Any string in the file may reference an environment variable as
`${VAR}`. A missing variable is fatal: the gateway refuses to
start rather than starting with a broken config. **Never put a raw
token in the file** — use `${VAR}` and set the variable in the
environment. Tokens are collected for redaction: `--expand` prints
the loaded config with every token replaced by `[redacted]`.

## CLI flags

```sh
pnpm run start -- --config kiseki.yaml --port 8181 --host 127.0.0.1
pnpm run start -- --expand   # print the redacted config, then exit
pnpm run start -- --watch    # enable live plugin reloading
```

| Flag | Meaning |
| --- | --- |
| `--config <path>` | Config file (default `kiseki.yaml`). |
| `--port <n>` | Listen port (default: from config, `8181`). |
| `--host <addr>` | Listen host (default: from config, `127.0.0.1`). |
| `--watch` | Enable Cordis file watching for live plugin reloads. |
| `--expand` | Print the config with tokens redacted, then exit. |
| `--help`, `--version` | Print help / version, then exit. |
