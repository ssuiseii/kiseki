# Methods

Kiseki serves two kinds of methods over the same endpoint,
`POST /{chain}/{key}` with a JSON-RPC 2.0 body:

- **Standard methods** (`eth_*`) are proxied to the node providers
  configured for the chain. Kiseki does not reinterpret them.
- **Canonical methods** (`kiseki_*`) unify explorer data into one
  shape, identical from every provider that serves them.

```sh
curl -X POST "http://127.0.0.1:8181/ethereum/$KISEKI_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
```

## Shared rules

These apply to every method:

- Requests are JSON-RPC 2.0: `{"jsonrpc":"2.0","id":1,
  "method":"...","params":[...]}`. The `id` is echoed in the
  response. A malformed body (not JSON, not an object, no `method`
  string) is rejected with `-32600`.
- A method no configured provider serves is rejected before any
  upstream call, with `-32601` and
  `data: {chain, method, cap}`.
- Upstream errors for standard methods pass through verbatim.
  Kiseki only adds its own errors for routing, limits, and canonical
  mapping — see [errors.md](errors.md).

### Canonical methods only

- `params` is an array with exactly one object:
  `params: [{address: "0x…"}]`.
- Params are **strict**: an unknown field is invalid params
  (`-32602`), never silently dropped.
- Addresses in results are **lowercase**. Hex quantities are
  **minimal** (`0x` + no leading zeros, `0x0` for zero).
- Token and native amounts are `{value, valueRaw}`. `value` is the
  human-readable decimal string (raw divided by the token decimals);
  `valueRaw` is the raw integer as minimal hex. Amounts are always
  strings — a uint256 does not fit in a JSON number.
- Lists ordered by block are **newest-first**: `blockNumber`
  descending, then `transactionIndex`, `logIndex`, `index`
  descending. (`kiseki_getNFTsByOwner` and the token list in
  `kiseki_getAccountBalance` have no block field and keep upstream
  order.)
- Paging is `nextPage`: an opaque string, or `null` when there is no
  further page. Pass it back unchanged. `pageSize` is 1–1000.
- A block reference is a tag (`latest`, `earliest`, `pending`,
  `safe`, `finalized`) or a hex quantity (`0x…`).
- `chain` in a response is the Kiseki chain name (`ethereum`,
  `base`, `bsc`, …), never a provider alias (`eth`, `bnb`, …).
- Canonical transactions carry **no `nonce`** — one provider cannot
  supply it, so it would make the same transaction a different shape
  per provider. Use standard `eth_getTransactionByHash` when you
  need a nonce.

## Standard methods

Any standard JSON-RPC method a configured node provider supports
works, for example:

| Method | Notes |
| --- | --- |
| `eth_blockNumber` | Current head block. |
| `eth_getBalance` | Native balance at a block. |
| `eth_call` | Read-only contract call. |
| `eth_getBlockByNumber` | Block by number or tag. |
| `eth_getTransactionByHash` | Transaction by hash, standard shape (includes `nonce`). |
| `eth_getTransactionReceipt` | Receipt, including logs. |
| `eth_getLogs` | Log filter. Chunked internally — see [getlogs.md](getlogs.md). |
| `eth_sendRawTransaction` | Broadcast a signed transaction. Non-idempotent: if the broadcast state is unknown, Kiseki answers `-32007` instead of guessing. |

Which standard methods exist on a chain depends on the providers
configured for it — see [chains.md](chains.md). A node provider
advertises `eth_*`; the generic provider advertises whatever
`methods` its config lists.

## Canonical methods

