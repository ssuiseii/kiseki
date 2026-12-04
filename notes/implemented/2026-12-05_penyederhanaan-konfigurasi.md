# Penyederhanaan konfigurasi

| | |
|---|---|
| **Jenis** | Proposal desain |
| **Status** | Diimplementasikan |
| **Tanggal** | 5 Desember 2026 |
| **Komponen** | Skema konfigurasi, pemuatan konfigurasi, registry provider, contoh konfigurasi |
| **Prasyarat** | Riset Provider Alchemy; Riset Provider Ankr; Riset Provider Blockscout; Riset Provider BSCTrace |

---

## Ringkasan

Konfigurasi Kiseki hari ini menuntut pengguna memahami cara tiap provider
menghitung kuota, membedakan tiga identitas yang mirip, dan menulis ulang
quirk tiap provider di setiap chain. Proposal ini meminta persetujuan atas
satu desain: **bentuk konfigurasi sederhana di mana key didefinisikan
sekali per provider, chain hanya menyebut nama provider, dan semua yang
bisa diturunkan dari provider — URL, method, archive, bucket — menjadi
default di dalam Kiseki, bukan isian pengguna**. Bentuk lengkap yang ada
sekarang tetap didukung; bentuk sederhana di-expand menjadi bentuk
lengkap sebelum validasi, sehingga engine tidak berubah.

Yang diminta dari reviewer: persetujuan atas (1) bentuk baru `providers`
sebagai map dan `chains` sebagai daftar nama, (2) `apikeys` sebagai array
string dengan bentuk objek sebagai override, (3) registry default per
provider dan per chain di bawah, (4) aturan expansion untuk Ankr dan
Blockscout di bawah, (5) penanganan provider keyless di bawah, dan
(6) perintah untuk melihat hasil expansion sebagai alat debug.

## Masalah

Contoh konfigurasi yang ada sekarang panjangnya lebih dari 150 baris
untuk dua chain dan tiga provider, padahal konfigurasi minimal yang
berjalan hanya sekitar 15 baris. Panjang itu bukan hiasan — tiap baris
adalah keputusan yang harus dibuat pengguna, dan sebagian keputusan itu
menuntut pengetahuan yang hanya dimiliki maintainer:

- **Bucket wajib diisi manual, tanpa default.** Tiap key harus membawa
  `capacity` dan `refill_per_second`, dengan satuan yang berbeda per
  provider: Alchemy memakai CU per detik (330), Advanced API Ankr
  memakai kredit (700 kredit per panggilan, bucket contoh 1200),
  node Ankr memakai RPS dan RPM (15 dan 600), Blockscout memakai
  kredit (100.000). Salah isi sedikit, upstream terlihat habis terus
  atau malah jebol limit.
- **Tiga field yang mirip tapi beda fungsi.** `name`, `provider`, dan
  `package` harus diisi di tiap instance. `provider` adalah identitas
  sharing bucket, `package` adalah adapter — salah pasang di Ankr bisa
  membuat bucket ter-rebuild diam-diam karena dua jenis metering yang
  berbeda tercampur dalam satu identitas.
- **`methods` dan `archive` wajib diisi manual**, padahal keduanya
  diturunkan dari kemampuan package: pengguna harus tahu method apa
  yang dilayani tiap endpoint dan apakah upstream itu arsip.
- **Quirk provider bocor ke konfigurasi pengguna.** Ankr harus dipecah
  menjadi dua instance per chain (Advanced API hanya di endpoint
  multichain, method node hanya di endpoint per chain). Blockscout di
  Base harus ditulis sebagai dua instance (host universal, lalu public
  per-instance sebagai fallback 402). Bagi pengguna awam, pemecahan
  itu terlihat seperti bug, bukan desain.
- **Key yang sama ditulis ulang di tiap chain.** Key Alchemy yang sama
  harus diulang di Ethereum dan di Base, dan sharing bucket antar
  chain hanya implisit lewat string `provider` yang sama — tidak
  terlihat di konfigurasi.

Akibatnya, pengguna awam harus memahami metering, capability, dan
quirk tiap provider sebelum Kiseki bisa berjalan, sementara pengguna
yang sudah paham tetap membayar biaya pengulangan yang sama di tiap
chain baru.

