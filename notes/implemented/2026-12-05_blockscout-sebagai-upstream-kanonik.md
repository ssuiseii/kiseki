# Blockscout sebagai upstream kanonik

| | |
|---|---|
| **Jenis** | Proposal desain |
| **Status** | Diimplementasikan |
| **Tanggal** | 5 Desember 2026 |
| **Komponen** | Namespace kanonik, transport HTTP di upstream-core, package provider baru, konfigurasi |
| **Prasyarat** | Riset Provider Blockscout; Pemetaan Blockscout ke Namespace Kanonik; Proposal Namespace Kanonik |

---

## Ringkasan

Kiseki sudah punya namespace kanonik untuk data explorer — riwayat
transaksi, transfer token, saldo, NFT, dan harga — tetapi hari ini hanya
Ankr yang melayaninya, dengan tarif 700 kredit per panggilan. Blockscout
punya data yang Ankr tidak punya sama sekali: transaksi internal,
sumber dan ABI kontrak, log terindeks, dan pemegang token. Proposal
ini meminta persetujuan atas satu desain: **Blockscout menjadi upstream
utama untuk data explorer, Ankr menjadi fallback, dengan permukaan
client Kiseki tetap JSON-RPC seperti sekarang, dan REST Blockscout
hanya hidup di dalam sebagai upstream**. Aturan routing Blockscout
yang disepakati: **default-nya host universal dengan apikey**; untuk
chain yang di host universal butuh paid plan (chain featured —
terverifikasi: Base, Polygon, zkSync), **pakai public API
per-instance tanpa key** dengan set header browser.

Yang diminta dari reviewer: persetujuan atas (1) permukaan client yang
tetap JSON-RPC tanpa endpoint REST baru, (2) implementasi transport HTTP
di upstream-core yang selama ini hanya berupa kontrak, (3) package
provider baru untuk Blockscout, (4) rencana method kanonik di bawah —
fase pertama memakai dua method yang sudah ada lewat Blockscout plus
satu method saldo native yang baru, fase kedua menambah lima method
baru dari data yang hanya dimiliki Blockscout — dan (5) aturan paginasi
dan parameter yang tidak bisa diwakili Blockscout di bawah.

## Masalah

Tiga masalah yang saling terkait:

- **Satu penyedia untuk data explorer.** Bila Ankr lambat, mahal, atau
  tidak melayani sebuah chain, tidak ada upstream lain yang bisa
  melayani method kanonik. Router tidak punya kandidat kedua untuk
  method-method itu.
- **Biaya Ankr tinggi untuk query yang umum.** Setiap panggilan
  Advanced API Ankr bernilai 700 kredit, termasuk riwayat transaksi dan
  transfer token yang sifatnya hanya baca dan terindeks. Blockscout,
  menurut dokumennya, menagih kebanyakan endpoint standar 20 kredit
  per panggilan pada tier gratisnya.
- **Transport HTTP.** Kontrak translasi kanonik sudah menyediakan nilai
  transport HTTP untuk provider yang API-nya REST, dan fase pertama
  proposal ini mengimplementasikannya di engine: translasi `http`
  mengirim satu GET per item dan diiklankan di `capability()`, sehingga
  provider REST apa pun — bukan hanya Blockscout — kini bisa masuk ke
  namespace kanonik.

Pengukuran lapangan 4 Desember 2026 menunjukkan Blockscout memang
memetakan ke method kanonik: transaksi per alamat, transfer token per
alamat, saldo native, dan metadata token tunggal semuanya dijawab
dengan bentuk yang bisa dipetakan. Pengukuran yang sama juga menunjukkan
batas-batasnya, dan batas itu yang membentuk cakupan proposal ini.
Pemetaan lanjutan 5 Desember 2026 menunjukkan hal yang lebih penting:
Blockscout punya data yang Ankr tidak punya — transaksi internal,
sumber dan ABI kontrak, log terindeks, pemegang token, dan riwayat
saldo — sehingga menjadikannya sekadar "upstream kedua" akan membuang
data yang justru menjadi alasan ia dipakai.

## Tujuan dan bukan tujuan

**Tujuan:**

- Client tetap memanggil method kanonik yang sama, dengan bentuk yang
  sama, lewat endpoint JSON-RPC Kiseki yang sama. Tidak ada permukaan
  baru yang harus dipelajari client.
- Blockscout menjadi upstream utama untuk method kanonik yang ia
  bisa layani, Ankr menjadi fallback. "Utama" di sini bukan
  prioritas kaku di router — router tidak punya itu — melainkan
  cakupan per method dan bobot kapasitas: untuk method yang
  Blockscout layani, ia mendapat porsi trafik terbesar, dan Ankr
  hanya dipakai bila Blockscout tidak bisa melayani request itu
  atau kehabisan kapasitas. Untuk method yang Blockscout tidak
  bisa layani, Ankr tetap satu-satunya penyedia.
- **Aturan routing Blockscout: universal dulu, public bila
  featured.** Default-nya host universal dengan apikey. Bila host
  universal menolak sebuah chain dengan 402 "featured chain",
  item dipindahkan ke instance public per-instance chain itu
  (tanpa key, dengan set header browser) — bukan error final.
  Dengan aturan ini, chain featured tetap terlayani tanpa paid
  plan, dan kuota kredit free tier hanya dipakai untuk chain yang
  memang tersedia di dalamnya.
