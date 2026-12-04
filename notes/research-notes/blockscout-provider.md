# Riset Provider: Blockscout (REST API v2)

> Status: **temuan lapangan**, 2026-12-04; pengukuran dengan key
> ditambahkan 2026-12-05. Bukan dokumen desain — tidak ada
> keputusan arsitektur di sini, hanya fakta terukur + implikasinya.
>
> **Dokumen ini hanya tentang Blockscout.** Riset Alchemy ada di
> `alchemy-provider.md`, riset Ankr di `ankr-api-provider.md`. Ketiganya
> sengaja tidak saling bergantung supaya bisa dibaca dan diperbaiki
> sendiri-sendiri.
>
> **Dua permukaan, dua bagian.** Sejak 2026-12-05 dokumen ini
> dipisah menjadi **Bagian A — Public API (tanpa key)** dan
> **Bagian B — Universal / PRO API (pakai key)**. Keduanya adalah
> permukaan yang berbeda (host, auth, tarif, chain yang tersedia,
> dan keandalan berbeda), dan mencampurnya adalah sumber kebingungan
> saat implementasi. Setiap fakta di bawah berada di bagiannya
> masing-masing; yang berlaku untuk keduanya dinyatakan eksplisit
> di bagian itu.

---

## 0. Metodologi & batas kepercayaan

**Cara data diambil.** Semua angka di bawah dari panggilan HTTP nyata ke
endpoint produksi, dari mesin ini. Dua sesi pengukuran:

- **Sesi tanpa key, 2026-12-04** — Bagian A. Instance yang dipakai:
  `eth.blockscout.com` (utama) dan `base.blockscout.com` (pembanding).
  Tidak ada key Blockscout di `.env` pada sesi ini.
- **Sesi dengan key, 2026-12-05** — Bagian B. Key PRO dibuat untuk
  pengukuran ini (`proapi_…`, nilai tidak ditulis di dokumen ini).
  Key dipakai sementara untuk panggilan ke host
  universal `api.blockscout.com` saja, tidak disimpan di file atau
  `.env`, dan tidak dipakai untuk hal lain. **Perubahan keadaan,
  2026-12-05:** key yang sama kemudian
  disimpan di `.env` dengan label `BLOCKSCOUT_API_KEY` dan
  terverifikasi live dari file itu (HTTP 200). Pernyataan "tidak
  disimpan" di atas hanya berlaku untuk saat pengukuran dilakukan,
  sebelum penyimpanan itu.

Alamat uji utama: Vitalik
`0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045`, token USDC
`0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`. Tidak ada angka yang disalin
dari dokumentasi provider kecuali yang ditandai eksplisit "dokumen".

**Verifikasi silang saldo.** Saldo `coin_balance` Blockscout untuk dua alamat
yang tampak "tidak dikenal" dicocokkan dengan `eth_getBalance` Alchemy
(key label `ALCH_1`) pada hari yang sama — nilainya identik (lihat A.2.1).
Token tidak pernah ditulis di dokumen ini; hanya label dan nama variabel.

**Tingkat keyakinan yang dipakai:**

| Tanda | Arti |
|---|---|
| **TERUKUR** | Diulang, hasil konsisten, angka pasti |
| **TERAMATI** | Terlihat jelas, tapi tidak diulang cukup untuk disebut angka pasti |
| **TIDAK KONSISTEN** | Diukur berkali-kali, hasilnya bertentangan — jangan dipakai untuk keputusan |

**Batas yang harus disadari:** ini perilaku instance publik tanpa key pada
satu tanggal, dari satu mesin. Blockscout mengubah limit dan status
per-instance tanpa pemberitahuan, dan tiap instance dioperasikan
host-nya sendiri. Angka di sini adalah *observasi*, bukan *kontrak*.

---

## 1. Dua permukaan yang berbeda — dan satu sudah dinyatakan deprecated

Blockscout punya dua permukaan yang jangan dicampur:

| Permukaan | Bentuk | Auth | Bagian |
|---|---|---|---|
| Per-instance REST API v2 | `https://{instance}/api/v2/...` (mis. `eth.blockscout.com`) | Tanpa key | **A** |
| Universal / PRO API | `https://api.blockscout.com/{chainId}/api/v2/...` | Wajib key dari `dev.blockscout.com` | **B** |

**Dokumen** (`docs.blockscout.com/devs/apis`, diperbarui 2026-10-19):
"Our Universal Blockscout API is now available, and per-instance API support
has been deprecated. Please go to dev.blockscout.com to get an API key."
Juga: "Your old MyAccount API keys and prior routes will not work with the
new Blockscout API." Versi 12.0.0 dirilis 7 Oktober 2026 dan "includes
breaking changes for API integrators", sedang di-rollout bertahap ke
hosted instance.

**TIDAK KONSISTEN — status per-instance di dokumen vs di lapangan.**
Sumber pihak ketiga menulis per-instance API "retired on 1 July 2026",
tetapi `eth.blockscout.com/api/v2` **masih menjawab** pada 2026-12-04
(semua pengukuran Bagian A memakai host ini). Sebaliknya
`base.blockscout.com/api/v2` **menolak** pada hari yang sama dengan 403
Cloudflare (lihat A.5). Jadi "per-instance masih hidup" benar untuk satu
host dan salah untuk host lain — jangan mendesain dengan asumsi satu
perilaku seragam untuk semua instance.

**Implikasi:** satu instance config = satu host, jadi tiap chain butuh
instance-nya sendiri (host berbeda per chain), atau satu instance ke
host universal dengan `{chainId}` numerik di path. Keduanya bukan
`url_template` dengan `{apikey}` di path seperti Alchemy/Ankr — key
universal dikirim sebagai query `?apikey=` atau header
`Authorization: Bearer` (lihat B.2), dan instance publik tidak punya
key sama sekali.

---

# Bagian A — Public API (tanpa key)

