# Pemetaan Blockscout ke Namespace Kanonik

> Status: **pemetaan kandidat**, 2026-12-05. Bukan dokumen desain dan
> bukan keputusan — hanya perbandingan fakta: endpoint Blockscout apa
> yang ada, method Ankr apa yang jadi pembanding, dan method kanonik
> mana yang sudah ada atau masih harus dibuat.
>
> Acuan fakta: Riset Provider Blockscout (pengukuran 4 Desember 2026),
> daftar endpoint resmi Blockscout (175 endpoint REST, dibaca
> 4 Desember 2026), dan daftar 17 method Ankr Advanced API dari
> proposal provider Ankr. Endpoint yang ditandai "dokumen" belum
> diukur; endpoint yang ditandai "terukur" sudah dipanggil langsung.
>
> **Dokumen ini hanya tentang pemetaan.** Keputusan desain — cakupan
> fase pertama, urutan implementasi, dan apakah Blockscout menjadi
> default — ada di proposal Blockscout sebagai upstream kanonik.

---

## 0. Cara membaca pemetaan ini

| Tanda | Arti |
|---|---|
| **TERUKUR** | Dipanggil langsung, respons direkam |
| **TERUKUR (kosong)** | Dipanggil langsung, dijawab 200 tetapi `items: []` |
| **TERAMATI** | Terlihat jelas, tapi tidak diulang cukup untuk disebut angka pasti |
| **TIDAK KONSISTEN** | Diukur berkali-kali, hasilnya bertentangan |
| **dokumen** | Hanya dari daftar endpoint/dokumentasi resmi, belum diukur |

**Tingkat (tier) kandidat** adalah urutan kegunaan yang diusulkan
untuk dibahas, bukan urutan implementasi yang sudah diputuskan.
Tier 1 = bentuknya sudah terukur berisi dan padanannya di kanonik
jelas. Tier 2 = berguna tetapi bentuknya belum terukur berisi, atau
butuh skema kanonik baru yang belum dirancang. Tier 3 = tidak cocok
menjadi method kanonik.

Satu hal yang berlaku untuk semua baris: **Blockscout tidak bisa
melayani method node** (`eth_*`, `trace_*`, `debug_*`). Pemetaan ini
hanya mencakup data explorer (data terindeks). Method node tetap
dilayani Alchemy dan Ankr node, dan tidak masuk pemetaan ini.

---

## 1. Enam method kanonik yang sudah ada

| Method kanonik | Ankr | Blockscout | Status pemetaan |
|---|---|---|---|
| `kiseki_getTokenTransfers` | `ankr_getTokenTransfers` | `GET /addresses/{address}/token-transfers?type=` | **TERUKUR**, 50 item, 2,61 detik. Satu tipe per panggilan; tanpa filter kontrak dan tanpa filter blok |
| `kiseki_getTransactionsByAddress` | `ankr_getTransactionsByAddress` | `GET /addresses/{address}/transactions` | **TERUKUR**, 50 item, 2,79 detik. Tanpa filter blok |
| `kiseki_getAccountBalance` | `ankr_getAccountBalance` | `GET /addresses/{address}` + `GET /addresses/{address}/token-balances` | **Sebagian TERUKUR.** Saldo native terukur (string desimal wei). Saldo token **tidak terukur**: `token-balances` timeout >20 detik, 2× |
| `kiseki_getNFTsByOwner` | `ankr_getNFTsByOwner` | `GET /addresses/{address}/tokens?type=ERC-721,ERC-1155` dan `GET /addresses/{address}/nft` | **Tidak terukur.** Daftar token timeout >20 detik, 2×. Endpoint `/nft` belum diukur |
| `kiseki_getNFTMetadata` | `ankr_getNFTMetadata` | `GET /tokens/{address}/instances/{tokenId}` | **Tidak terukur.** Alamat uji salah format lalu koneksi terputus |
| `kiseki_getTokenPrice` | `ankr_getTokenPrice` | `GET /tokens/{address}` (`exchange_rate`) | **Tidak ada padanan penuh.** Harga ada (`exchange_rate: "0.999148"` untuk USDC, **TERUKUR**), tetapi tidak ada field timestamp di mana pun, sedangkan skema kanonik mewajibkan `updatedAt` |