- Ankr tetap menjadi fallback untuk method yang Blockscout layani,
  dan tetap menjadi satu-satunya penyedia untuk method yang
  Blockscout tidak bisa layani. Fallback bekerja lewat regroup
  yang sudah ada: item yang Blockscout buktikan tidak bisa layani
  dipindahkan ke Ankr dalam request yang sama.
- Namespace kanonik bertambah dengan method baru dari data yang
  hanya dimiliki Blockscout, sehingga client bisa memakai data itu
  lewat bentuk kanonik yang sama, bukan lewat endpoint provider
  yang berbeda-beda.
- Biaya per panggilan kanonik lewat Blockscout mencerminkan tarif
  Blockscout yang sebenarnya, bukan tarif Ankr.
- Parameter yang tidak bisa diwakili Blockscout tidak menghasilkan
  jawaban yang salah: ia dialihkan ke upstream lain yang bisa, atau
  ditolak dengan jelas — tidak pernah dipotong diam-diam atau ditebak.

**Bukan tujuan:**

- Menambah endpoint REST di Kiseki, atau mengubah server, router,
  pre-flight, grouping, dan regroup.
- Melayani method kanonik NFT dan harga lewat Blockscout pada fase
  pertama, serta melayani `kiseki_getAccountBalance` lewat
  Blockscout — saldonya hanya tersedia sebagai method native yang
  baru pada fase pertama, dan saldo lengkapnya menunggu pengukuran
  endpoint saldo token (alasannya di bawah).
- Mendukung instance Blockscout per-chain tanpa key sebagai jalur
  utama — ia hanya fallback untuk chain featured yang ditolak host
  universal (lihat aturan routing di atas). Chain yang host
  universalnya tersedia tetap lewat host universal dengan key.
- Merancang perilaku untuk node non-arsip, atau menentukan bentuk 429
  Blockscout yang belum teramati.

## Proposal

### 1. Permukaan client tetap JSON-RPC — tanpa kecuali

Kiseki tetap satu endpoint JSON-RPC: satu jalur autentikasi, satu
pipeline batch, satu model kuota, satu taksonomi error. Client yang
memanggil method kanonik tidak tahu — dan tidak perlu tahu — apakah
di belakangnya ada Ankr yang berbicara JSON-RPC atau Blockscout yang
berbicara REST. REST hanya ada di sisi upstream, di dalam package
provider, dan tidak pernah bocor ke client dalam bentuk URL, bentuk
error, atau bentuk paginasi Blockscout.

### 2. Transport HTTP diimplementasikan di upstream-core

Kontrak translasi sudah menyediakan transport HTTP; engine yang
melaksanakannya:

- **Transport GET generik.** Sejajar dengan transport POST JSON yang
  sudah ada: satu panggilan GET dengan timeout per percobaan, sinyal
  pembatalan yang sama, dan klasifikasi kegagalan transport yang sama
  (timeout, jaringan, tidak pernah sampai). Kegagalan koneksi yang
  membuktikan request tidak pernah sampai tetap dibedakan dari
  kegagalan yang ambigu, seperti pada transport yang sudah ada.
- **Kontrak translasi diperluas secara aditif.** Untuk transport HTTP,
  translasi menyatakan cara membangun request HTTP dari parameter
  kanonik: path relatif dan parameter query. Pemetaan respons tetap
  memakai fungsi yang sama, hanya saja yang diterima adalah body JSON
  yang sudah diurai, bukan hasil JSON-RPC. Translasi JSON-RPC yang
  sudah ada tidak berubah dan tetap sah tanpa diubah.
- **Iklan cakupan mengikuti kemampuan engine.** Begitu engine bisa
  mengirim transport HTTP, method kanonik dengan translasi HTTP
  diiklankan seperti method JSON-RPC lainnya — diturunkan dari daftar
  method instance, bukan dikonfigurasi terpisah.

### 3. Package provider baru untuk Blockscout

Package tipis, mengikuti pola provider yang sudah ada: tabel cost,
pemetaan alias chain, dan tabel translasi — tanpa logika routing,
pemilihan apikey, atau klasifikasi HTTP di dalamnya.

- **Satu instance per chain, ke host universal.** Instance menunjuk
  host universal Blockscout dengan identitas chain numerik di path
  (ethereum 1, base 8453, dan seterusnya). Tabel alias nama chain
  Kiseki ke identitas numerik Blockscout hidup di package; chain
  tanpa alias dianggap parameter tidak valid, tidak pernah ditebak.
- **Instance public sebagai fallback untuk chain featured.** Untuk
  chain yang host universal tolak dengan 402 "featured chain"
  (terverifikasi: Base, Polygon, zkSync), package mendaftarkan
  satu instance kedua ke host public per-instance chain itu
  (tanpa key, dengan set header browser dari butir di bawah).
  Instance public ini hanya dipakai bila instance universal
  mengembalikan 402 featured-chain untuk chain itu — ia bukan
  jalur utama dan bukan fallback umum untuk semua kegagalan.
  Chain yang tidak punya host public per-instance (terverifikasi:
  BSC — host universal 404 dan tidak ada host per-instance)
  tidak mendapat instance kedua; ia tetap dilayani penyedia lain.