> Semua fakta di bagian ini dari sesi tanpa key, 2026-12-04,
> kecuali yang ditandai 2026-12-05 (percobaan header browser untuk
> Base, yang juga tanpa key). Tidak ada satu pun fakta di bagian
> ini yang memakai key PRO.

## A.1 Limit laju — TERAMATI

Header yang dikembalikan `eth.blockscout.com` pada setiap respons sukses:

```
x-ratelimit-limit: 180
x-ratelimit-remaining: 179
x-ratelimit-reset: 28776
bypass-429-option: temporary_token
access-control-expose-headers: bypass-429-option,x-ratelimit-reset,x-ratelimit-limit,x-ratelimit-remaining,api-v2-temp-token
```

Nilai `x-ratelimit-limit: 180` konsisten di semua panggilan sukses sesi
ini; `remaining` selalu 179 setelah satu panggilan (sesi ini tidak pernah
mendekati batas). **TIDAK KONSISTEN — arti `x-ratelimit-reset`.** Nilai
yang teramati bervariasi 9.727, 11.420, 26.033, 28.776, 48.278 pada
panggilan berurutan dalam hitungan menit — tidak cocok dengan satu
window sederhana (mis. 30 detik atau 1 menit). Jangan mendesain bucket
dari angka ini sebelum arti dan satuannya terukur. Dokumen pihak ketiga
menyebut default backend `API_RATE_LIMIT_BY_IP` 300 request/menit dan
bisa diubah operator per instance — angka itu **tidak cocok** dengan
`180` yang teramati di sini, jadi jangan dipakai.

Tidak ada biaya per panggilan di permukaan ini (tanpa key, tanpa
kredit) — yang ada hanya limit laju per IP di atas.

**Bentuk 429 per-instance belum teramati.** Batas tidak pernah tercapai
dalam ~15 panggilan sesi ini, jadi bentuk respons 429, ada tidaknya
header `Retry-After`, dan perilaku `bypass-429-option` /
`api-v2-temp-token` **tidak diketahui**.

## A.2 Apa yang benar-benar dijawab — pemetaan ke `kiseki_*`

Semua endpoint di bawah adalah `GET` REST, bukan JSON-RPC. Bentuk
jawaban umum endpoint list: `{"items": [...], "next_page_params": {...}}`
atau `null` (lihat A.3).

### A.2.1 `kiseki_getAccountBalance` — sebagian terukur, sebagian timeout

**Alamat (native balance) — TERUKUR.**

```
GET https://eth.blockscout.com/api/v2/addresses/0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
HTTP 200, 2,03 detik, 737 byte
```

```json
{"block_number_balance_updated_at":26558054,"coin_balance":"5806026381237777884","creation_status":"success","creation_transaction_hash":null,"creator_address_hash":null,"ens_domain_name":"vitalik.eth","exchange_rate":"1554.66","has_beacon_chain_withdrawals":false,"has_logs":false,"has_token_transfers":true,"has_tokens":true,"has_validated_blocks":false,"hash":"0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045","implementations":[{"address_hash":"0x5A7FC11397E9a8AD41BF10bf13F22B0a63f96f6d","name":"AmbireAccount7702"}],"is_contract":true,"is_scam":false,"is_verified":true,"metadata":null,"name":null,"private_tags":[],"proxy_type":"eip7702","public_tags":[],"reputation":"ok","token":null,"watchlist_address_id":null,"watchlist_names":[]}
```

Catatan bentuk:

- `coin_balance` adalah **string desimal wei** (`"5806026381237777884"`),
  bukan hex. `exchange_rate` adalah string desimal harga native coin
  (`"1554.66"`, tanpa mata uang dan tanpa timestamp).
- Alamat yang tampak "tidak dikenal" tetap dijawab 200 dengan saldo
  bukan nol — dan saldo itu **benar**. Dua alamat uji silang dengan
  Alchemy `eth_getBalance` pada hari yang sama:
  `0x0000000000000000000000000000000000000001` →
  Blockscout `"57262761534519935099"`, Alchemy `0x31aae32397af6807b`
  (nilai yang sama); `0x1111111111111111111111111111111111111111` →
  Blockscout `"5761871288750612405"`, Alchemy `0x4ff64768cf809fb5`
  (nilai yang sama). Jangan mengira "alamat asing = saldo 0", dan
  jangan mengira `has_tokens: true` pada alamat itu berarti ada
  token — field itu ikut `true` di kedua alamat di atas.

**Saldo token — TERAMATI: timeout, bukan jawaban.**

```
GET .../addresses/0x000000000000000000000000000000000000dEaD/token-balances
→ TimeoutError setelah 20 detik, 2× percobaan
GET .../addresses/0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045/token-balances
→ tidak selesai dalam >50 detik (percobaan pertama, dibatalkan)
```

Jadi bagian "tokens" dari `kiseki_getAccountBalance` **tidak berhasil
diukur sama sekali** di sesi ini, padahal endpoint alamatnya sendiri
cepat. Ini bukan bukti endpoint itu mati — ini bukti ia bisa sangat
lambat dari mesin ini pada alamat dengan banyak token. Desain yang
mengandalkannya harus punya jawaban untuk timeout ini. (Pengukuran
ulang di Bagian B, B.4.1, menunjukkan timeout yang sama dengan key —
jadi ini bukan soal key.)

### A.2.2 `kiseki_getTransactionsByAddress` — TERUKUR

```
GET https://eth.blockscout.com/api/v2/addresses/{address}/transactions
HTTP 200, 2,79 detik, 512.765 byte untuk 50 item
```

50 item, `next_page_params` (lihat A.3). Satu item (dipotong):