## Tujuan dan bukan tujuan

**Tujuan:**

- Pengguna awam bisa menjalankan Kiseki dengan menulis provider apa
  yang ia punya, key apa yang ia punya, dan chain apa yang ia pakai —
  tanpa mengisi bucket, URL, method, atau archive.
- Key didefinisikan sekali dan dipakai ulang di semua chain; sharing
  bucket antar chain menjadi eksplisit, bukan implisit.
- Quirk provider (pecahan Ankr, fallback public Blockscout) disembunyikan
  di dalam Kiseki, bukan ditulis pengguna.
- Provider keyless bisa dipakai tanpa key palsu.
- Bentuk lengkap yang ada sekarang tetap berfungsi tanpa perubahan;
  pengguna yang butuh tuning presisi tetap bisa menulisnya atau
  meng-override satu field di bentuk sederhana.
- Perilaku runtime tidak berubah: bentuk sederhana adalah gula sintaks
  yang di-expand menjadi bentuk lengkap sebelum validasi.

**Bukan tujuan:**

- Mengubah router, pool apikey, penghitungan kuota, klasifikasi error,
  atau permukaan client JSON-RPC.
- Menambah provider baru: BSCTrace dibahas di proposal ini hanya sebagai
  contoh bentuk keyless, bukan sebagai implementasi package — package-nya
  belum ada dan risetnya masih berjalan.
- Membuat wizard interaktif atau generator konfigurasi berbasis
  pertanyaan; itu pelengkap yang mungkin, bukan bagian proposal ini.
- Mengubah cara secret dimuat: secret tetap dari environment lewat
  interpolasi `${VAR}`, dan key yang hilang tetap menjadi startup error,
  bukan key kosong yang diam-diam dikirim anonim.
- Menentukan host public per-instance untuk Polygon dan zkSync: host
  itu belum terukur, jadi proposal ini tidak mendesain default
  direct-to-public untuk keduanya (lihat Pertanyaan terbuka).
- Melayani tier berbayar dari bentuk sederhana: default di proposal
  ini mengasumsikan Free tier, dan pengguna paid plan memakai
  override atau bentuk lengkap (§4).
- Memberi bentuk sederhana untuk provider generik: provider generik
  tetap config-driven dan hanya bisa dipakai dari bentuk lengkap.

## Proposal

### 1. Bentuk baru

```yaml
server:
  auth:
    keys:
      - token: "${KISEKI_KEY_MAIN}"

providers:
  alchemy:
    apikeys:
      - "${ALCHEMY_KEY_A}"
      - "${ALCHEMY_KEY_B}"
  ankr:
    apikeys: ["${ANKR_KEY}"]
  blockscout:
    apikeys: ["${BLOCKSCOUT_API_KEY}"]

chains:
  ethereum:
    upstreams:
      - alchemy
      - ankr
      - blockscout
  base:
    upstreams:
      - alchemy
      - ankr
      - blockscout
```

Contoh di atas melayani dua chain dengan tiga provider, dalam sekitar
20 baris, dengan method dan chain yang sama seperti contoh lengkap
yang ada sekarang untuk Ethereum dan Base. BSCTrace sengaja tidak ada
di contoh ini: package-nya belum ada, jadi contoh yang memuatnya
tidak akan berjalan (lihat §6 untuk bentuk keyless sebagai ilustrasi
terpisah). Satu perbedaan perilaku yang harus dicatat jujur: contoh
lengkap memakai override biaya per instance (`eth_call` 2,
`trace_block` 5) yang mengalahkan tabel provider; bentuk sederhana
tidak membawa override itu, sehingga biaya mengikuti tabel provider
(`eth_call` 26 CU, `trace_block` 20 CU) kecuali pengguna
meng-override-nya. Cakupan method dan chain-nya sama; akuntansi
biayanya tidak.

### 2. `providers` adalah map, `apikeys` adalah array

`providers` berbentuk map dari nama provider ke definisinya, bukan
list. Nama yang duplikat — misalnya dua entry bernama sama dengan isi
yang berbeda — ditolak oleh struktur map itu sendiri, dan nama yang
disebut di `chains` tetapi tidak didefinisikan di `providers` adalah
startup error, bukan upstream yang diam-diam dilewati.