- **Apikey lewat header.** Apikey Blockscout dikirim sebagai header
  otorisasi, memakai mekanisme header tambahan yang sudah ada di
  kontrak adapter. Validasi konfigurasi yang mewajibkan placeholder
  apikey di path URL dilonggarkan untuk instance seperti ini: URL
  template Blockscout adalah base URL tanpa placeholder di path.
- **Identitas bucket adalah Blockscout.** Semua instance Blockscout
  memakai identitas provider yang sama, sehingga satu apikey berbagi
  satu himpunan bucket lintas chain, seperti pada provider lain.
- **Header browser untuk instance per-chain.** Pengukuran 5 Desember
  2026 membuktikan host per-instance (mis. Base) menolak request
  dengan User-Agent saja, tetapi menjawab bila request membawa set
  header lengkap seperti browser: `Accept`, `Accept-Language`,
  `Referer` halaman yang relevan, `Sec-Ch-Ua*`, dan `Sec-Fetch-*`.
  Karena itu instance Blockscout per-chain — bila dipakai — harus
  mengirim set header itu pada setiap panggilan GET, bukan hanya
  User-Agent. Tanpa set header ini, instance per-chain tidak bisa
  dipakai dari mesin yang diblokir Cloudflare; dengan set ini, ia
  menjawab. Catatan: ini berlaku untuk per-instance; host universal
  memakai otorisasi Bearer dan tidak butuh set header ini untuk
  lewat, meskipun set header yang sama tidak merugikan.
- **Cost 20 per panggilan.** Tabel cost package menetapkan 20 untuk
  method Blockscout — angka dokumen untuk endpoint standar, terukur
  5 Desember 2026 lewat header respons host universal — dan
  operator tetap bisa menimpanya per instance. Kuota bulanan tidak
  dimodelkan, sama seperti pada provider lain.

### 4. Rencana method kanonik: tiga fase

Rencana ini adalah inti proposal yang diperbarui. Setiap method
dinyatakan bersama fungsinya — apa pertanyaan client yang ia jawab —
dan penyedianya. "Utama" berarti Blockscout mendapat porsi trafik
terbesar untuk method itu lewat cakupan per method dan bobot
kapasitas; "fallback" berarti Ankr dipakai bila Blockscout tidak
bisa melayani request itu atau kehabisan kapasitas. Tidak ada
prioritas kaku baru di router.

#### Fase pertama — method yang sudah ada, lewat Blockscout

| Method kanonik | Fungsi | Penyedia |
|---|---|---|
| `kiseki_getTransactionsByAddress` | Riwayat transaksi sebuah alamat, terbaru dulu, 50 per halaman. Pertanyaan yang dijawab: "apa saja yang dilakukan alamat ini?" | Blockscout utama, Ankr fallback |
| `kiseki_getTokenTransfers` | Riwayat transfer token (ERC-20, ERC-721, atau ERC-1155 — satu tipe per panggilan) sebuah alamat. Pertanyaan yang dijawab: "token apa saja yang masuk dan keluar dari alamat ini?" | Blockscout utama, Ankr fallback |
| `kiseki_getNativeBalance` (baru) | Saldo native coin sebuah alamat pada saat ini. Pertanyaan yang dijawab: "berapa ETH/BNB/native yang dimiliki alamat ini sekarang?" — tanpa daftar token. Method ini baru karena saldo native Blockscout terukur, sedangkan bagian tokennya tidak | Blockscout saja |

Tiga catatan atas fase pertama:

- `kiseki_getAccountBalance` **tetap Ankr saja** pada fase pertama.
  Method itu menjanjikan saldo native beserta daftar token, dan
  Blockscout tidak bisa memenuhi janji bagian tokennya: endpoint
  saldo tokennya tidak menjawab dalam 20 detik pada dua percobaan.
  Melayani method itu lewat Blockscout dengan daftar token kosong
  akan menjadi jawaban yang salah — seolah alamat itu tidak punya
  token — jadi ia tidak dilayani Blockscout sampai keandalan
  endpoint itu terukur. Method saldo native yang baru di atas
  adalah penggantinya yang jujur: ia hanya menjanjikan apa yang
  Blockscout bisa berikan.
- **NFT dan harga tetap Ankr saja** pada fase pertama.
  `kiseki_getNFTsByOwner` dan `kiseki_getNFTMetadata` tidak punya
  satu pun payload Blockscout yang berhasil direkam, dan
  `kiseki_getTokenPrice` butuh `updatedAt` yang tidak ada sumbernya
  di Blockscout. Tanpa fixture respons nyata, translasi ketiganya
  tidak ditulis.
- **Tanpa filter blok dan tanpa filter kontrak** pada fase pertama
  untuk dua method pertama (lihat §6): request berfilter dialihkan
  ke Ankr, bukan ditolak dan bukan diambil halaman demi halaman.

#### Fase kedua — method baru dari data yang hanya dimiliki Blockscout

Lima method baru. Semuanya Blockscout saja, karena Ankr tidak punya
padanannya — kecuali dua yang terakhir, yang Ankr punya dalam bentuk
non-kanonik tetapi belum pernah dijadikan kanonik.