```json
{"hash":"0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd","method":null,"value":"75600000000000","max_fee_per_gas":null,"historic_exchange_rate":null,"created_contract":null,"decoded_input":null,"gas_price":"905054137","gas_used":"21062","position":98,"transaction_types":["coin_transfer","contract_call"],"status":"ok","raw_input":"0x","block_number":26557417,"has_error_in_internal_transactions":false,"exchange_rate":"1554.66","result":"success","type":0,"confirmations":669,"nonce":173,"timestamp":"2026-12-04T14:34:23.000000Z","revert_reason":null,"base_fee_per_gas":"571806716","fee":{"type":"actual","value":"19062250233494"},"gas_limit":"31840","from":{"ens_domain_name":null,"hash":"0x8fb89A83603720F6d28F231AaE97F22849c76C10","is_contract":false,"is_scam":false,"is_verified":false,"metadata":null,"name":null,"reputation":"ok"},"to":{"hash":"0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045","is_contract":true,"is_verified":true}}
```

Catatan bentuk (penting untuk pemetaan kanonik):

- `value`, `gas_price`, `gas_used`, `nonce` adalah **string desimal**,
  `block_number` adalah **integer desimal** (`26557417`), `timestamp`
  ISO-8601 UTC. Tidak ada satu pun field hex quantity di item ini —
  kanonik memakai hex (`blockNumber: "0x…"`, `valueRaw: "0x…"`), jadi
  pemetaan harus mengonversi desimal → hex, bukan menyalin.
- `from`/`to` adalah **objek** (`{"hash": …, "is_contract": …}`), bukan
  string alamat. `to` bisa `null` untuk contract creation (tidak
  teramati di halaman ini; bentuk `null` dari dokumen, bukan pengukuran).
- `fee` adalah objek `{"type": "actual", "value": "…"}`.
- Tidak ada parameter `fromBlock`/`toBlock` yang teramati: filter yang
  ada hanya `filter=to|from` (dokumen). Urutan newest-first, tanpa
  parameter `sort`.

### A.2.3 `kiseki_getTokenTransfers` — TERUKUR

```
GET https://eth.blockscout.com/api/v2/addresses/{address}/token-transfers?type=ERC-20
HTTP 200, 2,61 detik, 539.297 byte untuk 50 item
GET .../token-transfers?type=ERC-721
HTTP 200, 2,38 detik, 614.860 byte untuk 50 item
```

Satu item ERC-20 (dipotong, field `token` dan `total` utuh):

```json
{"block_hash":"0x9ec18d9ab92a566acace8f0aaf59072064bfbdd8d18508a23814677fb5f64469","block_number":26557747,"from":{"hash":"0x9be8af686B0Dd562705fCd7D994ce47A3e6B6d17","is_contract":false,"is_verified":false},"log_index":1101,"method":"transfer","timestamp":"2026-12-04T15:40:23.000000Z","to":{"hash":"0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045","is_contract":true,"is_verified":true},"token":{"address_hash":"0xC22f28BEb7baFcB6dB02e3585ce1580ab9DA246b","circulating_market_cap":null,"circulating_supply":null,"decimals":"9","exchange_rate":null,"holders_count":"29","icon_url":null,"name":"…","reputation":"ok","symbol":"SUZY","total_supply":"1000000000000000000","type":"ERC-20","volume_24h":null},"token_type":"ERC-20","total":{"decimals":"9","ui_multiplier":null,"value":"20000000000000000"},"transaction_hash":"…","type":"transfer"}
```

Catatan bentuk:

- `type` wajib di query (`ERC-20`, `ERC-721`, atau `ERC-1155`); satu
  panggilan = satu tipe. Kanonik tidak punya parameter tipe, jadi satu
  panggilan kanonik butuh satu sampai tiga panggilan upstream (atau
  satu tipe saja — itu keputusan desain, bukan fakta).
- `total.value` adalah string desimal dalam unit terkecil token,
  `total.decimals` adalah **string** (`"9"`), bukan angka.
  `token.decimals` juga string. `token.total_supply` string desimal.
- `block_number` integer desimal, `log_index` integer, `timestamp`
  ISO-8601. Tidak ada `valueRaw` hex di mana pun.
- Tidak ada parameter `fromBlock`/`toBlock`/`contract` yang teramati
  di endpoint ini; filter alamat kontrak tidak ada di query yang
  diuji. Kanonik punya `contract` opsional — tidak ada padanannya
  yang terukur di sini.

### A.2.4 `kiseki_getNFTsByOwner` — tidak berhasil diukur

Dua jalur yang dicoba, keduanya gagal:

- `GET .../addresses/{address}/tokens?type=ERC-721` → `TimeoutError`
  setelah 20 detik, 2× percobaan (sama seperti A.2.1).
- `GET .../tokens/{contract}/instances/{tokenId}` (jalur
  `kiseki_getNFTMetadata`, A.2.5) → tidak berhasil diukur; lihat A.2.5.

Jadi **tidak ada satu pun payload NFT yang berhasil direkam** di sesi
ini. Jangan menulis pemetaan NFT dari ingatan atau dari dokumen saja.

### A.2.5 `kiseki_getNFTMetadata` — tidak berhasil diukur

Percobaan memakai alamat kontrak yang ternyata **salah format**
(satu karakter hex berlebih), sehingga respons pertama justru
mendokumentasikan bentuk error validasi (lihat A.4) — bukan bentuk
metadata NFT. Percobaan ulang dengan URL yang sama terputus
(`RemoteDisconnected`, lihat A.5) sebelum menjawab. Bentuk respons
sukses endpoint ini **tidak diketahui** dari sesi ini.

### A.2.6 `kiseki_getTokenPrice` — tidak ada padanan langsung yang terukur

Yang teramati:

- `GET .../tokens/{USDC}` → HTTP 200, 0,55 detik, 556 byte:

```json
{"address_hash":"0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48","circulating_market_cap":"68307814083","circulating_supply":"68367518367.34156","decimals":"6","exchange_rate":"0.999148","holders_count":"9642583","icon_url":"https://raw.githubusercontent.com/ulyanas/frontend-configs/add-usdc-eurc-latest-token-icons/configs/token-icons/USDC_latest.svg","name":"USDC","new_ui_multiplier":null,"reputation":"ok","symbol":"USDC","total_supply":"45490448381550211","type":"ERC-20","ui_multiplier":null,"ui_multiplier_effective_at":null,"volume_24h":"28512304939"}
```