Kesimpulan tier ini: untuk dua method pertama, Blockscout adalah
pengganti Ankr yang sah. Untuk saldo, hanya native yang sah pada
fase pertama. Untuk NFT dan harga, Blockscout **bukan** pengganti
Ankr — Ankr tetap satu-satunya penyedia sampai data Blockscout-nya
terukur.

---

## 2. Tier 1 — kandidat baru, bentuknya sudah terukur berisi

Kandidat yang paling kuat: endpointnya dijawab berisi, bentuknya
jelas, dan tidak ada padanannya di Ankr Advanced API.

### 2.1 Transaksi internal

| | |
|---|---|
| Endpoint | `GET /addresses/{address}/internal-transactions`, `GET /transactions/{hash}/internal-transactions`, `GET /blocks/{number}/internal-transactions`, `GET /internal-transactions` |
| Pengukuran | **TERUKUR** untuk alamat kontrak USDC: 50 item, 2,95 detik, 168 KB. Satu item membawa `block_number`, `created_contract`, `error`, `from`, `gas_limit`, `index`, `success`, `timestamp`, `to`, `transaction_hash`, `transaction_index`, `type`, `value`. Untuk transaksi transfer sederhana: **TERUKUR (kosong)**, `items: []` |
| Ankr | Tidak ada. Ankr Advanced API tidak punya method internal transaction |
| Kandidat kanonik | `kiseki_getInternalTransactionsByAddress`, `kiseki_getInternalTransactionsByTransaction` |
| Kenapa penting | Transfer nilai yang tidak terlihat di transaksi top-level — panggilan antar kontrak, pembuatan kontrak, dan pengembalian dana — hanya terlihat di sini. Untuk analisis exploit, ini sering kali jalur uangnya |
| Catatan | Daftar internal per alamat EOA yang sibuk timeout >15 detik, 1× (alamat Vitalik). Daftar per kontrak USDC cepat. Paginasi keyset yang sama seperti daftar lain (50 item) |

### 2.2 Detail transaksi tunggal

| | |
|---|---|
| Endpoint | `GET /transactions/{hash}` |
| Pengukuran | **TERUKUR**, 10.246 byte, 1,97 detik. Field: `hash`, `value` (string desimal), `gas_price`, `gas_used`, `block_number` (integer), `timestamp` ISO, `status`, `result` (`success`), `revert_reason`, `from`/`to` sebagai objek, `decoded_input`, `token_transfers`, `fee` sebagai objek, `confirmations` |
| Ankr | Ada `ankr_getTransactionsByHash`, tetapi **bukan** method kanonik hari ini |
| Kandidat kanonik | `kiseki_getTransactionByHash` |
| Kenapa penting | Satu panggilan untuk status, alasan revert, input yang sudah didekode, dan transfer token di dalam transaksi — tanpa harus mengambil satu halaman riwayat lalu mencari hash-nya |
| Catatan | `revert_reason` terukur `null` pada transaksi sukses; bentuknya pada transaksi gagal belum terukur. `decoded_input` terukur `null` pada transfer sederhana; bentuk pada panggilan kontrak belum terukur |

### 2.3 Detail blok tunggal