`apikeys` di tiap provider berbentuk array string. Satu string adalah
satu key; label dibuat otomatis berurutan (`a`, `b`, `c`, …) dan bucket
diambil dari default provider. Bentuk ini cukup untuk kasus umum, di
mana semua key satu provider memakai plan dan limit yang sama.

Bila satu key butuh limit berbeda dari key lain dalam provider yang
sama, elemen array boleh berbentuk objek:

```yaml
providers:
  alchemy:
    apikeys:
      - token: "${ALCHEMY_KEY_A}"
        buckets:
          - { capacity: 330, refill_per_second: 330 }
      - "${ALCHEMY_KEY_B}"
```

Elemen string memakai default; elemen objek meng-override bucket
untuk key itu saja. Bentuk objek adalah pengecualian, bukan aturan
umum, dan hanya dipakai bila limit antar key memang berbeda. Label
elemen objek boleh diisi atau dihilangkan: bila dihilangkan, label
diambil dari posisi key di array (`a`, `b`, `c`, …) dan posisi itu
adalah identitas label yang stabil — label yang sama untuk token yang
sama di semua chain dan di semua reload, karena sharing bucket dan
keberlangsungan bucket saat reload diikat pada identitas
(provider, token) dan labelnya. Override bucket hanya boleh
dinyatakan di sini, per key secara global, bukan per chain: satu
identitas dengan dua spesifikasi bucket yang berbeda akan me-rebuild
bucket dan membuang kuota yang sudah terpakai.

### 3. `chains` hanya menyebut nama

Tiap chain berisi daftar nama provider, dalam bentuk string polos.
Urutan daftar sama maknanya seperti urutan instance di bentuk lengkap
yang ada sekarang. Daftar ini adalah komposisi, bukan definisi:
semua yang bersifat definisi — URL, method, archive, bucket, biaya —
tinggal di `providers` dan di registry di bawah, bukan di tiap chain.

### 4. Registry default per provider dan per chain

Yang bisa diturunkan dari provider tidak lagi diisi pengguna. Registry
— tabel yang dipelihara Kiseki, diisi dari riset provider — menyatakan,
per provider dan per chain:

| Provider | Yang diturunkan dari registry |
|---|---|
| Alchemy | URL template per chain; method per chain (Free tier: `eth_*`, archive — `trace_*` dan `debug_*` tidak diklaim, karena terukur ditolak seluruhnya di Free tier); bucket default 330 CU per detik; tabel CU dari package |
| Ankr | Dua instance hasil expansion (lihat §5); bucket default Advanced API 1200 kredit dan node 15 RPS + 600 RPM; biaya Advanced API 700 kredit per panggilan |
| Blockscout | URL host universal per chain; method `blockscout_*`; bucket default 100.000 kredit, refill 100; biaya 20 kredit per panggilan |
| BSCTrace | URL REST publik; method kanonik yang dipetakan dari REST; bucket default konservatif sebagai safety valve (lihat §6) |

`name` instance dibuat otomatis dari provider dan chain
(misalnya `alchemy-ethereum`). `provider` dan `package` default-nya
sama dengan nama provider, kecuali bila expansion mengharuskan identitas
yang berbeda (Ankr, §5). `costs`, `timeouts`, `blocked_methods`,
`limits`, dan `metrics` tetap memakai default yang sudah ada dan
hanya ditulis bila pengguna ingin mengubahnya.

**Di mana registry tinggal — keputusan yang harus dibuat sebelum
implementasi.** Registry bukan tabel pusat di Kiseki: tiap provider
package sudah memegang peta yang relevan (Ankr memegang alias chain,
Blockscout memegang peta chain-ke-chainId, Alchemy memegang tabel CU),
dan package-package itu secara eksplisit menyatakan URL template
adalah fakta deployment, bukan fakta package. Proposal ini mengubah
aturan itu untuk provider bernama: tiap package mengekspor deskriptor
default-nya (chain yang didukung, URL template per chain, method,
archive, bucket) lewat hook baru di kontrak adapter, dan expansion
di Kiseki membaca deskriptor itu. Provider generik tetap
config-driven dan hanya bisa dipakai dari bentuk lengkap. Bila
registry malah dibuat sebagai tabel pusat di Kiseki, ia akan
menduplikasi peta-peta yang sudah ada di package dan melanggar arah
dependensi yang sudah ditetapkan (komposisi di satu file, tanpa
logika) — jadi lokasi per-package adalah bagian dari desain ini,
bukan detail implementasi.

