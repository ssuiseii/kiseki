# `eth_getLogs`

`eth_getLogs` returns event logs for a block range. One request covers at most 100 blocks, no matter the filter. Within the ceiling, Kiseki answers with a normal JSON-RPC result — never an error telling you to retry smaller. A request over the ceiling fails pre-flight with `-32602` instead (see Limits below).

## Limits

| Limit | Value |
| --- | --- |
| Max range per request | 100 blocks |
| Max logs in the result | 100,000 |

A request over the ceiling fails pre-flight with `-32602` and no upstream call is made. `data.reason` names the limit: `range_too_large`, `call_budget_exceeded`, or `log_ceiling_exceeded` — see `errors.md`. Split the range into smaller requests and retry.

`fromBlock` after `toBlock` also fails with `-32602`.

## If a request fails

- `-32602` with a `range_too_large`, `call_budget_exceeded`, or `log_ceiling_exceeded` reason: split the range into smaller requests and retry.
- `-32005` with HTTP 429 + `Retry-After`: the gateway is rate limited. Wait the `Retry-After` delay, then retry the same request.

## Example

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs",
       "params":[{"fromBlock":"0x0","toBlock":"0x63",
                  "address":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}]}'
```

`0x0`–`0x63` is exactly 100 blocks, so this request is served. A range of 101 blocks is rejected with `-32602`, `data.reason: "range_too_large"`.