| | |
|---|---|
| Endpoint | `GET /blocks/{block_hash_or_number}`, `GET /blocks/{number}/transactions` |
| Pengukuran | **TERUKUR** untuk blok 26557417: 1.298 byte, 1,16 detik. Field: `height` (integer), `hash`, `parent_hash`, `timestamp`, `miner` sebagai objek, `gas_used`, `gas_limit`, `transactions_count` (287), `internal_transactions_count` (2009), `withdrawals_count`, `size`, `base_fee_per_gas` |
| Ankr | Ada `ankr_getBlocks`, tetapi **bukan** method kanonik hari ini |
| Kandidat kanonik | `kiseki_getBlockByNumber`, `kiseki_getBlockTransactions` |
| Kenapa penting | Jangkar waktu dan konteks untuk semua analisis lain: blok berapa, siapa miner/validator-nya, berapa transaksi dan internal transaction di dalamnya |
| Catatan | `miner` adalah objek alamat, bukan string. `height` integer, bukan hex — pemetaan harus mengonversi seperti pada transaksi |

### 2.4 Penghitung alamat

| | |
|---|---|
| Endpoint | `GET /addresses/{address}/counters` |
| Pengukuran | **TIDAK KONSISTEN.** Percobaan pertama: HTTP 500 `"Internal server error"`. Percobaan ulang: HTTP 200, 118 byte, 0,60 detik, `{"transactions_count":…, "token_transfers_count":…, "gas_usage_count":…, "validations_count":…}` |
| Ankr | Tidak ada padanan langsung |
| Kandidat kanonik | `kiseki_getAddressCounters` |
| Kenapa penting | Satu panggilan ringan untuk mengetahui apakah sebuah alamat layak dikejar lebih jauh (berapa transaksi, berapa transfer) sebelum mengambil halaman riwayat yang berat |
| Catatan | Bentuk suksesnya sederhana dan sudah terukur, tetapi 500 pertamanya harus dicatat: endpoint ini pernah gagal tanpa sebab yang terlihat, dan klasifikasi 500-nya harus "upstream tidak sehat", bukan error final |

### 2.5 Ringkasan transaksi

| | |
|---|---|
| Endpoint | `GET /transactions/{hash}/summary` |
| Pengukuran | **TERUKUR** (bentuk luar saja): HTTP 200, 9.293 byte, 1,89 detik, kunci terluar `{"data": …, "success": …}`. Isi `data` belum diperiksa field per field |
| Ankr | Tidak ada |
| Kandidat kanonik | `kiseki_getTransactionSummary` — atau tidak dijadikan kanonik sama sekali, karena isinya ringkasan berbahasa manusia |
| Kenapa dipertimbangkan | Penjelasan transaksi dalam bahasa yang mudah dibaca, berguna untuk laporan, bukan untuk analisis mesin |
| Catatan | **Tertahan.** Isi `data` harus diperiksa dulu sebelum diputuskan: bila isinya teks bebas yang berubah-ubah per tipe transaksi, skema kanonik yang strict akan sulit dibuat. Jangan dijadikan kanonik dari bentuk luarnya saja |

---

## 3. Tier 2 — kandidat baru, bentuknya belum terukur berisi

Berguna, tetapi satu atau lebih bagiannya belum terukur — bentuk
suksesnya kosong, terputus, atau hanya dari dokumen.

### 3.1 Log (pengganti `eth_getLogs` yang terindeks)

| | |
|---|---|
| Endpoint | `GET /addresses/{address}/logs`, `GET /transactions/{hash}/logs`, `GET /token-transfers` (daftar global) |
| Pengukuran | **TERUKUR (kosong)** untuk transaksi transfer sederhana dan untuk alamat EOA: `{"items": [], "next_page_params": null}`. **Timeout >15 detik** untuk log alamat kontrak USDC yang sibuk |
| Ankr | Ada `ankr_getLogs`, tetapi **bukan** method kanonik hari ini |
| Kandidat kanonik | `kiseki_getLogsByAddress`, `kiseki_getLogsByTransaction` |
| Kenapa penting | Ini jawaban terindeks untuk masalah yang sama dengan proposal pemecahan rentang `eth_getLogs`: log tanpa harus memecah rentang blok mentah. Bila endpoint ini andal, ia mengurangi kebutuhan memecah rentang |
| Catatan | Belum ada satu pun item log yang berhasil direkam — semua pengukuran berisi kosong atau timeout. Bentuk item log (field `topics`, `data`, `logIndex`) **belum terukur**. Jangan merancang skemanya sebelum satu halaman berisi berhasil direkam, memakai alamat kontrak yang aktif tetapi tidak sebesar USDC |