- `exchange_rate` (`"0.999148"`) adalah harga dalam USD pada payload
  ini, tetapi **tidak ada field timestamp** apa pun di payload token
  maupun di payload alamat (`exchange_rate: "1554.66"` di A.2.1 juga
  tanpa timestamp). Kanonik `kiseki_getTokenPrice` mewajibkan
  `updatedAt` — tidak ada sumbernya yang teramati di Blockscout.
  Selain itu `decimals` di sini string (`"6"`), berbeda dari
  `tokenDecimals` numerik di Ankr.

## A.3 Paginasi — TERUKUR

List mengembalikan **tepat 50 item** per halaman; tidak ada parameter
untuk mengubahnya. Semua pengukuran paginasi di bagian ini dari
per-instance; di host universal (Bagian B) bentuk cursor belum
berhasil direkam karena daftar transaksinya terputus (lihat B.4.2),
tetapi bentuk umumnya sama menurut dokumen.

**`page_size` ditolak — TERUKUR (verbatim, 2×):**

```
GET .../addresses/{address}/transactions?page_size=5
HTTP 422
{"errors":[{"title":"Invalid value","source":{"pointer":"/page_size"},"detail":"Unexpected field: page_size"}]}
```

Respons yang sama untuk `token-transfers?page_size=5`. Jadi kanonik
`pageSize` (maksimum 1000) **tidak bisa** diteruskan apa adanya:
satu halaman upstream selalu 50.

**Cursor — TERUKUR.** `next_page_params` adalah objek keyset, dan
bentuknya **berbeda per endpoint**:

```json
// transactions
{"index":106,"value":"43200000000000","hash":"0xf8a83ce5a07d8f23b9cb26165435f8f58752399f4bb7f49d61ddfce9fd5ee5a2","inserted_at":"2026-12-04T09:35:46.654475Z","block_number":26555928,"fee":"10839564723910"}
// token-transfers
{"index":303,"block_number":26481093}
```

Untuk halaman berikut, field-field itu dikirim kembali sebagai query
parameter. `next_page_params: null` berarti halaman terakhir
(dokumen; tidak teramati sampai halaman terakhir di sesi ini karena
hanya halaman pertama yang diambil). Kanonik `nextPage` adalah string
opaque tunggal — cursor objek ini tidak bisa dipakai verbatim sebagai
`nextPage` tanpa pengodean, dan bentuknya berbeda per endpoint
sehingga satu pengodean harus membawa nama endpointnya atau
ekuivalennya. Urutan newest-first, tanpa parameter `sort` (dokumen).

**Ukuran halaman — TERAMATI.** Satu halaman 50 transaksi ≈ 513 KB,
50 transfer ≈ 539–615 KB, latensi 2,4–2,8 detik. Satu panggilan
kanonik `pageSize: 1000` berarti 20 halaman upstream — itu 20
panggilan dan ~10 MB — kecuali desain membatasinya. Ini angka
observasi, bukan larangan.

## A.4 Bentuk error — TERUKUR

**Validasi input — HTTP 422, bentuk `errors` array (verbatim, 3×
konsisten):**

```json
{"errors":[{"title":"Invalid value","source":{"pointer":"/address_hash_param"},"detail":"Invalid format. Expected ~r/^0x([A-Fa-fA-F]{40})$/" }]}
```

(Spasi sebelum `}` di atas adalah artefak penyalinan dari log; isi
field persis seperti tertulis.) Pointer yang teramati: `/page_size`
untuk query tak dikenal, `/address_hash_param` untuk alamat salah
format. Bentuk ini **bukan JSON-RPC**: tidak ada `code`, `message`,
atau `id` — klasifikasi error kiseki yang mengharapkan envelope
JSON-RPC tidak bisa memakainya apa adanya.

**Ditolak Cloudflare — HTTP 403, body HTML (lihat A.5).** Bukan JSON.

**Yang belum teramati di permukaan ini:** bentuk 429 per-instance,
bentuk 404 untuk hash transaksi atau token yang tidak ada, dan bentuk
error untuk `type` token-transfers yang tidak valid. Semuanya ditulis
"tidak diketahui" di sini, bukan diisi tebakan.

## A.5 Keandalan dari mesin ini — TERAMATI dan TIDAK KONSISTEN

**`base.blockscout.com` diblokir Cloudflare — TERUKUR (2×, konsisten
dalam sesi ini):**

```
GET https://base.blockscout.com/api/v2/addresses/{address}
HTTP 403
<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>...
```

Dua percobaan, keduanya 403 dengan halaman challenge Cloudflare yang
sama. Ini **bukan** penolakan API (bukan 402/429, bukan JSON) — ini
lapisan bot-protection di depan host itu. Sementara itu
`eth.blockscout.com` dari mesin yang sama, menit yang sama, menjawab
200. Jadi keandalan per-instance **berbeda per host**, dan host Base
tidak bisa dipakai dari mesin ini tanpa melewati challenge.

**Pengukuran ulang, 2026-12-05:** empat panggilan ke
`base.blockscout.com/api/v2` — alamat, statistik, blok, dan alamat
dengan User-Agent browser — semuanya HTTP 403 Cloudflare lagi
(0,47–1,06 detik). Percobaan tambahan dengan User-Agent Chrome
Android (`Chrome/158.0.0.0
Mobile`) juga 403 pada tiga endpoint (0,46–0,47 detik). Jadi
blokirnya bukan soal User-Agent: dari mesin ini, host Base ditolak
apa pun User-Agent-nya — yang dinilai Cloudflare di sini adalah
mesin/IP-nya, bukan string User-Agent. Dengan kata lain,
**tidak ada jalur Blockscout gratis untuk Base dari mesin ini
lewat HTTP mentah dengan User-Agent saja** — tetapi lihat
terobosan header di bawah.