| Method kanonik (baru) | Fungsi | Endpoint Blockscout |
|---|---|---|
| `kiseki_getInternalTransactionsByAddress` | Transaksi internal sebuah alamat: transfer nilai antar kontrak, pembuatan kontrak, dan pengembalian dana yang tidak terlihat di transaksi top-level. Pertanyaan yang dijawab: "uang mengalir ke mana di dalam panggilan antar kontrak alamat ini?" — ini jalur uang yang paling sering tersembunyi dalam analisis exploit | Daftar internal transaction per alamat |
| `kiseki_getInternalTransactionsByTransaction` | Transaksi internal di dalam satu transaksi tertentu. Pertanyaan yang dijawab: "apa yang sebenarnya dilakukan transaksi ini di dalam, di balik satu hash top-level-nya?" | Daftar internal transaction per transaksi |
| `kiseki_getTransactionByHash` | Detail satu transaksi: status, alasan revert, input yang sudah didekode, biaya, dan transfer token di dalamnya. Pertanyaan yang dijawab: "kenapa transaksi ini gagal, dan apa yang ia lakukan?" | Detail transaksi tunggal |
| `kiseki_getBlockByNumber` | Detail satu blok: tinggi, hash, waktu, miner, gas yang dipakai, jumlah transaksi dan internal transaction. Pertanyaan yang dijawab: "apa konteks blok tempat kejadian ini terjadi?" | Detail blok tunggal (plus daftar transaksi blok bila dibutuhkan) |
| `kiseki_getAddressCounters` | Penghitung ringan sebuah alamat: jumlah transaksi, jumlah transfer token, jumlah gas yang dipakai, jumlah validasi. Pertanyaan yang dijawab: "apakah alamat ini layak dikejar lebih jauh, sebelum mengambil halaman riwayat yang berat?" — satu panggilan kecil sebagai penyaring | Penghitung alamat |

Bentuk setiap method baru mengikuti pola kanonik yang sudah ada:
parameter berupa satu objek (alamat atau hash, ukuran halaman,
cursor), hasil berupa objek dengan field `chain`, daftar item,
dan `nextPage` untuk daftar. Nilai token dan Wei memakai string
desimal beserta nilai mentah hex, seperti pada method yang sudah
ada — tidak pernah memakai angka JavaScript untuk uint256.
Ringkasan transaksi (`summary`) **ditahan** dari fase kedua:
bentuk luarnya terukur, tetapi isi datanya belum diperiksa field
per field, dan isinya berupa ringkasan berbahasa manusia yang
belum tentu bisa dibuat skema strict-nya.

#### Fase ketiga — bersyarat pada pengukuran

Method-method ini hanya masuk bila pengukurannya sudah ada. Masing-masing
adalah proposal lanjutan, bukan bagian dari persetujuan fase pertama
dan kedua:

| Method kanonik (rencana) | Fungsi | Syarat masuk |
|---|---|---|
| `kiseki_getLogsByAddress`, `kiseki_getLogsByTransaction` | Log terindeks per alamat atau per transaksi — jawaban terindeks untuk masalah yang sama dengan pemecahan rentang `eth_getLogs`, tanpa memecah rentang blok mentah | Satu halaman log berisi berhasil direkam, memakai alamat kontrak yang aktif tetapi tidak sebesar USDC |
| `kiseki_getTokenHolders`, `kiseki_getTokenHoldersCount` | Siapa pemegang terbesar sebuah token dan berapa banyak pemegangnya — data dasar untuk menilai konsentrasi token | Kegagalan `IncompleteRead` yang berulang pada endpoint pemegang dijelaskan dulu |
| `kiseki_getContractSource`, `kiseki_getContractAbi` | Sumber kontrak terverifikasi dan ABI-nya — data paling berharga untuk red-teaming, yang Ankr tidak punya | Satu respons lengkap berhasil direkam, termasuk bagaimana kontrak yang tidak terverifikasi dijawab |
| `kiseki_getCoinBalanceHistory` | Saldo native sebuah alamat pada titik waktu tertentu — untuk rekonstruksi "berapa yang dimiliki alamat ini saat kejadian X" | Satu pengukuran berhasil |
| `kiseki_getTokenTransfersByTransaction`, `kiseki_getTokenTransfersByToken` | Transfer di dalam satu transaksi tertentu, atau semua transfer untuk satu token tertentu — melengkapi transfer per alamat yang sudah ada | Bentuk itemnya diukur, bukan diasumsikan sama dengan transfer per alamat |
| `kiseki_getAccountBalance` lewat Blockscout | Saldo lengkap (native + token) lewat Blockscout sebagai penyedia kedua | Keandalan endpoint saldo token terukur, dengan biaya dua panggilan per item yang dinyatakan |
| `kiseki_search` | Mencari alamat, transaksi, blok, atau token dari satu string | Hanya bila ada kebutuhan nyata dari agen; prioritas rendah karena hasilnya campur jenis |

Tidak termasuk rencana ini: ekspor CSV, endpoint yang butuh login,
operasi tulis, statistik dan grafik untuk tampilan, metadata
operasional explorer, dan endpoint chain-spesifik. Semuanya
dicatat di pemetaan sebagai tidak cocok menjadi method kanonik.