### 3.2 Pemegang token

| | |
|---|---|
| Endpoint | `GET /tokens/{address}/holders`, `GET /tokens/{address}/holders/csv` |
| Pengukuran | **TIDAK KONSISTEN.** Dua percobaan `holders` untuk USDC gagal `IncompleteRead` setelah ~16–17 KB terbaca dari ~21 KB yang dijanjikan. Tidak ada satu halaman lengkap yang berhasil direkam |
| Ankr | Ada `ankr_getTokenHolders` dan `ankr_getTokenHoldersCount`, tetapi **bukan** method kanonik hari ini |
| Kandidat kanonik | `kiseki_getTokenHolders`, `kiseki_getTokenHoldersCount` |
| Kenapa penting | Distribusi pemegang: siapa pemegang terbesar, berapa banyak pemegang — data dasar untuk menilai apakah sebuah token terkonsentrasi |
| Catatan | Kegagalan `IncompleteRead` yang berulang pada ukuran yang sama perlu diselidiki dulu (apakah responsnya memang terpotong di sisi server, atau klien pengukur yang bermasalah) sebelum endpoint ini dijadikan kanonik |

### 3.3 Kontrak: sumber dan ABI

| | |
|---|---|
| Endpoint | `GET /smart-contracts/{address}`, `GET /smart-contracts` |
| Pengukuran | **TIDAK KONSISTEN.** Percobaan pertama untuk USDC: HTTP 500 `"Internal server error"`. Percobaan ulang: `IncompleteRead` setelah 16.384 byte terbaca. Tidak ada satu respons lengkap yang berhasil direkam |
| Ankr | Tidak ada |
| Kandidat kanonik | `kiseki_getContractSource`, `kiseki_getContractAbi` (atau satu method dengan keduanya) |
| Kenapa penting | Untuk red-teaming, ini salah satu yang paling berharga: sumber kontrak terverifikasi dan ABI-nya, tanpa harus lewat Etherscan. Ankr tidak punya ini sama sekali |
| Catatan | Respons kontrak yang terverifikasi besar (sumber + ABI + metadata kompilasi). Bentuknya harus direkam lengkap dulu — termasuk bagaimana kontrak yang **tidak** terverifikasi dijawab — sebelum skema kanoniknya dirancang. Ukuran respons juga perlu dipikirkan: satu sumber kontrak bisa jauh lebih besar dari satu halaman transaksi |

### 3.4 Riwayat saldo native

| | |
|---|---|
| Endpoint | `GET /addresses/{address}/coin-balance-history`, `GET /addresses/{address}/coin-balance-history-by-day` |
| Pengukuran | **Tidak terukur.** Satu percobaan: `RemoteDisconnected` (koneksi terputus tanpa respons) |
| Ankr | Tidak ada |
| Kandidat kanonik | `kiseki_getCoinBalanceHistory` |
| Kenapa dipertimbangkan | Saldo native pada titik waktu tertentu — berguna untuk rekonstruksi "berapa yang dimiliki alamat ini saat kejadian X" |
| Catatan | Parameter dan bentuk responsnya hanya dari dokumen. Perlu satu pengukuran berhasil sebelum dipetakan |

### 3.5 Transfer token per transaksi dan per token

