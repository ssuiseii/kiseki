# Riset Provider: dRPC (Free tier)

> Status: **temuan lapangan**, 2026-12-09. Bukan dokumen desain — tidak ada
> keputusan arsitektur di sini, hanya fakta terukur + implikasinya.
> Acuan desain tetap `docs/` di kiseki-cordis; riset Alchemy dan Ankr ada di
> file terpisah di repo lama (`kiseki-v0/notes/research-notes/`).
>
> **Dokumen ini hanya tentang dRPC.** Endpoint yang diukur:
> `https://lb.drpc.live/{bsc,ethereum,optimism}/{key}` (key di path).
> Akun Free tier, key dilabel `DRPC_1`.
>
> **Koreksi penting — alamat USDC Optimism salah di ronde 1–2.** Ronde 1 dan 2
> memakai `0x0b2C639c533813f4Aa9D7837CA62653d097Ff85` (39 karakter hex —
> kurang satu `f` setelah `CA`). Semua probe Optimism berparameter alamat di
> ronde 1–2 (`eth_getCode`, `eth_getStorageAt`, `eth_call`, `eth_getLogs`
> ber-address) **BATAL** dan tidak dipakai di dokumen ini. Alamat benar,
> diverifikasi ke Circle docs dan Optimism docs:
> `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85`, diukur ulang di ronde 3.

---

## 0. Metodologi & batas kepercayaan

**Cara data diambil.** Semua angka dari panggilan HTTP nyata ke endpoint
produksi memakai key `DRPC_1`, dari mesin ini, 2026-12-09, dalam tiga ronde:

| Ronde | Isi | Probe |
|---|---|---|
| 1 | Matriks method, arsip, `eth_getLogs`, batch, burst 30, key salah | 118 |
| 2 | Ulang Optimism (alamat salah — batal), BSC lengkap, `debug_traceTransaction` dengan tracer, burst 5 | 43 |
| 3 | Optimism alamat benar, BSC retry + batas arsip, uji clamp `toBlock` Ethereum | 21 |

Total **182 probe**, estimasi biaya ~3.640 CU (182 × 20 CU flat per dokumen —
tidak ada header CU di respons, jadi ini hitungan dokumen, bukan terukur).
Tidak ada angka yang disalin dari dokumentasi provider kecuali yang ditandai
eksplisit "dokumen".

**Token tidak pernah ditulis di dokumen ini.** Hanya label `DRPC_1` dan nama
variabel. Aturan yang sama dengan riset Alchemy/Ankr.

**Tingkat keyakinan yang dipakai:**

| Tanda | Arti |
|---|---|
| **TERUKUR** | Diulang, hasil konsisten, angka pasti |
| **TERAMATI** | Terlihat jelas, tapi tidak diulang cukup untuk disebut angka pasti |
| **TIDAK KONSISTEN** | Diukur berkali-kali, hasilnya bertentangan — jangan dipakai untuk keputusan |

**Batas yang harus disadari:** ini perilaku satu akun di satu tier pada satu
tanggal. dRPC adalah agregator multi-provider (lihat §4, BSC): satu method
bisa dijawab backend yang berbeda di tiap panggilan, jadi bentuk error bisa
berubah antar ronde. Provider mengubah limit tanpa pemberitahuan. Angka di
sini adalah *observasi*, bukan *kontrak*.

**Head saat ukur.** Ethereum 26.591.885 (ronde 1), 26.591.904 (ronde 2),
26.591.912 (ronde 3). Optimism 160.605.770 (ronde 1), 160.605.865
(ronde 2), 160.605.918 (ronde 3). BSC 138.319.091 (ronde 2),
138.319.324 (ronde 3); ronde 1 head BSC tidak didapat (429, lihat §2).

---

## 1. Endpoint & autentikasi

Format: `https://lb.drpc.live/{chain}/{apikey}`. Apikey ada di **path**,
bukan header. Chain di URL memakai nama jaringan dRPC (`ethereum`, `bsc`,
`optimism`) — bukan nama Kiseki, tapi sama untuk ketiga chain ini.

Key salah → **HTTP 403** dengan body JSON-RPC valid (**TERUKUR**, 1×):