**Default mengasumsikan Free tier.** Kemampuan dan limit di tabel di
atas adalah yang terukur di tier gratis: Alchemy Free menolak
`trace_*` dan `debug_*`, Blockscout free menolak chain featured di
host universal. Pengguna dengan tier berbayar — Alchemy PAYG yang
bisa `trace_*`, Blockscout paid plan yang bisa melayani Base lewat
host universal — tidak dilayani default ini: mereka harus
meng-override (bentuk lengkap atau override per upstream, §7).
Bentuk sederhana versi pertama hanya mencakup Free tier; tidak ada
field `tier` di versi ini, dan menambahkannya adalah keputusan
lanjutan, bukan bagian implementasi pertama.

**Kombinasi provider dan chain yang tidak dikenal adalah startup
error.** Bila pengguna menyebut provider di chain yang tidak ada di
deskriptor package itu, expansion gagal dengan pesan yang menyebut
nama provider, chain yang diminta, dan daftar chain yang didukung
package itu — bukan upstream yang diam-diam dilewati, dan bukan
tebakan URL dari nama chain.

Registry adalah tanggung jawab maintainer: bila provider mengubah
limit, URL, atau daftar chain, yang diubah adalah deskriptor package
itu, bukan konfigurasi tiap pengguna. Angka-angka di registry harus
berasal dari riset provider dan dicatat sumbernya di sana; angka yang
belum terukur ditandai sebagai default konservatif, bukan sebagai
fakta. Tabel di atas sengaja tidak menyalin klaim method dari contoh
lengkap yang ada sekarang: contoh itu mengklaim `trace_*`,
`debug_*`, dan `replay_*` untuk Alchemy Ethereum, padahal riset
Alchemy mencatat `trace_*` dan `debug_*` ditolak di Free tier —
menyalin klaim itu ke registry akan membuat setiap pengguna Free
tier membakar CU untuk request yang tidak akan pernah berhasil.

### 5. Aturan expansion

Expansion mengubah bentuk sederhana menjadi bentuk lengkap, sebelum
validasi. Aturannya:

- **Ankr: satu entry mekar menjadi dua instance.** Entry `ankr`
  menghasilkan satu instance Advanced API (endpoint multichain,
  method `ankr_*`, metering kredit) dan satu instance node (endpoint
  per chain, method `eth_*`, metering RPS/RPM), dengan identitas
  bucket yang berbeda untuk keduanya. Pengguna tidak pernah menulis
  pemecahan ini; pemecahan ini adalah perilaku Ankr yang terukur,
  bukan pilihan konfigurasi.
- **Blockscout: public-only untuk chain featured yang sudah terukur,
  dua instance untuk chain lain, regroup 402 tetap sebagai jaring
  pengaman.** Untuk chain yang sudah terverifikasi featured dan host
  public per-instance-nya sudah terukur — hari ini hanya Base —
  expansion hanya membuat instance public per-instance, tanpa
  percobaan ke host universal yang sudah pasti ditolak 402.
  Penolakan itu deterministik, bukan sementara, jadi tidak ada yang
  hilang dari tidak mencobanya: di Free tier, host universal memang
  tidak bisa melayani chain itu, sehingga ia bukan fallback yang
  berguna bila public sedang bermasalah — fallback itu hanya ada
  untuk pengguna paid plan, dan mereka meng-override ke host
  universal (§4). Untuk chain lain, expansion membuat dua instance
  seperti hari ini — host universal sebagai kandidat utama dan public
  per-instance sebagai kandidat regroup — dan penolakan 402
  featured-chain tetap me-regroup item ke public lewat mekanisme
  regroup yang sudah ada. Regroup hanya bisa berjalan karena
  kandidat public itu memang dibuat oleh expansion; untuk chain
  featured yang sudah diketahui, regroup tidak dibutuhkan karena
  tidak ada percobaan universal yang bisa gagal 402. Aturan ini
  menggabungkan dua keputusan yang sebelumnya terpisah:
  direct-to-public untuk yang sudah diketahui, regroup untuk yang
  belum. Apakah penolakan 402 ikut memotong kredit tidak mengubah
  keputusan ini — ia hanya menentukan besar penghematannya — tetapi
  tetap layak diukur dan dicatat di riset Blockscout.