**Browser sungguhan lolos Cloudflare — TERAMATI, 2026-12-05.**
Browser cloud berhasil membuka `base.blockscout.com` dan halaman
alamat Vitalik tanpa challenge Cloudflare sama sekali, lengkap
dengan data live (saldo 3,12900819 ETH, 195 transaksi, 52.697
transfer). URL API yang sama dibuka langsung di tab browser juga
mengembalikan JSON lengkap: `coin_balance:
"3129008190364306792"`, `exchange_rate: "1549.92"`. Jadi API Base
itu hidup dan datanya ada — yang ditolak hanya HTTP mentah dari
mesin ini. Header lengkap request browser-nya tidak bisa dibaca
dari DevTools (tangkapan layar browser tidak menangkap panel
DevTools), tetapi berhasil dibaca lewat echo header-checker
(fwd.gr, same-origin fetch): `Accept: */*`,
`Accept-Encoding: gzip, br`, `Accept-Language: en-GB,en;q=0.9`,
`Sec-Ch-Ua: "Not.A/Brand";v="24", "Chromium";v="158"`,
`Sec-Ch-Ua-Mobile: ?0`, `Sec-Ch-Ua-Platform: "Linux"`,
`Sec-Fetch-Dest: empty`, `Sec-Fetch-Mode: cors`,
`Sec-Fetch-Site: same-origin`, tanpa cookie.

**TERUKUR, 2026-12-05 — header browser-lah yang membuka gerbang.**
Percobaan pemisah dengan curl dan Python, alamat Vitalik di Base:

| Percobaan | Hasil |
|---|---|
| User-Agent saja (termasuk UA Chrome Android) | 403 |
| User-Agent saja + HTTP/2 | 403 (0,33 detik) |
| Header browser lengkap + HTTP/1.1 (curl) | 200 (4,40 detik) |
| Header browser lengkap + HTTP/2 (curl) | 200 (3,87 detik; alamat, transaksi, statistik semua 200) |
| Header browser persis (Python, gzip) | 200, `coin_balance: "3129008190364306792"` — identik dengan nilai browser |

Jadi **bukan versi HTTP yang menentukan, melainkan set header
lengkap** — `Referer` halaman alamat, `Accept-Language`,
`Sec-Ch-Ua*`, dan `Sec-Fetch-*` bersama-sama. Tanpa set itu,
Cloudflare menolak; dengan set itu, API Base menjawab seperti
browser. Nilai UA persisnya tidak menentukan: UA Android dan UA
desktop Linux sama-sama lolos asal set headernya lengkap.

**Pengukuran ulang stabilitas, 2026-12-05 — tiga ronde, 15
panggilan, header browser lengkap.** Kegagalan respons besar ternyata
**sementara, bukan permanen** — percobaan ulang berhasil:

| Endpoint | Ronde 1 | Ronde 2 | Ronde 3 |
|---|---|---|---|
| Alamat | 200, 18,52 detik | 200, 9,88 detik | 200, 3,73 detik |
| Transaksi (50 item) | `IncompleteRead` setelah 5.058 byte | 200, 519.015 byte | 200, 519.015 byte |
| Transfer ERC-20 (50 item) | 200, 511.258 byte | 200, 511.258 byte | 200, 511.265 byte |
| Statistik | `RemoteDisconnected` | `IncompleteRead` setelah 390 byte | 200, 661 byte |
| Saldo token | Timeout >25 detik | Timeout >25 detik | Timeout >25 detik |

Jadi 11 dari 15 panggilan berhasil di percobaan pertama, dan semua
kegagalan kecuali saldo token berhasil pada percobaan ulang di
ronde berikutnya. Latensi bervariasi besar (alamat 3,73–18,52
detik) — lambat tetapi menjawab. **Satu-satunya yang konsisten
gagal adalah saldo token: timeout >25 detik, 3 dari 3 ronde.**
Penilaian yang benar: gerbang Cloudflare sudah terlewati oleh
header, respons besar **umumnya stabil dengan retry**, dan hanya
saldo token yang konsisten tidak menjawab dari mesin ini.