### 5. Paginasi: halaman tetap 50, cursor dikodekan

Pengukuran menunjukkan daftar Blockscout selalu mengembalikan 50
item per halaman dan menolak parameter ukuran halaman dengan error
validasi. Aturannya:

- **Ukuran halaman sampai 50 dilayani dalam satu panggilan.**
  `pageSize` di atas 50 **ditolak sebagai parameter tidak valid
  sebelum request dikirim**, seperti aturan batas 50 pada method NFT
  Ankr — tidak dipotong diam-diam, dan tidak diambil dengan
  mengambil banyak halaman. Mengambil sampai 20 halaman untuk satu
  panggilan kanonik berarti sampai 20 panggilan dan sekitar 10 MB
  untuk satu request client; itu ditolak untuk fase pertama dan
  bisa dipertimbangkan kembali setelah fase pertama berjalan.
- **Cursor kanonik mengodekan cursor Blockscout.** `next_page_params`
  Blockscout adalah objek keyset yang bentuknya berbeda per endpoint
  (transaksi membawa field yang berbeda dari transfer token), dan
  `nextPage` kanonik adalah satu string opaque. Translasi mengodekan
  objek cursor beserta identitas endpointnya ke dalam string itu,
  dan mendekodekannya pada panggilan berikutnya. Cursor yang tidak
  bisa didekode adalah parameter tidak valid. Cursor Blockscout
  tidak pernah diteruskan verbatim sebagai `nextPage`.
- **Urutan newest-first dipertahankan.** Daftar Blockscout tidak
  punya parameter urutan; urutan bawaannya dipakai apa adanya dan
  tidak dibalik di pemetaan.

### 6. Parameter yang tidak bisa diwakili: sinyal regroup, bukan error final

Blockscout tidak punya parameter query untuk rentang blok, dan
endpoint transfer tokennya tidak punya filter kontrak. Sementara
itu Ankr bisa melayani keduanya. Karena itu proposal ini
membutuhkan satu pembeda yang belum ada di kontrak: **parameter
yang valid secara kanonik tetapi tidak bisa diwakili upstream ini
bukan error final** — ia adalah sinyal agar item dipindahkan ke
upstream lain, seperti sinyal mismatch kapabilitas, tetapi
didasarkan pada parameter, bukan pada method.

Aturannya:

- Request tanpa `fromBlock`/`toBlock` (dan, untuk transfer token,
  tanpa `contract`) dilayani Blockscout seperti biasa.
- Request yang membawa parameter itu, bila Blockscout yang dipilih,
  mengembalikan sinyal regroup untuk item tersebut — bukan error
  final, bukan fetch yang pasti gagal. Bila tidak ada upstream lain
  yang bisa melayani, item berakhir dengan error method yang
  diteruskan, seperti akhir regroup lainnya.
- Bentuk persis sinyal ini adalah nilai kembalian baru dari pemetaan
  request: `buildHttpRequest` mengembalikan `{ unservable: "<field>" }`
  (field-nya saja, bukan nilai — mis. `"fromBlock"` atau `"contract"`).
  Engine mengubahnya menjadi `unsupported` dengan cap `"params"` dan
  tidak mencatat runtime note, karena regroup berbasis parameter tidak
  membuktikan apa pun tentang instance. Bentuk ini aditif: translasi
  yang tidak memakainya tetap sah.

Tanpa pembeda ini, satu-satunya pilihan adalah menolak request
berfilter sebagai error final — yang salah bila Ankr tersedia — atau
mengambil halaman demi halaman dan memfilter di sisi client — yang
tidak terbatas dan mahal. Proposal ini memilih regroup.

### 7. Klasifikasi error Blockscout

Error Blockscout bukan JSON-RPC, jadi klasifikasinya dinyatakan
berdasarkan bentuk yang terukur:

| Respons | Klasifikasi |
|---|---|
| 422 dengan bentuk `errors` array (parameter tidak valid, field tak dikenal) | Error domain final — parameter kanonik sudah divalidasi skema sebelum pemetaan, jadi 422 setelah pemetaan adalah bug pemetaan atau validasi upstream, bukan bukti upstream tidak bisa |
| 429 | Rate limit — item dipindahkan ke kandidat berikutnya, seperti pada provider lain |
| 402 dengan pesan "Featured chain … requires one of the following plans" | Bukan error final dan bukan rate limit — item dipindahkan (regroup) ke instance public per-instance chain itu. Pesan ini membedakan chain featured dari 402 tanpa key |
| 5xx, timeout, koneksi terputus tanpa respons | Upstream tidak sehat — cooldown eksponensial per key, seperti pada provider lain |
| 403 berupa halaman HTML (lapisan bot-protection) | Upstream tidak sehat, bukan salah konfigurasi — tidak ada informasi di body yang membuktikan apikey atau URL salah |
| 404 | Belum teramati; diteruskan sebagai error domain final sampai ada bukti ia berarti lain |

Dua hal dicatat sebagai pertanyaan terbuka, bukan diputuskan di sini:
klasifikasi 402 saat kredit habis (belum teramati — 402 tanpa key dan
402 featured-chain sudah terbedakan lewat pesannya), dan arti header
`x-ratelimit-reset` per-instance yang nilainya tidak konsisten dengan
satu window sederhana.