- **Polygon dan zkSync belum direct-to-public.** Keduanya terverifikasi
  featured di host universal, tetapi host public per-instance-nya
  belum terukur. Sampai terukur, keduanya tetap dua instance dengan
  regroup 402, seperti hari ini.
- **BSCTrace tidak punya jalur Blockscout.** Blockscout tidak melayani
  BSC sama sekali, jadi tidak ada fallback Blockscout untuk BSC;
  BSCTrace adalah jalurnya, dan ia dipasangkan dengan provider node
  untuk method `eth_*` yang tidak dicakup REST-nya (lihat §6).

### 6. Provider keyless

Provider keyless — hari ini hanya BSCTrace — ditulis tanpa field
`apikeys` sama sekali. Tidak ada key palsu seperti token `"public"`:
saat expansion, Kiseki membuat satu key anonim internal (label
`public`) untuk instance itu, dengan bucket default sebagai safety
valve dan biaya nol. Bentuknya, sebagai ilustrasi terpisah (bukan
bagian dari contoh runnable di §1):

```yaml
providers:
  bsctrace:
    # keyless — tanpa apikeys sama sekali
  ankr:
    apikeys: ["${ANKR_KEY}"]

chains:
  bsc:
    upstreams:
      - ankr
      - bsctrace
```

Tiga hal harus dicatat jujur tentang BSCTrace di registry:

- **Cakupannya hanya data explorer.** REST publiknya memetakan ke
  method kanonik (`kiseki_*`), bukan ke method node. Chain BSC yang
  hanya berisi BSCTrace tidak bisa melayani `eth_call` dan
  kawan-kawan; contoh di §1 memasangkannya dengan Ankr untuk itu.
- **Limit resminya belum ditemukan.** Pengukuran tidak mengamati rate
  limit dalam sekitar 60 panggilan, tetapi itu bukan jaminan kuota.
  Bucket default-nya karena itu harus angka konservatif yang dinyatakan
  sebagai asumsi sementara, bukan angka terukur, dan pengguna boleh
  meng-override-nya bila menemui penolakan 429.
- **Package-nya belum ada.** Nama `bsctrace` hanya muncul di proposal
  ini sebagai ilustrasi keyless, bukan di contoh runnable §1: sampai
  package-nya diimplementasikan lewat proposal terpisah, menyebutnya
  di konfigurasi nyata adalah startup error yang jelas, bukan
  perilaku yang diam-diam tidak jalan. Package itu nantinya juga
  harus menentukan pola method-nya sendiri — REST-nya hanya memetakan
  ke method kanonik, jadi tidak ada pola `bsctrace_*` yang bisa
  diasumsikan dari package lain — beserta tabel biaya dan pemetaan
  chain-nya, sebelum bentuk keyless ini bisa dipakai.

### 7. Override dan bentuk lengkap tetap didukung

Bentuk sederhana bukan pengganti bentuk lengkap — ia adalah jalan
pintas di atasnya. Dua jaminan:

- **Konfigurasi lengkap yang ada sekarang tetap valid tanpa perubahan.**
  Pengguna yang sudah menulis bentuk lengkap tidak perlu mengubah
  apa pun.
- **Satu upstream boleh di-override sebagian di dalam bentuk
  sederhana.** Entry di daftar `upstreams` boleh berbentuk objek
  partial override, bukan bentuk lengkap: field wajibnya hanya nama
  provider, dan field opsionalnya hanya `methods`, `archive`,
  `costs`, `url_template`, `timeout_ms`, dan
  `counts_batch_as_one_request` — field yang tidak ditulis tetap
  diambil dari default, field yang ditulis menggantikan default
  untuk instance di chain itu saja. `buckets` sengaja tidak ada di
  daftar ini: override bucket hanya boleh dinyatakan per key di
  `providers` (§2), karena satu token yang dipakai di dua chain
  dengan dua spesifikasi bucket adalah satu identitas dengan dua
  arti dan akan me-rebuild bucket. Bentuk lengkap yang lama tetap
  menjadi bentuk tersendiri: sebuah file konfigurasi memakai salah
  satu bentuk — sederhana atau lengkap — bukan campuran keduanya di
  level file, kecuali override partial di atas.