```json
{"jsonrpc":"2.0","id":1,"error":{"code":4,"message":"Your token is invalid or expired"}}
```

Perhatikan: kode `4`, bukan `-32601` dan bukan `-32000`, dan HTTP-nya 403
(bukan 401 seperti Alchemy). Ini penting untuk klasifikasi error — lihat §6.

**Header respons** (TERAMATI, dari semua respons sukses):

| Header | Nilai |
|---|---|
| `X-Drpc-Owner-Tier` | `free` |
| `X-Drpc-Provider-Id` | `drpc-core-free` (sukses); kosong pada 429 |
| `X-Drpc-Trace-Id` | UUID per request |
| `Retry-After`, header CU | tidak ada — tidak pernah teramati |

Tidak ada header yang memberi tahu sisa kuota atau biaya CU per panggilan.

---

## 2. Limit laju dan kuota

| Dimensi | Angka | Sumber |
|---|---|---|
| Kuota | 50 juta CU / 30 hari | dokumen |
| Throughput | 25 RPS | dokumen |
| Timeout maksimum | 2 detik | dokumen — **tidak ditegakkan** (lihat bawah) |
| Batch | maks 3 item | dokumen + **TERUKUR** (§6) |
| Cap log | 10.000 entries | dokumen — **bertentangan** dengan ukur: 20.000 (§5) |
| Biaya per method | flat 20 CU; beberapa method 0 CU; minimum 10 CU untuk rate limiting | dokumen — **tidak terverifikasi** dari respons (tidak ada header CU) |

**TERAMATI — 429 muncul intermiten pada laju rendah.** 9 dari 182 probe
dijawab 429 (ronde 1: 7, ronde 2: 2, ronde 3: 0), **semuanya di BSC**,
padahal probe berjalan sekuensial ~2 req/s — jauh di bawah 25 RPS dokumen.
Bentuknya (**verbatim**, HTTP 429, tanpa header `Retry-After`):

```json
{"jsonrpc":"2.0","id":1,"error":{"code":15,"message":"You reached free plan rate limit, please upgrade to paid plan"}}
```

429 yang sama menimpa probe yang diulang di ronde berikut dan lolos
(mis. `batch-3` BSC: 429 di ronde 1, sukses di ronde 2; `eth_blockNumber`
BSC: 429 di ronde 1, sukses setelahnya). Jadi 429 ini **transien**, bukan
batas keras yang stabil — tapi artinya bucket Kiseki tidak boleh memakai
25 RPS mentah-mentah: laju sekuensial ~2 req/s saja sudah sesekali kena.

**TERAMATI — timeout 2 detik dokumen tidak ditegakkan.** `trace_filter`
Ethereum selesai dalam 10,9 detik (25.680 trace), `eth_getLogs` 100 blok
dalam 3,8 detik. Tidak ada satu pun probe yang mati karena timeout 2 detik.

**TERAMATI — latensi naik dengan konkurensi.** Sekuensial (n=76, tanpa
trace): median **651 ms**, min 443 ms, max 1.990 ms dari mesin ini.
Burst `eth_blockNumber` paralel di Ethereum, semua sukses:

| Paralel | Wall total | Latensi per request |
|---|---|---|
| 5 | 1,8 dtk | 1,4–1,8 dtk |
| 30 | 8,5 dtk | 8,0–8,5 dtk |

Semua request dalam satu burst melambat seragam (bukan antrean FIFO —
yang pertama tidak lebih cepat dari yang terakhir). Konsisten dengan
pembagian resource / throttling konkuren di sisi server, tapi kontensi
jaringan VM ini belum disingkirkan sebagai penyebab. Untuk Kiseki:
jangan andalkan satu key dRPC free untuk chunk `eth_getLogs` paralel
yang berat — itu pekerjaan dispatcher, tapi datanya dicatat di sini.

**Kuota bulanan tidak dimodelkan.** Sama seperti Alchemy: bucket Kiseki
mengatur *laju*, bukan kuota 50 juta CU/30 hari. Proxy tidak akan pernah
menolak request karena kuota habis; yang terjadi adalah provider menolak,
dan itu terlihat sebagai error biasa.

---

