# Ankr archive — pengukuran langsung

Catatan pengukuran, bukan keputusan arsitektur. Bahasa Indonesia; fakta
diberi label TERUKUR / TERAMATI / TIDAK KONSISTEN; respons provider
dikutip verbatim; tidak ada secret di file ini.

## Ringkasan

- Tanggal pengukuran: 2026-12-10. Key: satu key Ankr milik operator
  (dilabel `ANKR_KEY_1` di catatan ini; nilainya tidak dicatat), dipakai
  transient lewat environment variable, tidak ditulis ke disk.
- Metode: JSON-RPC langsung ke `https://rpc.ankr.com/<alias>/<key>`
  (Node API), tanpa melalui Kiseki. Skrip:
  `~/workspace/.scratch/ankr_archive_measure.py`, hasil mentah:
  `/tmp/ankr_archive_results.json`.
- Probe per chain: `eth_getBalance` (alamat nol) di block 1, 1000,
  head-100k, head-20k, head-1k; `eth_getCode` + `eth_call` balanceOf +
  `eth_getLogs` 10 block di head-100k. Sebuah node disebut archive
  untuk chain itu kalau dia menjawab state di block jauh di belakang
  head; node yang ter-prune menjawab error (missing trie node / state
  pruned / unknown state).
- Klaim docs Ankr (diukur 2026-12-10, `service-plans.mdx`): "Full and
  Archive data" ✅ untuk Public, Freemium, dan Premium.

## Hasil per chain

| Chain | Head saat ukur | Archive | Bukti |
| --- | --- | --- | --- |
| ethereum | 26.596.857 | TERUKUR: ya, penuh | Balance block 1, 1000, head-100k/20k/1k semua dijawab; `eth_getCode` + `eth_call` + `eth_getLogs` di head-100k OK |
| base | 68.399.703 | TERUKUR: ya, penuh | Sama seperti ethereum, 8/8 probe OK |
| bsc | 138.451.927 | TERUKUR: ya, penuh | Sama, 8/8 probe OK. Berbeda dengan dRPC, yang BSC-nya TERUKUR bukan archive (hanya ~10–20k block ke belakang) |
| polygon | 98.776.547 | TERUKUR: ya, penuh | Sama, 8/8 probe OK |
| arbitrum | 531.914.022 | TERUKUR: ya sampai head-100k; genesis TIDAK dilayani | 6/8 probe OK. Block head-100k/20k/1k + `eth_getCode` + `eth_call` + `eth_getLogs` OK; block 1 dan 1000 gagal persisten |
| optimism | — | TIDAK TERUKUR | Key ini tidak diizinkan mengakses chain optimism (lihat bawah) |

## Arbitrum: block 1 dan 1000

TERUKUR: `eth_getBalance` alamat nol di block 1 dan 1000 gagal dua
kali (probe awal + satu retry) dengan error yang sama:

```json
{"code": -32000, "message": "404 Not Found: {\"id\":176,\"jsonrpc\":\"2.0\",\"error\":{\"code\":-32055,\"message\":\"No nodes available\"}}"}
```