### 8. Melihat hasil expansion

Karena perilaku kini banyak disembunyikan di default, Kiseki harus
menyediakan cara melihat apa yang sebenarnya berjalan: perintah
pemeriksaan konfigurasi menampilkan hasil expansion lengkap — instance
hasil mekar Ankr dan Blockscout, bucket default yang dipakai, dan
key anonim keyless — dalam bentuk yang sama dengan konfigurasi
lengkap. Tanpa ini, default yang salah menjadi tidak bisa di-debug:
pengguna melihat konfigurasi 25 baris yang "benar", sementara yang
berjalan adalah expansion 150 baris yang salah di satu angka.

## Alternatif yang dipertimbangkan

- **Tetap dengan bentuk lengkap, tambah dokumentasi saja.** Ditolak:
  dokumentasi menjelaskan kerumitan, tidak menghilangkannya. Pengguna
  awam tetap harus mengisi bucket dengan satuan yang berbeda per
  provider dan memecah Ankr sendiri; masalahnya adalah beban
  keputusan di konfigurasi, bukan kurangnya penjelasan.
- **Preset per upstream di tiap chain.** Ditolak: bentuk ini
  menghilangkan `url_template`, `methods`, dan `buckets` dari tiap
  entry, tetapi key yang sama tetap ditulis ulang di tiap chain dan
  sharing bucket tetap implisit. Bentuk `providers` + `chains` di
  proposal ini menyelesaikan pengulangan itu juga, dengan jumlah
  baris yang sama untuk satu chain dan jauh lebih sedikit untuk
  banyak chain.
- **`providers` sebagai list, bukan map.** Ditolak: list memperbolehkan
  dua entry bernama sama dengan isi berbeda, dan kesalahan itu baru
  ketahuan saat runtime — atau tidak ketahuan sama sekali bila entry
  kedua diam-diam menimpa yang pertama. Map membuat duplikat
  mustahil secara struktur.
- **`apikeys` sebagai map label-ke-token.** Ditolak: map membalik
  model mental (label menjadi key, token menjadi value), urutan pool
  menjadi tidak eksplisit, dan override bucket per key tetap butuh
  objek bersarang — sehingga map tidak menyederhanakan apa pun
  dibanding array, hanya memindahkan kerumitan ke tempat lain.
- **Keyless ditulis dengan token placeholder `"public"`.** Ditolak:
  placeholder adalah key palsu yang menyamar sebagai key asli: ia
  muncul di konfigurasi seolah-olah ada secret yang harus diisi,
  padahal tidak ada. Menghilangkan field `apikeys` lebih jujur dan
  membuat validasi bisa membedakan "lupa mengisi key" dari "provider
  ini memang tanpa key".
- **Wizard interaktif sebagai pengganti bentuk sederhana.** Ditolak
  sebagai pengganti, diterima sebagai pelengkap: wizard membantu
  sekali di awal, tetapi pengguna tetap harus membaca, mengedit, dan
  me-review file hasil wizard itu — dan file itu harus tetap
  sederhana. Proposal ini memperbaiki file-nya; wizard, bila ada,
  hanya menghasilkan file ini.

## Prinsip yang dipertahankan

- Token tidak pernah muncul di log, metrik, pesan error, respons, atau
  dokumen; key disebut hanya dengan label. Bentuk baru tidak mengubah
  ini: string `"${VAR}"` di konfigurasi tetap merujuk ke environment,
  bukan nilai key itu sendiri.
- Kuota dipotong sebelum request dikirim, sekali per percobaan, tanpa
  refund. Default bucket tidak mengubah aturan ini; ia hanya mengisi
  angka yang sebelumnya ditulis manual.
- Konfigurasi statis adalah sumber kemampuan; sinyal runtime hanya
  mengoreksi. Registry default adalah bagian dari konfigurasi statis
  itu — ia tinggal di Kiseki, bukan ditebak dari runtime.
- Error provider diteruskan verbatim; expansion tidak menulis ulang
  pesan error dan tidak menyembunyikan penolakan provider di balik
  default.