| Method | Served by |
| --- | --- |
| `kiseki_getTokenTransfers` | Ankr, Blockscout, BSCTrace |
| `kiseki_getTransactionsByAddress` | Ankr, Blockscout, BSCTrace |
| `kiseki_getAccountBalance` | Ankr, BSCTrace |
| `kiseki_getNativeBalance` | Blockscout, BSCTrace |
| `kiseki_getTokenPrice` | Ankr, BSCTrace |
| `kiseki_getNFTsByOwner` | Ankr |
| `kiseki_getNFTMetadata` | Ankr |
| `kiseki_getInternalTransactionsByAddress` | Blockscout |
| `kiseki_getInternalTransactionsByTransaction` | Blockscout |
| `kiseki_getTransactionByHash` | Blockscout, BSCTrace |
| `kiseki_getBlockByNumber` | Blockscout |
| `kiseki_getAddressCounters` | Blockscout |
| `kiseki_getContractCreation` | Blockscout, BSCTrace |

Coverage also depends on the chain — see [chains.md](chains.md).
A method served by no provider on the requested chain is `-32601`.

### `kiseki_getTokenTransfers`

Token transfers (ERC-20 and native) for an address, newest first.

Params: `address` (required), `contract` (one token contract),
`fromBlock`, `toBlock`, `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTokenTransfers",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "fromBlock":"0x0","toBlock":"latest","pageSize":10}]}
```

Result: `{chain, transfers, nextPage}`. Each transfer:
`{transactionHash, blockNumber, logIndex?, from, to, contract?,
value: {value, valueRaw}, timestamp?}`. `contract` is absent for a
native-coin transfer.

```json
{"jsonrpc":"2.0","id":1,"result":{
  "chain":"ethereum",
  "transfers":[{
    "transactionHash":"0x9e6d5e5c2d4a0f1e8b7c6d5a4f3e2d1c0b9a897867564534231201fedcba",
    "blockNumber":"0x13a9c10","logIndex":12,
    "from":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
    "to":"0x0000000000000000000000000000000000000000",
    "contract":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    "value":{"value":"1.5","valueRaw":"0x14d1120d7b160000"}}],
  "nextPage":null}}
```

### `kiseki_getTransactionsByAddress`

Transactions for an address, newest first.

Params: `address` (required), `fromBlock`, `toBlock`, `pageSize`,
`nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTransactionsByAddress",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, transactions, nextPage}`. Each transaction:
`{hash, blockNumber, from, to, value: {value, valueRaw},
timestamp?}`. `to` is `null` for a contract-creation transaction.

### `kiseki_getAccountBalance`

Native balance plus the complete token list for an address. The
list is provably complete or the call fails — a partial list is
never returned silently. Ankr answers at most 10,000 assets in one
call, so a wallet holding more than that fails hard instead of
answering a partial list. Blockscout does not serve this method:
its `token-balances` endpoint timed out (>20–50s) on Ethereum
(measured 5–6 Dec 2026) while answering in 1.5–2.5s on Polygon,
zkSync, and Arbitrum, so it stays unserved there until re-measured;
use `kiseki_getNativeBalance` for the native balance alone.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getAccountBalance",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, balance: {value, valueRaw}, tokens}`.
Each token: `{contract, symbol?, decimals?, balance: {value,
valueRaw}}`.

### `kiseki_getNativeBalance`

Native-coin balance only, no token list. Use this when a provider
serves the native balance but not a complete token list.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNativeBalance",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, balance: {value, valueRaw}}`.

### `kiseki_getTokenPrice`

USD price of a token contract.

Params: `contract` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTokenPrice",
 "params":[{"contract":"0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"}]}