## 3. Kemampuan: apa yang benar-benar hidup di Free tier

**TERUKUR** di ketiga chain (kecuali yang ditandai):

| Namespace | Status | Catatan |
|---|---|---|
| `eth_*` | ✅ sebagian | lihat daftar method ditolak di bawah |
| `net_*` | ✅ | `net_version`, `net_peerCount` OK (`0x2a`) |
| `web3_*` | ✅ | `web3_clientVersion` mengembalikan `Geth/v10.0.0/drpc` |
| `trace_*` | ✅ | `trace_transaction`, `trace_block`, `trace_filter` hidup |
| `debug_*` | ✅ dengan syarat | `debug_traceTransaction` hidup **hanya** bila diberi tracer (lihat bawah) |
| `txpool_*` | ❌ | ditolak |
| filter (`eth_newFilter`, …) | ❌ | `eth_newFilter` ditolak; sisanya belum diukur |

Method yang **ditolak** meski terlihat standar (**TERUKUR**):

| Method | Balasan |
|---|---|
| `txpool_content` | HTTP 400, kode `35`, `"method is not available on free plan, please upgrade to paid plan"` (ketiga chain) |
| `eth_newFilter` | HTTP 400, kode `35`, `"method is not available on free plan"` (Ethereum, BSC; Optimism: pesan sama di ronde 2 — tapi ronde itu memakai alamat salah; gate plan ini tidak bergantung pada param, jadi dicatat dengan catatan kaki ini) |