- Hasil ambigu pada `eth_sendRawTransaction` tetap menghentikan kedua
  level routing; proposal ini tidak menyentuhnya.
- Matcher capability-error tetap konservatif: bila ragu, kembalikan
  null. Expansion tidak boleh membuat sebuah method terlihat didukung
  padahal registry tidak menyatakannya.

## Dampak

- **Pengguna baru:** konfigurasi pertama yang berfungsi turun dari
  150+ baris menjadi sekitar 20 baris untuk dua chain; tidak perlu
  lagi mengetahui satuan kuota, URL, atau method tiap provider.
  Akuntansi biayanya mengikuti tabel provider, bukan override contoh
  lengkap (§1) — itu perbedaan yang disengaja dan harus terlihat di
  contoh minimal, bukan kejutan saat runtime.
- **Pengguna lama:** tidak ada migrasi wajib; konfigurasi lengkap yang
  ada tetap valid, dan contoh konfigurasi di repo perlu dipecah
  menjadi contoh minimal (bentuk baru) dan contoh lengkap (bentuk
  yang ada sekarang) agar kesan pertama tidak lagi menakutkan.
- **Maintainer:** beban pindah dari pengguna ke deskriptor default di
  tiap package. Tiap perubahan provider — limit baru, URL baru,
  chain featured baru — menjadi satu perubahan di deskriptor package
  itu, bukan perubahan di konfigurasi tiap deployment. Deskriptor
  yang kedaluwarsa kini menjadi satu titik kegagalan bersama, bukan
  kesalahan per pengguna.
- **Dokumentasi:** panduan penulisan package provider perlu mencatat
  bahwa package baru harus menyatakan default-nya (chain yang
  didukung, URL, method, archive, bucket) agar bisa dipakai dari
  bentuk sederhana; package tanpa default tetap bisa dipakai, tetapi
  hanya dari bentuk lengkap.
- **Perilaku runtime:** tidak berubah untuk konfigurasi lengkap.
  Untuk bentuk sederhana, perilaku sama dengan expansion-nya: satu
  entry Ankr menjadi dua instance dan Blockscout Base langsung ke
  public. BSCTrace belum termasuk: key anonimnya baru berlaku bila
  package-nya ada (§6).

## Risiko dan mitigasi

- **Default registry kedaluwarsa saat provider mengubah limit atau
  URL.** Pengamatan bukan kontrak. Mitigasi: angka default dicatat
  sumber dan tanggal risetnya di registry; perintah expansion
  menampilkan angka yang dipakai sehingga kedaluwarsa terlihat;
  override per upstream selalu tersedia sebagai jalan keluar tanpa
  menunggu rilis registry baru.
- **Perilaku tersembunyi lebih sulit di-debug.** Pengguna melihat 25
  baris tetapi yang berjalan 150 baris. Mitigasi: perintah expansion
  di §8 adalah bagian dari proposal ini, bukan pelengkap opsional;
  tanpa itu proposal ini tidak lengkap.
- **Chain featured baru yang belum masuk registry.** Mitigasi:
  regroup 402 tetap dipertahankan sebagai jaring pengaman (§5),
  sehingga chain yang belum terdaftar tetap terlayani lewat public
  per-instance, bukan gagal.
- **Bucket default BSCTrace yang belum terukur.** Mitigasi: angka
  konservatif yang dinyatakan sebagai asumsi, bukan fakta; pengguna
  bisa meng-override; pengukuran limit resmi menjadi daftar tindakan
  riset BSCTrace, bukan bagian proposal ini.
- **Dua bentuk konfigurasi berarti dua permukaan yang harus diuji.**
  Mitigasi: test expansion memakai fixture bentuk sederhana dan
  membandingkan hasil expansion-nya dengan bentuk lengkap yang sudah
  ada (lihat Validasi); bentuk lengkap yang sudah ada tidak diubah,
  jadi test-testnya tetap berlaku.

## Validasi