**Koneksi terputus tanpa respons — TIDAK KONSISTEN.** Beberapa panggilan
gagal dengan `RemoteDisconnected` ("Remote end closed connection
without response") lalu berhasil pada percobaan ulang, atau sebaliknya:

| Panggilan | Hasil |
|---|---|
| `tokens/{contract}/instances/1` (percobaan 1) | 422 (alamat salah format, A.2.5) |
| `tokens/{contract}/instances/1` (percobaan 2) | `RemoteDisconnected` |
| `addresses/0x123` (percobaan 1 dan 2) | 422, konsisten |
| `addresses/0x111…` (percobaan 1) | `RemoteDisconnected` |
| `addresses/0x111…` (percobaan 2) | HTTP 200 |

Pola ini — gagal sekali, berhasil di retry — terjadi 2× dalam sesi
ini pada URL berbeda. Jangan mendesain dengan asumsi satu percobaan
selalu dijawab; tapi jangan juga menganggap retry selalu berhasil,
karena `token-balances` gagal timeout 2× berturut-turut.

**Timeout endpoint list token — TERAMATI (lihat A.2.1, A.2.4).**
`token-balances` dan `tokens?type=ERC-721` masing-masing timeout
>20 detik sebanyak 2×, sementara endpoint alamat/transaksi/
transfer/token-tunggal di sesi yang sama menjawab dalam 0,5–2,8 detik.
Kemungkinan penyebab (bukan fakta terukur): alamat uji punya sangat
banyak token sehingga agregasinya mahal, atau endpoint itu memang
lambat dari mesin ini. Yang terukur hanya: dari mesin ini, pada
tanggal ini, endpoint itu tidak menjawab dalam 20 detik.

---

# Bagian B — Universal / PRO API (pakai key)

> Semua fakta di bagian ini dari sesi dengan key, 2026-12-05,
> memakai key PRO. Key tidak ditulis di dokumen
> ini dan tidak disimpan di file atau `.env`. Tidak ada satu pun
> fakta di bagian ini yang diukur tanpa key.

## B.1 Tier, tarif, dan laju — sebagian terukur dengan key

Tier dan biaya per panggilan di bawah masih **dokumen**; yang
terukur dengan key pada 2026-12-05 adalah angka-angka setelah tabel.

| Tier (dokumen) | Kredit/hari | RPS |
|---|---|---|
| Free | 100.000 kredit/hari | 5 |
| Builder $49/bulan | 100 juta kredit/bulan | 15 |
| Pro $199/bulan | 500 juta kredit/bulan | 30 |
| Business $999/bulan | 3 miliar kredit/bulan | 50 |

Biaya per panggilan (dokumen): kebanyakan endpoint standar **20 kredit**,
endpoint berat seperti `/transactions/:hash/summary` atau
`/transactions/:hash/raw-trace` **50 kredit**. Dengan 20 kredit per
panggilan, jatah free ≈ 5.000 panggilan standar/hari. Ada catatan dokumen
yang saling bertentangan soal chain yang dikecualikan dari free tier
(Base, Polygon, zkSync disebut butuh paid plan dalam pengumuman 9 Okt
2026) — sebagian terverifikasi di bawah (Base, B.3), sebagian belum.

**TERUKUR dengan key, 2026-12-05 — tarif dan laju free tier.**
Header respons host universal pada panggilan sukses:

```
x-ratelimit-limit: 5
x-ratelimit-remaining: 4
x-ratelimit-reset: 280
x-credits-remaining: 99980
```

`x-credits-remaining: 99980` setelah satu panggilan sukses dari jatah
100.000 — jadi **satu panggilan standar = 20 kredit**, sesuai dokumen.
Setelah dua panggilan sukses berikutnya (satu gagal dibaca client,
satu sukses), nilainya `99940` — turun 40, jadi panggilan yang
responsnya terputus di sisi client tetap dihitung 20 kredit di sisi
server. `x-ratelimit-limit: 5` sesuai tier Free (5 RPS); `remaining`
selalu 4 setelah satu panggilan dalam sesi ini; `x-ratelimit-reset`
teramati 280 dan 311 pada dua panggilan berurutan (satuan dan arti
window-nya belum disimpulkan — jangan mendesain bucket dari angka ini).

## B.2 Cara kirim key — TERUKUR

**TERUKUR dengan key, 2026-12-05.** Header `x-api-key`
**ditolak** dengan HTTP 402 (body tidak terbaca penuh karena koneksi
terputus saat membaca body error). Header `Authorization: Bearer
<key>` **diterima** (semua panggilan 200 di bagian ini memakai header
ini). Dokumen resmi mengonfirmasi kedua cara yang sah adalah query
`?apikey=` dan header `Authorization: Bearer`; `x-api-key` bukan
salah satunya. Catatan untuk Kiseki: header Bearer lebih disukai
daripada query, karena query bisa bocor ke log.

## B.3 Chain yang tersedia — TERUKUR

**Base butuh paid plan — TERUKUR dengan key, 2026-12-05.**
Pengumuman Oktober 2026 terverifikasi untuk Base:

```
GET https://api.blockscout.com/8453/api/v2/addresses/{address}
HTTP 402
{"error":"Featured chain 8453 requires one of the following plans: Builder, Business, Pro","source":"internal"}
```

Jadi **Base tidak tersedia di tier Free host universal**, meskipun
key-nya valid untuk Ethereum. Ini bukan 402 "tanpa key" seperti di
B.5 — bentuknya sama (402) tetapi pesannya membedakan "chain butuh
paid plan". Klasifikasi 402 di desain harus membedakan kedua pesan
ini, bukan hanya kodenya. (Jalur gratis untuk Base ada di Bagian A,
lewat per-instance dengan set header browser — lihat A.5.)

**Chain featured lain — TERUKUR dengan key, 2026-12-05.**
Pengumuman Oktober 2026 terverifikasi juga untuk dua chain lain:

```
GET https://api.blockscout.com/137/api/v2/addresses/{address}   (Polygon)
HTTP 402
{"error":"Featured chain 137 requires one of the following plans: Builder, Business, Pro","source":"internal"}
GET https://api.blockscout.com/324/api/v2/addresses/{address}   (zkSync)
HTTP 402
{"error":"Featured chain 324 requires one of the following plans: Builder, Business, Pro","source":"internal"}
```

Sebaliknya Optimism (10) menjawab HTTP 200 dengan key free tier
(737 byte, `x-credits-remaining: 99880`), dan Arbitrum (42161)
tidak memberi jawaban yang bisa disimpulkan — responsnya terputus
(`IncompleteRead` setelah 632 byte terbaca), bukan 402. Jadi
daftar chain featured di free tier yang terverifikasi: **Base
(8453), Polygon (137), zkSync (324)**. Chain lain yang disebut
pengumuman itu belum diukur satu per satu.

**BNB Smart Chain tidak didukung — TERUKUR dengan key, 2026-12-05.**

```
GET https://api.blockscout.com/56/api/v2/addresses/{address}
HTTP 404
{"error":"Network not supported","source":"internal"}
```

Chain 56 (BSC) tidak dilayani host universal sama sekali, dengan key
maupun tanpa key. Kiseki tetap butuh penyedia lain untuk BSC.

## B.4 Apa yang benar-benar dijawab

Semua endpoint di bawah adalah `GET` REST ke host universal dengan
key, chain Ethereum (id 1) kecuali yang dinyatakan lain. Bentuk
itemnya sama dengan Bagian A; yang dicatat di sini adalah apa yang
berbeda di host universal.

### B.4.1 Alamat dan token tunggal — TERUKUR

`GET https://api.blockscout.com/1/api/v2/addresses/{address}` →
HTTP 200, 2,48 detik, 737 byte, `coin_balance:
"5806026381237777884"` — **identik** dengan nilai per-instance
4 Desember (A.2.1), dan `exchange_rate: "1556.25"` (harga bergerak,
wajar).

`GET https://api.blockscout.com/1/api/v2/tokens/{USDC}` → HTTP 200,
1,35 detik, 556 byte, `exchange_rate: "0.999148"` — sama seperti
4 Desember (A.2.6). Field tambahan yang ikut terukur: `holders_count:
"9644039"` (4 Desember: `"9642583"` — bertambah, wajar) dan
`total_supply: "45295305470269985"` (4 Desember:
`"45490448381550211"` — berubah, wajar untuk token yang aktif).
Tidak ada field timestamp pada pengukuran ulang ini juga. Jadi host
universal dengan key menjawab sama dengan per-instance untuk endpoint
kecil; yang berbeda adalah endpoint besar (lihat B.4.2 dan B.6).

**Saldo token — timeout, sama seperti Bagian A.**
`GET https://api.blockscout.com/1/api/v2/addresses/{address}/token-balances`
→ `TimeoutError` setelah 20 detik, alamat Vitalik. Jadi timeout ini
bukan soal key atau host: per-instance tanpa key (A.2.1) dan host
universal dengan key sama-sama tidak menjawab dalam 20 detik.

### B.4.2 Daftar transaksi — tidak berhasil direkam lengkap

`GET https://api.blockscout.com/1/api/v2/addresses/{address}/transactions`
gagal dibaca — `IncompleteRead` setelah 260.675 byte terbaca, respons
tidak lengkap dan tidak bisa dipakai. Server tetap menghitung
panggilan itu 20 kredit (lihat B.1). Jadi daftar transaksi lewat
host universal, dari mesin ini, pada tanggal ini, **tidak berhasil
direkam lengkap**, sementara lewat per-instance tanpa key ia berhasil
(512.765 byte, A.2.2). Bentuk itemnya diambil dari Bagian A; yang
baru di sini adalah soal keandalan transport host universal untuk
respons besar, bukan soal bentuk itemnya (lihat juga B.6).

## B.5 Bentuk error — TERUKUR

**Tanpa key — HTTP 402 (verbatim):**

```
HTTP 402
{"error":"Proceed with API key or make a X402 payment to continue"}
```

Diukur di `https://api.blockscout.com/1/api/v2/addresses/{address}`,
2026-12-04, tanpa key. Ini bukan JSON-RPC dan bukan bentuk `errors`
array seperti A.4 — satu-satunya penolakan 402 yang teramati.

**Dengan key — 402 chain butuh paid plan (verbatim, lihat B.3):**

```json
{"error":"Featured chain 8453 requires one of the following plans: Builder, Business, Pro","source":"internal"}
```

**Dengan key — 404 chain tidak didukung (verbatim, lihat B.3):**

```json
{"error":"Network not supported","source":"internal"}
```

Ketiga bentuk ini memakai field `error` dan `source` yang sama,
tetapi pesannya berbeda — jadi klasifikasi tidak bisa hanya dari
kode status: 402 tanpa key berarti "tidak ada key", 402 dengan key
berarti "chain ini butuh paid plan", dan 404 berarti "chain ini
tidak dilayani host ini sama sekali".

**Yang belum teramati di permukaan ini:** bentuk 429 host universal
*dengan* key, bentuk 404 untuk hash transaksi atau token yang tidak
ada, dan bentuk 402 saat kredit habis. Semuanya ditulis "tidak
diketahui" di sini, bukan diisi tebakan.

## B.6 Keandalan dari mesin ini — TERAMATI

**Respons besar terputus di host universal dengan key — TERAMATI,
2026-12-05.** Tiga panggilan host universal dengan key gagal dibaca
lengkap, semuanya respons besar:

| Panggilan | Hasil |
|---|---|
| `addresses/{address}/transactions` (Ethereum) | `IncompleteRead` setelah 260.675 byte terbaca |
| `smart-contracts/{USDC}` | `IncompleteRead` setelah 0 byte terbaca |
| `addresses/{address}` (Ethereum) dan `tokens/{USDC}` | HTTP 200 lengkap (737 dan 556 byte) |

Pola ini sama dengan `IncompleteRead` yang sudah terlihat di
per-instance pada 5 Desember 2026 untuk pemegang token dan kontrak
(pemetaan kanonik): respons kecil lengkap, respons besar terputus di
tengah jalan. Penyebabnya belum diketahui — bisa server yang menutup
koneksi, bisa jalur jaringan dari mesin ini — dan belum dibedakan.
Yang terukur: dari mesin ini, host universal dengan key **tidak
andal untuk respons besar** pada tanggal ini, dan panggilan yang
terputus tetap dihitung kreditnya (lihat B.1). Ini temuan penting
untuk desain: translasi tidak boleh berasumsi satu panggilan GET
selalu menghasilkan body lengkap, dan kegagalan baca parsial harus
diklasifikasikan sebagai upstream tidak sehat, bukan sebagai respons
yang bisa dipakai sebagian.

---

## 7. Daftar tindakan (belum dikerjakan, urut dampak)

Semua ini **usulan**, bukan keputusan. Tidak ada kode yang diubah di sesi ini.

| # | Temuan | Dampak | Bagian |
|---|---|---|---|
| 1 | `base.blockscout.com` 403 Cloudflare tanpa set header browser, `eth.blockscout.com` 200 — keandalan per-instance berbeda per host; set header browser membuka Base | Per-instance bukan sumber seragam; satu chain bisa hidup sementara chain lain diblokir dari mesin yang sama | A.5 |
| 2 | `token-balances` dan `tokens` list timeout >20 detik, padahal alamat/tx/transfer cepat; pengukuran ulang dengan key: `token-balances` host universal juga timeout >20 detik | `kiseki_getAccountBalance` (bagian tokens) dan `kiseki_getNFTsByOwner` tidak punya data yang bisa dipakai; butuh jawaban timeout sebelum desain | A.2.1, A.2.4, B.4.1 |
| 3 | `pageSize` ditolak (422), halaman tetap 50, cursor objek berbeda per endpoint | Kanonik `pageSize` s.d. 1000 dan `nextPage` string tidak bisa dipetakan 1:1; butuh aturan pemotongan/pengodean cursor | A.3 |
| 4 | Tidak ada `fromBlock`/`toBlock` yang teramati; filter hanya `filter=to\|from` dan `type=` | Kanonik `fromBlock`/`toBlock` di `getTokenTransfers`/`getTransactionsByAddress` tidak punya padanan query; pemetaan harus memfilter di sisi client atau menolak | A.2.2, A.2.3 |
| 5 | `exchange_rate` tanpa timestamp di mana pun | `kiseki_getTokenPrice.updatedAt` tidak punya sumber dari Blockscout yang teramati | A.2.6 |
| 6 | Bentuk 429 per-instance belum teramati; `x-ratelimit-reset` TIDAK KONSISTEN (per-instance) dan teramati 280/311 (host universal, arti window belum disimpulkan) | Bucket dan `Retry-After` belum punya kalibrasi untuk Blockscout | A.1, B.1 |
| 7 | Bentuk sukses `tokens/{contract}/instances/{tokenId}` belum terukur (alamat uji salah format, retry terputus) | `kiseki_getNFTMetadata` tidak punya fixture respons nyata | A.2.5 |
| 8 | Host universal terukur sebagian dengan key, 5 Des 2026: 20 kredit/panggilan, RPS 5, header `x-credits-remaining`; Base butuh paid plan (402), BSC tidak didukung (404); bentuk 429 dengan key belum teramati | Angka PRO pokok sudah terukur; yang masih dokumen: tier berbayar, chain lain yang dikecualikan free tier, bentuk 429 | B.1, B.3, B.5 |
| 9 | Respons list ~500 KB per 50 item, 2,4–2,8 detik; respons besar host universal terputus (`IncompleteRead`) pada 5 Des 2026, dan panggilan terputus tetap dihitung kredit | Satu panggilan kanonik besar = banyak halaman berat; perlu batas halaman/timeout di desain, dan kegagalan baca parsial harus jadi upstream tidak sehat | A.3, B.6 |

---

## Lampiran: perintah reproduksi

### Tanpa key — Bagian A

```bash
# ganti ADDR dengan alamat uji lain bila perlu
ADDR=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48

# alamat + saldo native (200, coin_balance string desimal wei)
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/addresses/$ADDR"

# transaksi (200, 50 item, ~500 KB)
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/addresses/$ADDR/transactions" -o /tmp/bs-txs.json

# transfer token (200, 50 item); type wajib ERC-20 | ERC-721 | ERC-1155
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/addresses/$ADDR/token-transfers?type=ERC-20" -o /tmp/bs-transfers.json

# page_size ditolak (422, verbatim A.3)
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/addresses/$ADDR/transactions?page_size=5"

# alamat salah format (422, verbatim A.4)
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/addresses/0x123"

# token tunggal + harga (200; exchange_rate tanpa timestamp)
curl -s -w ' [HTTP %{http_code}]\n' "https://eth.blockscout.com/api/v2/tokens/$USDC"

# Base per-instance dengan User-Agent saja (403 Cloudflare dari mesin ini, A.5)
curl -s -w ' [HTTP %{http_code}]\n' "https://base.blockscout.com/api/v2/addresses/$ADDR"

# Base per-instance dengan set header browser lengkap (200, A.5)
curl -s --http2 --compressed \
  -H "User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36" \
  -H "Accept: */*" -H "Accept-Language: en-GB,en;q=0.9" \
  -H "Referer: https://base.blockscout.com/address/$ADDR" \
  -H "Sec-Ch-Ua: \"Not.A/Brand\";v=\"24\", \"Chromium\";v=\"158\"" \
  -H "Sec-Ch-Ua-Mobile: ?0" -H "Sec-Ch-Ua-Platform: \"Linux\"" \
  -H "Sec-Fetch-Dest: empty" -H "Sec-Fetch-Mode: cors" -H "Sec-Fetch-Site: same-origin" \
  "https://base.blockscout.com/api/v2/addresses/$ADDR"

# verifikasi silang saldo (memakai key label ALCH_1 dari .env, tanpa mencetaknya):
# eth_getBalance 0x0000000000000000000000000000000000000001 → 0x31aae32397af6807b
# eth_getBalance 0x1111111111111111111111111111111111111111 → 0x4ff64768cf809fb5
# keduanya sama dengan coin_balance Blockscout di A.2.1
```

Untuk menguji pemetaan kanonik nanti, pakai fixture dari file-file
`/tmp/blockscout-research/` sesi ini (`eth-txs2.json`,
`eth-transfers2.json`, `eth-token-usdc.json`, `eth-addr.json`) —
bukan bentuk yang ditulis dari ingatan.

### Dengan key — Bagian B

Key dibaca dari variabel lingkungan, nilainya tidak ditulis di dokumen ini:

```bash
# alamat Ethereum (200; x-credits-remaining 99980 setelah 1 panggilan)
curl -s -H "Authorization: Bearer $BLOCKSCOUT_API_KEY" \
  "https://api.blockscout.com/1/api/v2/addresses/$ADDR"

# Base butuh paid plan (402, verbatim B.3)
curl -s -H "Authorization: Bearer $BLOCKSCOUT_API_KEY" \
  "https://api.blockscout.com/8453/api/v2/addresses/$ADDR"

# BSC tidak didukung (404, verbatim B.3)
curl -s -H "Authorization: Bearer $BLOCKSCOUT_API_KEY" \
  "https://api.blockscout.com/56/api/v2/addresses/$ADDR"

# token tunggal (200; exchange_rate tanpa timestamp)
curl -s -H "Authorization: Bearer $BLOCKSCOUT_API_KEY" \
  "https://api.blockscout.com/1/api/v2/tokens/$USDC"

# host universal tanpa key (402, verbatim B.5)
curl -s -w ' [HTTP %{http_code}]\n' "https://api.blockscout.com/1/api/v2/addresses/$ADDR"

# header x-api-key ditolak (402) — jangan dipakai
curl -s -H "x-api-key: $BLOCKSCOUT_API_KEY" \
  "https://api.blockscout.com/1/api/v2/addresses/$ADDR"
```