**Dokumen vs ukur — debug/trace.** Dokumen dRPC ("Ethereum API", "Debug
and trace: Available only on paid tier") dan halaman pricing ("Debug and
Trace API" tidak termasuk Free) menyatakan trace/debug hanya untuk paid.
**Ukur berkata sebaliknya** untuk key ini:

- `trace_transaction` ✅ (Ethereum 1 trace, BSC 1, Optimism 2).
- `trace_block` ✅ (Ethereum 3.929 trace / 2,4 dtk; BSC 1.250 / 1,5 dtk;
  Optimism 2.965 / 1,8 dtk).
- `trace_filter` ✅ 10 blok (Ethereum 25.680 trace / 10,9 dtk; BSC 14.480 /
  6,9 dtk; Optimism 24.989 / 10,3 dtk).
- `debug_traceTransaction` ✅ dengan `{"tracer": "callTracer"}` (ketiga
  chain, ~0,6–0,8 dtk) dan `{"tracer": "prestateTracer"}` (Ethereum).

Tanpa tracer, `debug_traceTransaction` gagal — tapi itu error param,
bukan plan gate (**verbatim**, HTTP 400, kode `5`):

```json
{"code":5,"message":"Error: -32602, Tracer object with 'tracer' param is required for debug_traceTransaction"}
```

**Implikasi:** `methods: ["eth_*"]` saja tidak cukup — `trace_*` dan
`debug_traceTransaction` (dengan tracer) **bisa** diklaim untuk key ini,
sementara `txpool_*` dan filter **tidak boleh** diklaim. Klaim harus
mengikuti ukur, bukan halaman pricing.

Metode lain yang hidup tanpa catatan (TERUKUR, ketiga chain):
`eth_blockNumber`, `eth_chainId`, `eth_getBalance`, `eth_getCode`,
`eth_getStorageAt`, `eth_getTransactionCount`, `eth_gasPrice`,
`eth_feeHistory`, `eth_maxPriorityFeePerGas`, `eth_getBlockByNumber`,
`eth_getBlockReceipts` (Ethereum 461 receipt, BSC 90, Optimism 28),
`eth_call`, `eth_estimateGas`, `eth_getProof`,
`eth_getTransactionByHash`, `eth_getTransactionReceipt`,
`eth_coinbase` (mengembalikan `0x0000…0000`), `eth_mining` (`false`).

**Bentuk objek log.** Alamat di objek log dikembalikan **lowercase**
(TERAMATI, mis. `0xdac17f958d2ee523a2206206994597c13d831ec7` untuk USDT
Ethereum) — sama seperti yang diharapkan Kiseki dari upstream, bukan
checksum-case.

---

## 4. State arsip

| Chain | Arsip? | Bukti |
|---|---|---|
| ethereum | ✅ **TERUKUR**, penuh | `totalSupply()` USDT di blok `0x1000000` berbeda dari `latest`; `eth_getBalance` di `head − 100.000` OK; `eth_getCode` USDT di blok `0x1` = `0x` (belum deploy — jawaban arsip yang benar, bukan error) |
| optimism | ✅ **TERUKUR**, penuh | `totalSupply()` USDC di blok `0x1000000` = `0x` (USDC belum deploy di OP saat itu — jawaban arsip yang benar); `eth_getBalance` di `head − 100.000` OK; `eth_getCode` USDC di blok `0x1` = `0x` |
| bsc | ❌ **TIDAK KONSISTEN**, bukan arsip | lihat bawah |

**BSC — batas arsip diukur, bentuk error berubah-ubah.** Metode uji:
`eth_getBalance` alamat probe di kedalaman bertambah dari head
(138.319.091 / 138.319.324):

| Kedalaman | Ronde 2 | Ronde 3 |
|---|---|---|
| head − 128 | ✅ | — |
| head − 1.000 | ✅ | — |
| head − 10.000 | ✅ | — |
| head − 20.000 | — | ❌ kode `27` |
| head − 50.000 | — | ❌ kode `27` |
| head − 100.000 | ❌ kode `-32005` (pesan NodeReal, bawah) | ❌ kode `27` |
| blok `0x1000000` (`eth_call` totalSupply BUSD + `eth_getBalance`) | ❌ kode `27` | ❌ kode `27` |

Batasnya ada di antara 10.000 dan 20.000 blok ke belakang (~8–17 jam di
BSC). Yang lebih penting: **error yang sama dijawab berbeda antar ronde.**
Untuk `head − 100.000`, ronde 2 menjawab (HTTP 200, kode `-32005`):

```json
{"code":-32005,"message":"You have reached the maximum API usage limit of public. If you need higher throughput, please check out https://meganode.nodereal.io/"}
```

— itu pesan **NodeReal / meganode**, bukan dRPC. **Aiko tidak pernah
memanggil NodeReal langsung — semua 182 probe hanya ke `lb.drpc.live`;
pesan NodeReal itu bocor lewat respons dRPC.** Sedangkan ronde 3 untuk
kedalaman yang sama menjawab (HTTP 400, kode `27`):

```json
{"code":27,"message":"Unknown state. First available state is 1"}
```

Pesan kode `27` ini juga yang dijawab untuk `eth_getLogs` BSC di blok
genesis (§5). Artinya endpoint BSC dRPC free di-route ke backend yang
berbeda-beda (salah satunya public node NodeReal), dan backend itu yang
menentukan apakah state lama dijawab, ditolak sebagai "unknown state",
atau ditolak sebagai "usage limit of public". Untuk Kiseki: **`archive:
false` untuk BSC, dan error arsip BSC tidak bisa dipakai sebagai sinyal
yang stabil** — matcher harus konservatif (lihat §6).

---

## 5. `eth_getLogs`: batas 100 range, cap 20.000 hasil

### Batas rentang blok

**TERUKUR (Ethereum, 2×; Optimism dan BSC, 1× valid run + pesan identik).**
Filter sempit: alamat token + topik `Transfer`, ujung di head. Rentang
diukur sebagai `toBlock − fromBlock` (window inklusif = range + 1):

| Window inklusif | Ethereum (USDT) | Optimism (USDC) | BSC (BUSD) |
|---|---|---|---|
| 10 blok | ✅ 1.063 log | ✅ 172 log | ✅ 0 log |
| 100 blok | ✅ 11.884 log | ✅ 1.737 log | ✅ 7 log |
| 101 blok | ✅ 11.995 log (ronde 1), 12.576 log (ronde 2) | ✅ 1.753 log | ✅ 7 log |
| 102 blok | ❌ kode `35` | ❌ kode `35` | ❌ kode `35` |

Pesan penolakan (**verbatim**, HTTP 400, ketiga chain identik):

```json
{"code":35,"message":"ranges over 100 blocks are not supported on free plan"}
```

Jadi batasnya `toBlock − fromBlock ≤ 100` (window inklusif ≤ 101 blok).
Angka ini **lebih longgar dari Alchemy (10 blok)** dan sama di ketiga
chain. Catatan: jumlah log BSC sangat kecil (7 log BUSD `Transfer` dalam
100 blok) — itu data apa adanya, bukan indikasi filter rusak; window yang
sama diulang 101 blok juga 7 log.

### Batas jumlah hasil

**TERUKUR — cap 20.000 hasil, bukan 10.000 seperti dokumen.** Tanpa
filter alamat, Ethereum 32 blok gagal (HTTP 200, kode `-32602`,
**verbatim**):

```json
{"code":-32602,"message":"query exceeds max results 20000, retry with the range 26591854-26591865"}
```

Optimism tanpa filter 10 blok gagal dengan pesan yang sama polanya
(`retry with the range 160605761-160605768`). Sebagai pembanding tanpa
filter yang lolos: Ethereum 10 blok = 10.784 log (3,6 dtk), BSC 10 blok =
6.243 log (2,4 dtk). Pesan menyertakan rentang yang disarankan; rentang
itu 12 blok (Ethereum) dan 8 blok (Optimism) — bukan hasil bagi
20.000/rata-rata yang sederhana, jadi jangan mengandalkan rumus
saranannya, hanya cap 20.000-nya.

### `toBlock` melewati head: dipangkas, bukan ditolak

**TERUKUR (Ethereum).** `fromBlock = head − 2`, `toBlock = head + 5`
dengan head diambil sesaat sebelum panggilan: sukses, bukan error
(berbeda dari Alchemy yang menolak dengan `-32602`). Uji clamp ronde 3,
dua panggilan berurutan dengan `fromBlock` sama: `toBlock = head` →
**313 log**; `toBlock = head + 5` → **313 log, identik**. Jadi dRPC
memangkas `toBlock` ke head. Optimism dan BSC juga sukses untuk
`toBlock = head + 5` (Optimism 125 log, BSC 0 log) — TERAMATI, tanpa uji
identik seperti Ethereum.

### Log di rentang lama (arsip)

| Chain | Rentang 10 blok, 1 jt blok ke belakang | Blok `0x0`–`0x9` |
|---|---|---|
| ethereum | ✅ 508 log | ✅ 0 log |
| optimism | ✅ 59 log | ✅ 0 log |
| bsc | ❌ `-32602` `"only the latest 250 blocks are served: fromBlock must be >= 138318881"` (ronde 2, head 138.319.091) — **tapi** `head − 300` lolos di ronde 3 (1 log) | ❌ kode `27` `"Unknown state. First available state is 1"` |

BSC lagi-lagi **TIDAK KONSISTEN**: pesan "latest 250 blocks" dari satu
backend bertentangan dengan `head − 300` yang lolos lewat backend lain.
Untuk Kiseki: log BSC di luar ~250 blok terakhir tidak bisa diandalkan;
batas pastinya tidak bisa ditetapkan dari data ini.

---

## 6. Batch, bentuk error, dan klasifikasi

**Batch — TERUKUR, maks 3 item.** `eth_blockNumber` × N dalam satu body:

| N | Hasil |
|---|---|
| 2, 3 | ✅ semua dijawab |
| 4, 5 | ❌ HTTP 400, tiap item error kode `31` (**verbatim**): `"Batch of more than 3 requests are not allowed on free plan, to use this feature register paid account at drpc.org"` |

Sesuai dokumen. Implikasi: Kiseki mengirim batch per item (bukan satu
body batch besar) ke dRPC, atau membatasi batch ke 3 — itu keputusan
desain, dicatat di sini sebagai fakta batasnya saja.

**Tabel bentuk error** (semua **TERUKUR**, pesan verbatim di atas):

| Situasi | HTTP | Kode | Pesan |
|---|---|---|---|
| Key salah | 403 | `4` | `Your token is invalid or expired` |
| Rate limit free tier | 429 | `15` | `You reached free plan rate limit, please upgrade to paid plan` |
| Method tidak ada di free tier | 400 | `35` | `method is not available on free plan, please upgrade to paid plan` (txpool) / `method is not available on free plan` (filter) |
| Rentang `eth_getLogs` > 100 | 400 | `35` | `ranges over 100 blocks are not supported on free plan` |
| Hasil `eth_getLogs` > 20.000 | 200 | `-32602` | `query exceeds max results 20000, retry with the range <a>-<b>` |
| Batch > 3 item | 400 | `31` (per item) | `Batch of more than 3 requests are not allowed on free plan, to use this feature register paid account at drpc.org` |
| State BSC terlalu lama | 400 | `27` | `Unknown state. First available state is 1` |
| State BSC terlalu lama (backend lain) | 200 | `-32005` | `You have reached the maximum API usage limit of public. If you need higher throughput, please check out https://meganode.nodereal.io/` |
| `debug_traceTransaction` tanpa tracer | 400 | `5` | `Error: -32602, Tracer object with 'tracer' param is required for debug_traceTransaction` |
| Param alamat ganjil (salah ketik pengukur) | 400 | `-32601` | `json: cannot unmarshal hex string of odd length into Go value of type common.Address` |

**Catatan klasifikasi untuk matcher Kiseki:**

- Kode `35` dipakai untuk **tiga hal berbeda**: method gate, rentang log,
  dan (di dokumen lain) pesan generik. Matcher limit `eth_getLogs` harus
  membaca pesan (`ranges over 100 blocks`), bukan kode saja — persis
  pelajaran Alchemy `-32600`.
- Kode `-32602` dipakai untuk **cap hasil log** (pesan `query exceeds max
  results 20000`) dan untuk **rentang log BSC** (pesan `only the latest
  250 blocks are served`) — dua limit berbeda, satu kode. Matcher harus
  membedakan lewat pesan; yang pertama `result_count`, yang kedua
  `block_range`.
- Kode `27` dan `-32005` untuk arsip BSC **tidak stabil antar backend** —
  matcher arsip harus konservatif: klaim `archive: false` untuk BSC saja,
  jangan mengandalkan pola pesan ini untuk regroup yang presisi.
- 429 kode `15` tidak membawa `Retry-After`; `parseRetryAfter` tidak
  punya apa-apa untuk dibaca di sini.
- Kode `4` (key salah) adalah HTTP 403 — klasifikasi `unauthorized` di
  engine harus mengenali 403 + kode ini, bukan hanya 401.

---

## 7. Tabel CU — spot-check

Tabel CU dRPC tidak bisa dikonfirmasi dari respons (tidak ada header CU,
tidak ada endpoint pemakaian yang diukur). Yang bisa dicatat:

| Method | CU di dokumen | Catatan ukur |
|---|---|---|
| `eth_chainId`, `net_version`, dll | 0 | wajar; tidak terlihat membebani apa pun |
| `eth_blockNumber`, `eth_call`, `eth_getLogs`, `trace_*`, `debug_*` | 20 flat | tidak terbantahkan, tidak terkonfirmasi ketat — limit tidak pernah tercapai sebagai kalibrasi |
| semua method | minimum 10 untuk rate limiting | dokumen |

Angka-angka ini **tidak terbantahkan** oleh pengukuran, tapi juga tidak
terkonfirmasi ketat. Untuk `costs.ts` package, 20 flat adalah angka
dokumen — tulis sebagai dokumen, bukan TERUKUR.

---

## 8. Nilai yang bisa dipakai package `@kiseki/drpc` (implikasi, bukan keputusan)

| Fakta | Nilai |
|---|---|
| URL per chain | `https://lb.drpc.live/{ethereum,bsc,optimism}/{apikey}` (key di path) |
| Method diklaim | `eth_*`, `trace_*`, `debug_traceTransaction` (dengan tracer — Kiseki tidak mengontrol param tracer client, jadi klaim `debug_*` perlu dipikirkan di proposal; data mentahnya: hidup bila tracer diberi) |
| Method **tidak** diklaim | `txpool_*`, filter (`eth_newFilter`, `eth_getFilterChanges`, `eth_getFilterLogs`, `eth_newPendingTransactionFilter`, `eth_newBlockFilter` — yang terakhir tiga belum diukur, hanya dokumen) |
| `eth_getLogs` `maxBlockRange` (inklusif) | **101** (range `to-from ≤ 100`) |
| `eth_getLogs` `maxResults` | **20000** |
| `eth_getLogs` `archive` | ethereum `true`, optimism `true`, bsc `false` |
| `archive` instance | ethereum `true`, optimism `true`, bsc `false` |
| Bucket | **jangan** 25 RPS mentah-mentah — 429 intermiten teramati pada ~2 req/s sekuensial; angka konservatif diputuskan di proposal |
| Batch | maks 3 item per body |

---

## 9. Daftar tindakan (belum dikerjakan, urut dampak)

| # | Temuan | Dampak | Bagian |
|---|---|---|---|
| 1 | BSC bukan arsip; error arsip berubah bentuk antar backend (kode `27` vs `-32005` pesan NodeReal) | Kiseki tidak boleh mengandalkan dRPC BSC untuk state/log lama; `archive: false` + matcher konservatif | §4, §5, §6 |
| 2 | Batas `eth_getLogs` 101 blok inklusif + cap 20.000 hasil, kode `35`/`-32602` berbagi pesan | Nilai `limits.ts` (101 / 20.000) + matcher berbasis pesan, bukan kode saja | §5, §6 |
| 3 | 429 intermiten di BSC pada laju rendah, tanpa `Retry-After` | Bucket harus konservatif; `parseRetryAfter` tidak dapat apa-apa dari dRPC | §2, §6 |
| 4 | `trace_*`/`debug_*` hidup di Free meski dokumen bilang paid-only | Klaim method mengikuti ukur; tapi `debug_traceTransaction` butuh tracer dari client | §3 |
| 5 | `toBlock` di atas head dipangkas (bukan error) | Berbeda dari Alchemy; pemecah rentang Kiseki boleh mengandalkan clamp ini untuk dRPC — atau tetap memangkas sendiri | §5 |
| 6 | Latensi naik dengan konkurensi (5× ~1,5 dtk; 30× ~8,2 dtk per request) | Satu key free bukan kandidat utama untuk chunk paralel berat | §2 |
| 7 | Filter dan `txpool_*` di-gate kode `35` | Jangan diklaim di `methods` | §3 |

---

## Lampiran: perintah reproduksi

```bash
# muat key tanpa mencetaknya (key dilabel DRPC_1, nilainya tidak ada di dokumen ini)
export DRPC_KEY='<isi dari vault/.env — jangan pernah ditulis di dokumen>'

# smoke: chain id + head
curl -s -X POST "https://lb.drpc.live/ethereum/$DRPC_KEY" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'

# eth_getLogs 101 blok inklusif: lolos (USDT Ethereum, Transfer)
curl -s -X POST "https://lb.drpc.live/ethereum/$DRPC_KEY" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x195c24d","toBlock":"0x195c2b1","address":"0xdAC17F958D2ee523a2206206994597C13D831ec7","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]}]}'

# eth_getLogs 102 blok: ditolak kode 35
curl -s -X POST "https://lb.drpc.live/ethereum/$DRPC_KEY" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x195c24d","toBlock":"0x195c2b2","address":"0xdAC17F958D2ee523a2206206994597C13D831ec7","topics":["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"]}]}'

# key salah: HTTP 403 kode 4
curl -s -w ' [HTTP %{http_code}]\n' -X POST "https://lb.drpc.live/ethereum/invalid_key" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'

# debug_traceTransaction butuh tracer (tanpa tracer: kode 5)
# ambil dulu satu tx hash dari blok latest, lalu:
curl -s -X POST "https://lb.drpc.live/ethereum/$DRPC_KEY" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"debug_traceTransaction","params":["<txhash>","{\"tracer\":\"callTracer\"}"]}'
```

Skrip ukur (bukan bagian repo, hanya reproduksi): `~/workspace/.scratch/drpc_measure.py`
(ronde 1), `drpc_measure_r2.py` (ronde 2), `drpc_measure_r3.py` (ronde 3).
Output mentah: `/tmp/drpc_results.jsonl`, `/tmp/drpc_results_r2.jsonl`,
`/tmp/drpc_results_r3.jsonl` (sementara — tidak berisi key atau URL).