| | |
|---|---|
| Endpoint | `GET /transactions/{hash}/token-transfers`, `GET /tokens/{address}/transfers` |
| Pengukuran | **Belum diukur** (dokumen saja) |
| Ankr | Tercakup sebagian oleh `ankr_getTokenTransfers` (per alamat), bukan per transaksi atau per token |
| Kandidat kanonik | `kiseki_getTokenTransfersByTransaction`, `kiseki_getTokenTransfersByToken` |
| Kenapa dipertimbangkan | Melengkapi method transfer yang sudah ada: transfer di dalam satu transaksi tertentu, atau semua transfer untuk satu token tertentu |
| Catatan | Bentuk itemnya kemungkinan sama dengan transfer per alamat yang sudah terukur, tetapi itu dugaan — harus diukur, bukan diasumsikan |

### 3.6 NFT per alamat (endpoint khusus)

| | |
|---|---|
| Endpoint | `GET /addresses/{address}/nft`, `GET /addresses/{address}/nft/collections` |
| Pengukuran | **Belum diukur** (dokumen saja) |
| Ankr | `ankr_getNFTsByOwner` sudah kanonik |
| Kandidat kanonik | Tidak ada nama baru — ini jalur Blockscout untuk `kiseki_getNFTsByOwner` yang sudah ada |
| Catatan | Endpoint daftar token umum timeout; endpoint `/nft` yang khusus ini belum dicoba dan mungkin lebih ringan. Bila ia menjawab, ia bisa menjadi jalur Blockscout untuk method NFT yang sudah ada, tanpa method kanonik baru |

### 3.7 Pencarian

| | |
|---|---|
| Endpoint | `GET /search?q=`, `GET /search/check-redirect`, `GET /search/quick` |
| Pengukuran | **Belum diukur** (dokumen saja) |
| Ankr | Tidak ada |
| Kandidat kanonik | `kiseki_search` |
| Kenapa dipertimbangkan | Mencari alamat, transaksi, blok, atau token dari satu string — berguna untuk agen yang hanya punya nama token atau sebagian hash |
| Catatan | Hasil pencarian campur jenis (alamat, token, blok). Skema kanonik untuk hasil campur jenis lebih rumit daripada daftar sejenis, dan kegunaannya untuk agen red-team lebih kecil daripada Tier 1. Prioritas rendah |

---

## 4. Tier 3 — tidak cocok menjadi method kanonik

| Endpoint / kelompok | Alasan |
|---|---|
| Ekspor CSV (`…/csv`, `…/token-transfers/csv`, `…/holders/csv`) | Bukan JSON; format berkas, bukan data terstruktur untuk agen |
| `GET /transactions/watchlist`, `GET /main-page/transactions/watchlist` | Butuh akun yang login; bukan data publik |
| `POST /tokens/batch`, `PATCH …/refetch-metadata`, `POST …/audit-reports` | Operasi tulis atau pemicu ulang; namespace kanonik hanya baca. `POST /tokens/batch` memang baca, tetapi masih berstatus spesifikasi saja di v12 dan belum diukur |
| Statistik dan grafik (`/stats`, `/stats/charts/*`, `/stats/hot-smart-contracts`) | Agregat dan grafik untuk tampilan, bukan data per alamat/transaksi; dan sebagian hanya relevan untuk UI explorer |
| Konfigurasi (`/config/*`), status indexing (`/main-page/indexing-status`) | Metadata operasional explorer itu sendiri, bukan data chain |
| Endpoint chain-spesifik (Arbitrum batches/messages, Optimism batches/deposits/games, Scroll, beacon/blobs, account abstraction) | Hanya ada di chain tertentu dan mengembalikan 404 atau kosong di chain lain; menjadi method kanonik akan memaksa skema yang tidak berlaku umum. Bila suatu hari dibutuhkan, ia menjadi method kanonik khusus chain, bukan umum |
| `GET /addresses`, `GET /tokens`, `GET /transactions`, `GET /blocks` (daftar global) | Daftar global tanpa filter alamat/token — terlalu luas untuk satu panggilan kanonik dan tidak menjawab pertanyaan agen yang spesifik |