## Alternatif yang dipertimbangkan

- **Endpoint REST terpisah di Kiseki.** Ditolak: Kiseki akan punya
  dua permukaan — dua jalur autentikasi, dua model kuota, tanpa
  batch, dan bentuk error Blockscout bocor ke client. Semua yang
  menjadi inti proxy (routing dua level, failover, capability)
  harus ditulis ulang untuk permukaan kedua.
- **Ankr tetap utama, Blockscout hanya kandidat kedua.** Ditolak
  untuk method yang Blockscout layani dengan baik: ia membuang
  kredit Ankr untuk query yang Blockscout layani lebih murah, dan
  data yang hanya dimiliki Blockscout — internal transaction,
  sumber kontrak, log — tetap tidak bisa dipakai lewat namespace
  kanonik. Ankr tetap utama hanya untuk method yang Blockscout
  tidak bisa layani, dan tetap fallback untuk request berfilter
  yang Blockscout tidak bisa wakili.
- **API yang kompatibel dengan Etherscan sebagai upstream.**
  Ditolak: bentuknya tetap REST dengan autentikasi lewat query,
  yang sengaja ditolak Kiseki karena parameter query bisa bocor ke
  log, dan permukaan v1-nya dinyatakan deprecated oleh Blockscout.
- **Blockscout sebagai upstream generik JSON-RPC.** Ditolak:
  Blockscout bukan JSON-RPC. Mengirim envelope JSON-RPC ke endpoint
  REST-nya akan gagal, dan tidak ada jalan untuk memetakan method
  kanonik lewat jalur itu.
- **Instance per-chain tanpa key sebagai target fase pertama.**
  Ditolak sebagai jalur utama: keandalan per-instance berbeda per
  host — instance Ethereum menjawab sementara instance Base
  diblokir Cloudflare dari mesin yang sama — dan tanpa key tidak
  ada identitas bucket maupun tarif yang bisa dimodelkan. Yang
  dipakai dari alternatif ini hanya bagiannya yang terbukti:
  instance public sebagai fallback khusus untuk chain featured
  yang ditolak host universal, dengan set header browser (lihat
  aturan routing). Host universal dengan key tetap jalur utama.
- **Mengambil banyak halaman untuk melayani `pageSize` sampai 1000.**
  Ditolak untuk fase pertama: sampai 20 panggilan berat per request
  client, dengan biaya dan latensi yang berlipat, untuk sebuah
  parameter yang client bisa minta ulang per halaman.
- **Hanya mengimplementasikan transport HTTP, tanpa package
  Blockscout.** Ditolak sebagai hasil akhir: transport tanpa provider
  adalah kode mati yang tidak bisa diuji terhadap API nyata, dan
  Blockscout adalah alasan transport itu dibutuhkan.

## Prinsip yang dipertahankan

- Permukaan client tetap satu endpoint JSON-RPC; tidak ada rute baru.
- Router, pre-flight, grouping, dan regroup tidak berubah; yang
  berubah adalah engine transport dan satu package provider baru
  beserta pendaftarannya.
- Arah dependensi tetap satu arah: package provider hanya bergantung
  pada upstream-core, dan upstream-core tidak mengetahui server,
  konfigurasi, atau observability.
- Kuota dipotong sebelum request dikirim, sekali per percobaan,
  tanpa refund — satu item kanonik lewat HTTP adalah satu panggilan
  GET dan dipotong satu kali, bukan per halaman.
- Error provider diteruskan apa adanya; pemetaan hanya mengubah
  bentuk jawaban sukses, tidak pernah mengubah error.
- Matcher capability-error tetap konservatif: bila ragu, kembalikan
  null. Error validasi 422 bukan bukti method tidak didukung.
- Konfigurasi statis adalah sumber kemampuan; sinyal runtime hanya
  mengoreksi.
- Token tidak pernah muncul di log, metrik, pesan error, respons,
  atau dokumen; key disebut hanya dengan label.
- Translasi tidak ditulis dari ingatan: setiap bentuk parameter dan
  respons diverifikasi ke endpoint nyata, dan test memakai fixture
  dari respons nyata yang dicatat di research note.

## Dampak

- **Client:** tidak ada perubahan untuk method yang sudah ada —
  bentuk yang sama, lewat endpoint yang sama. Setelah fase kedua,
  client mendapat lima method kanonik baru (transaksi internal,
  detail transaksi, detail blok, penghitung alamat) dan satu
  method saldo native, semuanya dalam bentuk kanonik yang sama.
  Bila instance Blockscout dikonfigurasi, method yang dicakupnya
  mendapat kandidat utama baru; bila tidak, tidak ada yang berubah.
- **Operator:** satu instance Blockscout per chain, dengan key
  universal dan bucket dalam kredit. Contoh angka awal: kapasitas
  dan laju refill 100 kredit per detik — setara 5 panggilan standar
  per detik pada tier gratis menurut dokumen — dan operator
  menyesuaikannya dengan tier masing-masing. Key universal sudah
  tersimpan di `.env` dengan label `BLOCKSCOUT_API_KEY` (5 Desember
  2026, terverifikasi live); key itu belum dipakai untuk trafik
  nyata.