Ini BUKAN error state-pruning (bukan "missing trie node" / "state
pruned"), melainkan error infra/routing Ankr: tidak ada node yang
melayani block sedini itu. Jadi archive Arbitrum TERUKUR sampai
head-100k, tapi TIDAK TERUKUR sampai genesis — bounded, bukan full
archive via endpoint ini.

## Optimism: tidak terukur dengan key ini

TERUKUR: `eth_blockNumber` ke `rpc.ankr.com/optimism` menjawab:

```
API key is not allowed to access blockchain, json-rpc code: -32052, rest code: 403
```

Ini pembatasan key/plan, bukan verdict soal archive Optimism. Key
ini tidak bisa dipakai mengukur optimism; perlu key lain (operator
punya 3 key Ankr) atau dibiarkan tidak terukur.

## Implikasi untuk Kiseki

- `archive: false` di `packages/providers/ankr/src/defaults.ts` kini
  TERBUKTI salah untuk ethereum, base, bsc, polygon (docs Ankr benar;
  default Kiseki terlalu konservatif). Untuk arbitrum, flag `true`
  berarti klaim full archive — tidak sepenuhnya terbukti (genesis
  tidak dilayani). Optimism belum terukur.
- Efek praktis mengubah flag hari ini hampir nol: request
  single-attempt tidak pernah cek archive, dan archive untuk
  `eth_getLogs` baru relevan di atas 128 block — tidak mungkin terjadi
  di bawah ceiling 100 block. Flag ini baru berarti kalau ceiling
  dilonggarkan atau routing archive-aware ditambahkan.
- Catatan: probe `eth_getBalance` alamat nol di block 1 menjawab
  `0x0` — itu pembacaan state yang dilayani, bukan default; node
  ter-prune akan error, bukan menjawab `0x0`.

## Repro

```bash
ANKR_KEY=<key> python3 ~/workspace/.scratch/ankr_archive_measure.py
```

Satu key Ankr cukup untuk 5 dari 6 chain; optimism butuh key yang
diizinkan mengakses chain itu. Hasil: `/tmp/ankr_archive_results.json`
(tidak berisi key).

## E2E melalui Kiseki (2026-12-10, gateway Ankr-only, key yang sama)

TERUKUR: 17/17 checks lolos (`~/workspace/.scratch/ankr_archive_e2e.py`,
gateway port lokal, key via `${ANKR_KEY}` di config, tidak tertulis di
disk):

- ethereum, base, bsc, polygon: `eth_getBalance` block 1 → `0x0`;
  `eth_getBalance` token di head-100k → nilai asli bukan nol;
  `eth_getLogs` 10 block di head-100k → log asli (ethereum 287,
  base 88, bsc 729, polygon 25).
- arbitrum: `eth_getBalance` head-100k OK; block 1 meneruskan error
  Ankr `-32055 "No nodes available"` apa adanya (passthrough, bukan
  error Kiseki).
- `kiseki_getTokenTransfers` (Vitalik, 100 block terakhir) OK —
  canonical path via Advanced API bekerja.
- `GET /healthz` OK.

### Temuan: 403 Optimism meracuni semua chain (bug desain engine)

TERUKUR: run E2E pertama (config Ankr 6 chain termasuk optimism)
gagal 13/17 — semua `eth_*` di SEMUA chain menjawab `-32008`
"provider is misconfigured", sementara `kiseki_getTokenTransfers`
(Advanced API) tetap lolos. Penyebabnya bukan key yang salah: run
kedua dengan config yang sama persis kecuali optimism dikeluarkan
dari `chains` langsung 17/17 lolos.

Mekanisme (dikonfirmasi di kode, `packages/engine/src/pool/pool.ts`
dan `packages/engine/src/bucket.ts`): `ApiKeyState` dikunci oleh
identitas `(provider, token)` — semua instance Node API Ankr
(`ankr-node`) di semua chain berbagi SATU state yang sama. Satu 403
dari Optimism ("key not allowed for this blockchain") menandai state
bersama itu `misconfigured`, dan semua instance node menurunkan
diagnosis yang sama dari state itu — komentar kodenya bahkan
menyatakan ini eksplisit ("a chain instance sharing the same key
derives the same diagnosis from the same state").

Implikasi deployment: config yang memuat optimism di bawah Ankr
dengan key yang tidak diizinkan untuk optimism akan mematikan SEMUA
panggilan Node API Ankr, bukan cuma optimism. Workaround hari ini:
jangan konfigurasikan optimism di bawah Ankr dengan key itu, atau
pakai key yang diizinkan untuk optimism. Perbaikan engine (misalnya
state health per-instance sementara kredit tetap berbagi, atau
membedakan 403 per-chain dari key yang salah total) adalah keputusan
desain — belum dikerjakan.