---

## 5. Yang hanya dimiliki Ankr

Untuk kelengkapan: method Ankr Advanced API berikut **tidak ada**
padanannya di Blockscout, jadi Ankr tetap dibutuhkan sebagai
fallback untuk method-method ini bila suatu hari dijadikan kanonik.

| Method Ankr | Keterangan |
|---|---|
| `ankr_getTokenPrice`, `ankr_getTokenPriceHistory` | Harga dengan `updatedAt` (Blockscout punya harga tanpa timestamp) |
| `ankr_getCurrencies` | Daftar mata uang/token yang didukung Ankr |
| `ankr_getBlockchainStats` | Statistik chain versi Ankr |
| `ankr_getInteractions` | Interaksi sebuah alamat menurut Ankr |
| `ankr_getNFTHolders` | Pemegang NFT tertentu (Blockscout punya pemegang instance NFT lewat endpoint lain, belum diukur) |

Sebaliknya, Ankr **tidak punya**: internal transaction, sumber/ABI
kontrak, pencarian, riwayat saldo, ringkasan transaksi, dan
`raw-trace`/`state-changes` per transaksi. Daftar itu adalah
alasan terkuat Blockscout menjadi default untuk data explorer:
bukan karena ia mengulang apa yang Ankr punya dengan lebih murah,
melainkan karena ia punya data yang Ankr tidak punya sama sekali.

---

## 6. Urutan yang diusulkan untuk dibahas

Urutan ini adalah usulan diskusi, bukan keputusan:

1. **Tier 1 dulu** — internal transaction, detail transaksi,
   detail blok, penghitung alamat. Bentuknya sudah terukur berisi
   dan padanannya di kanonik jelas; masing-masing satu endpoint,
   satu skema.
2. **Log setelah satu halaman berisi berhasil direkam** — memakai
   alamat kontrak yang aktif tetapi tidak sebesar USDC, supaya
   bentuk item log terukur sebelum skemanya dirancang.
3. **Kontrak dan pemegang token setelah masalah transportnya
   jelas** — 500 yang kadang muncul dan `IncompleteRead` yang
   berulang harus dijelaskan dulu, karena keduanya menentukan
   apakah endpoint ini bisa diandalkan sebagai default atau hanya
   sebagai fallback.
4. **Tier 2 sisanya** — riwayat saldo, transfer per transaksi/token,
   pencarian — hanya bila ada kebutuhan nyata dari agen, bukan
   karena endpointnya ada.

---

## Lampiran: perintah reproduksi (pengukuran 5 Desember 2026)

```bash
ADDR=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
TX=0x457ce913fdb3f6e473f30a412ccbc0bd5d6c50f9ee5af97f837490c50e7775fd

# Tier 1 — terukur berisi
curl -s "https://eth.blockscout.com/api/v2/addresses/$USDC/internal-transactions" -o /tmp/bs-usdc-internal.json
curl -s "https://eth.blockscout.com/api/v2/transactions/$TX" -o /tmp/bs-tx-detail.json
curl -s "https://eth.blockscout.com/api/v2/blocks/26557417" -o /tmp/bs-block.json
curl -s "https://eth.blockscout.com/api/v2/addresses/$ADDR/counters"

# Tier 2 — belum terukur berisi / tidak konsisten
curl -s "https://eth.blockscout.com/api/v2/addresses/$USDC/logs"
curl -s "https://eth.blockscout.com/api/v2/tokens/$USDC/holders"
curl -s "https://eth.blockscout.com/api/v2/smart-contracts/$USDC"
curl -s "https://eth.blockscout.com/api/v2/addresses/$ADDR/coin-balance-history"
```

File respons sesi ini tersimpan di direktori sementara mesin
pengukuran dan tidak disertakan di repositori; bentuk field yang
dikutip di atas disalin dari respons tersebut.