- **Upstream-core:** satu transport GET generik dan satu perluasan
  aditif pada kontrak translasi (request HTTP dan sinyal regroup
  berbasis parameter). Translasi JSON-RPC yang sudah ada tidak
  tersentuh.
- **Biaya:** satu panggilan kanonik lewat Blockscout bernilai 20
  kredit menurut dokumen, berbanding 700 lewat Ankr. Penghematan
  nyata hanya bisa diklaim setelah pengukuran dengan key, karena
  angka PRO belum terukur.
- **Dokumentasi:** panduan pembuatan package provider perlu
  menjelaskan transport HTTP dan sinyal regroup berbasis parameter;
  gambaran umum perlu memuat Blockscout sebagai penyedia kanonik
  kedua beserta batas-batasnya.

## Risiko dan mitigasi

- **Method fase kedua tanpa fallback.** Lima method baru hanya
  dilayani Blockscout; bila Blockscout tidak sehat, tidak ada
  upstream lain yang bisa menggantikannya, dan item berakhir
  dengan error. Mitigasi: kegagalan itu diklasifikasikan sebagai
  upstream tidak sehat dan diteruskan sebagai error, bukan
  jawaban yang salah; padanan non-kanonik Ankr untuk detail
  transaksi dan blok ada, tetapi tidak dipakai sebagai fallback
  sampai ia dijadikan kanonik dalam proposal lanjutan.
- **Host universal terukur sebagian dengan key (5 Desember 2026).**
  Tarif 20 kredit per panggilan dan laju 5 RPS terukur lewat header
  respons; tetapi pengukuran yang sama menunjukkan tiga batas baru:
  Base butuh paid plan (402), BSC tidak didukung sama sekali (404),
  dan respons besar host universal terputus di tengah jalan dari
  mesin pengukuran, sementara panggilan yang terputus itu tetap
  dihitung kreditnya. Mitigasi: fase pertama tidak mengklaim
  penghematan sebelum pengukuran dengan key — kini sebagian
  terukur, dan implementasi harus mengklasifikasikan kegagalan
  baca parsial sebagai upstream tidak sehat, bukan sebagai respons
  yang bisa dipakai sebagian.
- **Perubahan breaking v12.** Blockscout menyatakan versi 12 membawa
  perubahan breaking dan rollout bertahap ke hosted instance.
  Mitigasi: translasi ditulis terhadap respons yang terukur pada
  tanggal pengukuran, dan perubahan bentuk upstream menjadi
  kegagalan pemetaan yang final dan terlihat — bukan jawaban salah
  yang diam-diam.
- **Lapisan bot-protection di depan host.** Instance Base diblokir
  Cloudflare dari mesin pengukuran bila request hanya membawa
  User-Agent — tetapi pengukuran 5 Desember 2026 membuktikan set
  header browser lengkap membuka gerbangnya (alamat, transaksi,
  dan statistik Base semuanya 200). Mitigasi: fase pertama memakai
  host universal, bukan per-instance; bila per-instance dipakai,
  package wajib mengirim set header browser lengkap; 403 HTML
  diklasifikasikan sebagai upstream tidak sehat agar item
  dipindahkan, bukan sebagai error final. Sisa risiko: latensi
  bervariasi besar (alamat 3,73–18,52 detik dalam tiga ronde) dan
  respons besar kadang terputus pada percobaan pertama, meskipun
  percobaan ulang berhasil — jadi transport HTTP harus punya retry
  untuk kegagalan baca parsial, dan saldo token konsisten timeout
  sehingga tetap tidak bisa diandalkan.
- **Endpoint saldo token yang timeout.** Mitigasi: cakupan saldo
  dibatasi ke native coin pada fase pertama; bagian token tidak
  diklaim sampai keandalannya terukur.
- **Cursor yang bocor atau salah didekode.** Mitigasi: cursor
  dikodekan beserta identitas endpointnya dan divalidasi saat
  didekode; cursor rusak adalah parameter tidak valid, bukan
  request yang dikirim dengan cursor setengah benar.
- **Sinyal regroup berbasis parameter disalahartikan.** Mitigasi:
  sinyal itu hanya untuk parameter yang tidak bisa diwakili, bukan
  untuk parameter yang tidak valid; parameter tidak valid tetap
  error final tanpa fetch, seperti sekarang.

## Validasi

- Test memakai fixture respons Blockscout yang disalin verbatim
  dari research note — bentuk error 422, halaman 50 item, cursor
  per endpoint, dan field desimal yang harus dikonversi ke hex —
  bukan bentuk karangan.
- Test berjalan tanpa jaringan atau key live; fetch, clock, dan
  randomness di-inject seperti test provider yang sudah ada.
- Seluruh test harus lulus dengan nol gagal sebelum commit; tidak
  ada push tanpa persetujuan maintainer.
- Setelah implementasi, pengukuran ulang dengan endpoint live dan
  key memverifikasi: method fase pertama dijawab lewat Blockscout,
  `pageSize` di atas 50 ditolak tanpa fetch, cursor halaman kedua
  mengembalikan halaman berikutnya, request berfilter dipindahkan
  ke Ankr bila tersedia, dan biaya yang dipotong adalah 20 per
  panggilan. Untuk fase kedua, setiap method baru diverifikasi
  dengan fixture respons nyata yang sama: satu halaman internal
  transaction berisi, satu detail transaksi, satu detail blok, dan
  satu jawaban penghitung alamat.
