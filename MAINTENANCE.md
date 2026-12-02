# Panduan Pemeliharaan GASTERUS

Dokumen ringkas ini mencatat pemeriksaan dan perintah dasar. Periksa kode yang ada sebelum mengubah HTML, CSS, atau backend. Hindari perubahan yang tidak diperlukan.

## Daftar CSS yang tersedia

File yang benar-benar ada di `frontend/css/`:

- `animations.css`
- `base.css`
- `components.css`
- `layout.css`
- `loader-3d.css`
- `mobile-blue.css`
- `mobile.css`
- `tokens.css`
- `pages/market-play.css`
- `pages/sportsbook-v2.css`

## Pemeriksaan

Dari folder utama repo, jalankan:

```bash
npm run check
```

Perintah ini memeriksa sintaks JavaScript, sintaks CSS, dan versi aset.

---

## ⚙️ ENV RUNTIME, MEMORI & ANTI-OOM

Dokumen ini juga menjadi panduan operasi backend, bukan hanya CSS.

### Batas memori per proses (`deploy/launcher.js`)
Setiap service punya ceiling heap sendiri supaya OOM killer tidak menjatuhkan
seluruh container sekaligus:

| Env | Default | Service |
|-----|---------|---------|
| `GATEWAY_HEAP_MB` | 48 | gateway |
| `CORE_HEAP_MB` | 256 | core |
| `WORKER_HEAP_MB` | 384 | worker (settlement) |
| `FEED_WORKER_HEAP_MB` | 256 | feed-worker (collector TOTO + feed) |
| `MEMBER_HEAP_MB` | 128 | member |
| `ADMIN_HEAP_MB` | 64 | admin |
| `SCRIPT_HEAP_MB` | 128 | script lain |

### Batas tree RSS (otomatis — tidak perlu set env)
`backend/src/memory-guard.js` me-recycle sebuah service bila **heap V8** ATAU
**RSS total proses** (diri sendiri + proses anak terdaftar, mis. Chromium)
melewati batas, 3x berturut-turut, lalu `exit(0)` halus supaya launcher
me-restart hanya service itu — bukan seluruh container.

Batas RSS **diturunkan otomatis** dari limit memori container yang dibaca dari
cgroup (`memory.max` v2 / `memory.limit_in_bytes` v1), yaitu **75%** dari limit
tersebut dengan lantai 256MB. Jadi guard otomatis benar pada semua ukuran plan
Railway **tanpa konfigurasi env**. Yang terjadi saat start, terbaca di log:

```
memory-guard[feed-worker] heap 256MB | tree RSS 1536MB (sumber: cgroup:2048MB) | jendela 3x60s
```

- Tidak terdeteksi (mis. bukan container/cgroup) → jatuh ke default **900MB**.
- `TREE_RSS_LIMIT_MB` **hanya sebagai override** bila Anda memang ingin
  memaksa angka tertentu. Kosongkan saja kalau tidak perlu.
- Cara memantau: `/internal/monitoring` → `memory.rssBytes`,
  `memory.childRssBytes`, `memory.childCount`, plus log
  `memory-guard[<label>] heap … | tree … | child …`.

### `SPORTS_SOURCE_BROWSER_EXECUTABLE`
(DevTools/CDP). Urutan pencarian:
1. argumen eksplisit → 2. `SPORTS_SOURCE_BROWSER_EXECUTABLE` → 3. Windows
   (`CHROME_PATH`/path default) → 4. `/usr/bin/chromium`,
   `/usr/bin/chromium-browser`, `/usr/bin/google-chrome`,
   `/usr/bin/google-chrome-stable`.

⚠️ **Jebakan Ubuntu 24.04:** paket `chromium` dari apt hanya *stub snap*
("System doesn't have a working snapd") dan tidak bisa dipakai di container.
Karena `/usr/bin/chromium-browser` diperiksa **sebelum** `google-chrome`, stub
rusak itu akan dipilih lebih dulu sehingga rendering gagal. Buang stub-nya
(`apt-get remove chromium-browser`) lalu pasang Google Chrome stable, atau set
`SPORTS_SOURCE_BROWSER_EXECUTABLE` ke binary yang benar. (Image produksi
`deploy/Dockerfile` sudah memasang Chromium, jadi ini hanya relevan untuk mesin
dev/CI.)

### Kontrol jumlah spawn Chromium
- `TOTO_BROWSER_FALLBACK_MAX_SOURCES` — default **0** (fallback browser TOTO mati).
- `TOTO_OFFICIAL_BROWSER_FALLBACK_MAX_SOURCES` — default **2**.

Naikkan hanya kalau result sering `SINGLE_SOURCE`; tiap kenaikan berarti lebih
tidak memakai Chromium. Membuka banyak halaman TOTO sekaligus akan menumpuk
memori — browser fallback hanya jalur cadangan.

### State TOTO persisten di Redis
Kalibrasi jam result dan status libur per pasar disimpan di key
`toto:runtime:state:v1` (TTL 7 hari), dimuat ulang saat start
(`loadTotoRuntimeState`) dan ditulis tiap siklus poll (`persistTotoRuntimeState`).
Kalau key hilang, pasar kembali memakai jadwal operator konservatif sampai
terkalibrasi lagi — itu aman (pasar selalu menutup lebih awal), bukan rusak.

### Mematikan service tertentu
`WORKER_ENABLED=false` atau `FEED_WORKER_ENABLED=false` untuk mematikan service
tertentu, berguna saat menelusuri masalah memori.

---