- Test expansion memakai bentuk sederhana dari §1 dan membandingkan
  hasil expansion-nya dengan bentuk lengkap yang sudah ada:
  instance hasil mekar Ankr (dua instance, identitas bucket berbeda),
  dan instance Blockscout Base (public per-instance sebagai default)
  — tanpa jaringan dan tanpa key live. Perbandingan ini mencakup
  method dan chain, bukan biaya: biaya mengikuti tabel provider
  (§1), jadi test biaya memakai angka tabel itu, bukan override
  contoh lengkap.
- Test validasi menolak konfigurasi yang menyebut provider yang tidak
  didefinisikan, provider di chain yang tidak didukung package itu,
  dan provider keyless yang diberi `apikeys`; pesan error-nya
  menyebut nama provider yang bermasalah, bukan sekadar "konfigurasi
  tidak valid". Test juga menolak override bucket per chain untuk
  token yang dipakai di lebih dari satu chain.
- Test registry Alchemy membuktikan `trace_*` dan `debug_*` tidak
  diklaim di Free tier, sesuai riset Alchemy.
- Test memakai angka provider yang disalin dari research note
  masing-masing (330 CU Alchemy, 700 kredit Advanced API Ankr, 20
  kredit Blockscout), bukan angka karangan.
- Seluruh test suite harus lulus dengan nol test gagal sebelum commit;
  tidak ada push tanpa persetujuan maintainer.
- Setelah implementasi, contoh minimal di repo dijalankan end-to-end
  dengan key live dan hasilnya dibandingkan dengan contoh lengkap
  yang sama: jawaban untuk method yang sama harus identik.

## Pertanyaan terbuka

1. Berapa angka bucket default yang tepat untuk BSCTrace, dan apakah
   limit resminya bisa diukur dengan memicu penolakan 429 secara
   sengaja? Sampai terjawab, angka konservatif di registry adalah
   asumsi sementara.
2. Kapan host public per-instance Polygon dan zkSync diukur, sehingga
   keduanya bisa ikut direct-to-public seperti Base? Sampai terukur,
   keduanya tetap universal-dulu dengan regroup 402.
3. Apakah `server.auth.keys` juga perlu jalan pintas — misalnya
   key client yang dibuat otomatis saat pertama jalan — atau satu key
   client yang ditulis manual tetap menjadi syarat yang wajar?
   Proposal ini mempertahankan syarat manual.
4. Bagaimana bentuk sederhana menangani provider generik (URL template
   kustom tanpa package sendiri)? Apakah ia tetap harus ditulis
   lengkap, atau ada bentuk ringkas `generic` dengan URL saja?
5. Apakah label apikey otomatis (`a`, `b`, `c`) cukup, atau ada kasus
   di mana pengguna butuh memberi nama sendiri pada key untuk
   keperluan log dan metrik?
6. Apakah penolakan 402 Blockscout ikut memotong 20 kredit, dan
   seberapa besar penghematan direct-to-public untuk Base bila
   dihitung dari situ? Tidak mengubah keputusan direct-to-public —
   penolakan itu deterministik — tetapi menentukan angka
   penghematannya.
7. Apakah versi berikutnya perlu field `tier` per provider, agar
   pengguna paid plan bisa memakai bentuk sederhana tanpa override?
   Nama tier berbeda per provider (Alchemy PAYG, Blockscout
   Builder/Business/Pro), jadi field itu butuh pemetaan per
   provider bila ditambahkan.

## Langkah selanjutnya

1. Review proposal ini; setujui atau minta perubahan pada bentuk
   `providers` dan `chains`, tabel default registry, aturan expansion
   Ankr dan Blockscout, dan penanganan keyless. Sebelum implementasi,
   tiga hal di atas harus sudah diputuskan: lokasi registry
   per-package (§4), cakupan Free-tier saja (§4), dan bentuk partial
   override (§7) — ketiganya menentukan bentuk kode, bukan detail
   yang bisa ditunda ke tengah implementasi.
2. Bila disetujui, implementasikan expansion beserta test dengan
   fixture bentuk sederhana, perintah melihat hasil expansion, dan
   contoh minimal di repo — lalu jalankan seluruh test suite.
3. Ukur host public per-instance Polygon dan zkSync sebagai riset
   lanjutan, dan perbarui registry bila hasilnya memungkinkan
   direct-to-public untuk keduanya.
4. Setelah implementasi selesai dan semua test lulus, pindahkan
   proposal ini ke folder implemented.