- Cakupan kanonik diturunkan dari daftar method instance: method
  yang tidak tercakup tidak diiklankan, dan method NFT serta harga
  tetap tidak tersedia lewat Blockscout pada fase pertama. Method
  fase kedua hanya diiklankan setelah translasi dan fixture-nya
  ada; sebelum itu, method itu tidak ada di cakupan, bukan
  diiklankan dengan translasi kosong.

## Pertanyaan terbuka

1. Bagaimana klasifikasi 402 saat kredit habis — 402 tanpa key dan
   402 featured-chain sudah terbedakan lewat pesannya, dan
   featured-chain sudah diputuskan dialihkan ke instance public.
   Bentuk 402 untuk kredit habis belum teramati: apakah ada pesan
   ketiga untuk itu, atau ia memakai pesan yang sama dengan salah
   satu di atas — dan bila kredit habis, apakah item tetap
   dialihkan ke instance public atau berakhir sebagai rate limit?
2. Apa arti dan satuan header `x-ratelimit-reset` per-instance, dan
   apakah host universal mengembalikan header laju yang sama?
   Nilainya belum konsisten dengan satu window sederhana.
3. ~~Bentuk persis apa yang dipakai sinyal regroup berbasis parameter
   di kontrak translasi, dan apakah sinyal itu juga berguna untuk
   provider JSON-RPC lain yang punya batas parameter per provider?~~
   **Terjawab pada implementasi fase pertama:** sinyalnya adalah nilai
   kembalian `{ unservable: "<field>" }` dari `buildHttpRequest`, diubah
   engine menjadi `unsupported` cap `"params"` tanpa runtime note.
   Apakah sinyal yang sama berguna untuk provider JSON-RPC tetap
   terbuka.
4. Chain featured apa lagi yang ada di luar yang terverifikasi —
   Base, Polygon, dan zkSync terverifikasi butuh paid plan dan
   Optimism terverifikasi tersedia di free tier (5 Desember 2026),
   tetapi Arbitrum belum bisa disimpulkan (responsnya terputus,
   bukan 402) dan chain lain yang disebut pengumuman Oktober 2026
   belum diukur satu per satu. Bagaimana instance public didaftarkan
   untuk chain featured yang host public-nya belum terukur?
5. Apa penyebab timeout endpoint saldo token dan daftar token —
   alamat dengan banyak token, atau endpoint yang memang lambat —
   dan pada alamat seperti apa ia menjawab tepat waktu?
6. Apakah mengambil banyak halaman untuk `pageSize` besar sebaiknya
   tetap ditolak, atau diizinkan dengan batas halaman dan biaya
   yang dinyatakan, setelah fase pertama berjalan?
7. ~~Bagaimana "Blockscout utama" diwujudkan tanpa prioritas kaku di
   router — cukup lewat cakupan per method dan bobot kapasitas,
   atau perlu satu mekanisme baru yang menyatakan satu upstream
   sebagai yang diutamakan untuk satu method?~~ **Terjawab sebagian
   pada implementasi fase pertama:** diwujudkan lewat cakupan per
   method dan bobot kapasitas (tarif 20 vs 700), tanpa perubahan
   router. Apakah mekanisme preferensi kaku diperlukan tetap terbuka.
8. Apakah `kiseki_getAccountBalance` sebaiknya tetap Ankr saja,
   atau Blockscout melayaninya dengan dua panggilan (alamat
   tunggal untuk native, saldo token untuk daftar token) setelah
   keandalan endpoint saldo token terukur — dan bila dua panggilan,
   berapa biaya yang dipotong per item?

## Langkah selanjutnya

1. Review proposal ini; setujui atau minta perubahan pada
   permukaan yang tetap JSON-RPC, rencana method kanonik tiga
   fase, aturan paginasi, dan sinyal regroup berbasis parameter.
2. Bila disetujui, lanjutkan pengukuran dengan key yang sudah ada
   sebagai research note lanjutan — bentuk 429 dengan key, bentuk
   402 saat kredit habis, dan chain lain yang dikecualikan dari
   tier gratis — sebelum implementasi dipakai untuk trafik nyata.
   Pengukuran pokok dengan key (tarif 20 kredit, laju 5 RPS, Base
   butuh paid plan, BSC tidak didukung) sudah terukur 5 Desember
   2026 dan tercatat di research note.
3. Implementasikan transport HTTP di upstream-core, lalu package
   Blockscout fase pertama beserta test dengan fixture verbatim.
4. Setelah fase pertama berjalan, implementasikan lima method baru
   fase kedua beserta test dengan fixture verbatim dari pemetaan.
5. Setelah implementasi selesai dan semua test lulus, pindahkan
   proposal ini ke folder implemented.
6. Jawab pertanyaan terbuka nomor 1–8 dengan pengukuran lanjutan,
   dan ajukan proposal terpisah untuk fase ketiga (log, pemegang
   token, sumber kontrak, riwayat saldo) bila datanya sudah ada.