```

Result: `{chain, contract, priceUsd, updatedAt}`. `priceUsd` is a
decimal string, never a float; `updatedAt` is an ISO-8601 instant.
A token with no price at the provider fails with `-32603`,
`data: {reason: "price_not_available", contract, chain}` — never a
price from another chain, never a silently wrong price.

### `kiseki_getNFTsByOwner`

NFTs owned by an address.

Params: `owner` (required), `contract` (one collection),
`pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNFTsByOwner",
 "params":[{"owner":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, nfts, nextPage}`. Each NFT: `{contract, tokenId,
tokenType?, balance?, name?, image?, collection?}`. `tokenId` is a
decimal string. `tokenType` is `ERC721` or `ERC1155`; `balance`
appears for ERC-1155 only.

### `kiseki_getNFTMetadata`

Metadata for one NFT.

Params: `contract` (required), `tokenId` (required, decimal
string).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getNFTMetadata",
 "params":[{"contract":"0x06012c8cf97bead5deae237070f9587f8e7a266d",
            "tokenId":"1"}]}
```

Result: `{chain, contract, tokenId, name?, image?, collection?}`.

### `kiseki_getInternalTransactionsByAddress`

Internal transactions (value moved inside contract calls) for an
address, newest first.

Params: `address` (required), `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getInternalTransactionsByAddress",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045",
            "pageSize":10}]}
```

Result: `{chain, internalTransactions, nextPage}`. Each internal
transaction: `{transactionHash, blockNumber, transactionIndex,
index, from, to, createdContract, value: {value, valueRaw},
gasLimit, type, success, error, timestamp?}`. `to` and
`createdContract` are `null` for contract creation; `error` is
`null` on success. `type` is the call kind (`call`,
`delegatecall`, `staticcall`, `create`, …).

### `kiseki_getInternalTransactionsByTransaction`

Internal transactions inside one transaction hash.

Params: `transactionHash` (required), `pageSize`, `nextPage`.

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getInternalTransactionsByTransaction",
 "params":[{"transactionHash":"0xc1265d81693e2341ab603a811c36df08ad3f56be54e46be65a10581f334f377e"}]}
```

Result: `{chain, transactionHash, internalTransactions, nextPage}`,
with the same item shape as
`kiseki_getInternalTransactionsByAddress`.

### `kiseki_getTransactionByHash`

Full detail of one transaction: status, revert reason, decoded
input, and the token transfers inside it.

Params: `transactionHash` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getTransactionByHash",
 "params":[{"transactionHash":"0xc1265d81693e2341ab603a811c36df08ad3f56be54e46be65a10581f334f377e"}]}
```

Result: `{chain, transaction}`. The transaction carries `hash`,
`blockNumber`, `from`, `to`, `value`, `timestamp?`, `status`,
`result`, `revertReason`, `gasPrice?`, `gasUsed?`, `gasLimit?`,
`fee?`, `confirmations?`, `method?`, `decodedInput?`,
`tokenTransfers`, and `tokenTransfersOverflow?` (true when the
transfer list was truncated upstream).

### `kiseki_getBlockByNumber`

Full detail of one block.

Params: `blockNumber` (required, hex quantity).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getBlockByNumber",
 "params":[{"blockNumber":"0x13a9c10"}]}
```

Result: `{chain, block}`. The block carries `height`, `hash`,
`parentHash`, `timestamp`, `miner`, `gasUsed`, `gasLimit`,
`transactionsCount`, `internalTransactionsCount`,
`withdrawalsCount`, `size`, and `baseFeePerGas?`.

### `kiseki_getAddressCounters`

Lightweight activity counts for an address — a screening call
before fetching heavy history pages.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getAddressCounters",
 "params":[{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045"}]}
```

Result: `{chain, address, transactionsCount, tokenTransfersCount,
gasUsageCount, validationsCount}`. Counts are decimal strings.

### `kiseki_getContractCreation`

Who created a contract, in which transaction, and at which block.
The creation block is the lower bound for a history or log scan of
the contract: nothing before it can belong to the contract.

Params: `address` (required).

```json
{"jsonrpc":"2.0","id":1,"method":"kiseki_getContractCreation",
 "params":[{"address":"0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f"}]}
```

Result: `{chain, address, creator, creationTransactionHash,
blockNumber, timestamp}`. The four creation fields are all present
or all `null`, never a partial record: a provider that finds a
creator but cannot complete the record fails the call instead of
answering the part it has. All `null` means the upstream has no
creation record for the address — an externally owned account, an
unused address, and a genesis or predeployed contract all answer
that way, so `null` is not proof that the address is not a
contract. `blockNumber` is a hex quantity and `timestamp` an
ISO-8601 instant. There are no proxy or implementation fields: not
every provider that serves creation data can supply them, so
including them would make the same contract a different shape per
provider.
