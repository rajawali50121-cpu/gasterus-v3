# INVENTARISASI SPORTRADAR — GASTERUS Sportsbook

Tanggal audit: 2026-12-28
Repository: `rajawali50121-cpu/gasterus-v3`
Branch: `fix/ledger-exact-integer-arithmetic`
Audit HEAD: `73f23ffd12a79fac567aaffe1fa54adfca70f1a1`
Mode: dokumentasi dan audit read-only; tidak ada request ke API Sportradar, query database, migration execution, atau perubahan runtime.

## 1. Keputusan arsitektur yang dikunci

GASTERUS tidak boleh menjadikan satu produk odds Sportradar sebagai fondasi seluruh sportsbook.

- Sportradar Free Trial diperlakukan sebagai kumpulan trial **per produk**, bukan satu paket gratis universal.
- Produk yang dapat di-trial sendiri harus dipilih dari Marketplace dan entitlement-nya dibuktikan pada akun.
- Produk/add-on yang memerlukan approval atau sales tidak boleh diasumsikan tersedia.
- Soccer API v4 dipakai sebagai kandidat sumber fakta pertandingan: kompetisi, musim, fixture, jadwal, status, skor, hasil, timeline, lineups, dan statistik sesuai coverage.
- Data fakta pertandingan tidak sama dengan odds bookmaker. Jangan mengubah statistik, win probability, atau hasil menjadi harga pasar provider.
- Odds, pricing, trading, margin, market suspension, liability, bet acceptance, dan settlement adalah domain internal GASTERUS.
- Provider adapter harus berbasis produk dan fungsi data, bukan berbasis asumsi satu katalog market eksternal.
- Seluruh identifier market dari produk odds eksternal yang tidak menjadi kontrak terverifikasi dilarang dipakai untuk aktivasi market GASTERUS. Referensi lama hanya boleh diperlakukan sebagai legacy yang perlu diaudit dan diisolasi.

## 2. Aturan akses Sportradar Free Trial

Dokumentasi resmi Sportradar menyatakan:

- Trial self-service umumnya berlaku 30 hari.
- Default trial umumnya 1.000 request per rolling 30 hari dan 1 QPS **per produk**.
- Trial menggunakan data nyata, tetapi memiliki limit lebih rendah daripada production.
- Setiap produk memiliki package dan entitlement sendiri; add-on tidak otomatis termasuk Base.
- Beberapa produk tidak bisa ditambahkan sendiri dan memerlukan persetujuan/sales.
- Limit aktual, tanggal mulai/akhir, package, API key, dan penggunaan harus diperiksa pada akun Sportradar GASTERUS. Hal tersebut belum diverifikasi dalam audit ini.

Sumber:
- https://developer.sportradar.com/getting-started/docs/make-your-first-call
- https://developer.sportradar.com/getting-started/docs/your-account
- https://developer.sportradar.com/getting-started/docs/bp-rate-limits-and-quotas

## 3. Matriks produk yang relevan

| Produk | Data/fungsi | Status akses menurut dokumentasi | Relevansi GASTERUS | Keputusan |
|---|---|---|---|---|
| Soccer API v4 | Competitions, seasons, schedules, sport events, scores, results, timelines, lineups, standings, team/player profiles, basic stats, H2H, missing players; detail bergantung coverage | Free Trial self-service untuk produk API yang tersedia di Marketplace; entitlement akun tetap harus dicek | Tinggi: sumber fakta fixture, status, skor, hasil, dan konteks pertandingan | Kandidat utama provider fakta pertandingan |
| Soccer Extended API | Statistik lanjutan, enriched timeline/summary, XY event coordinates, data tambahan | Dokumentasi menyebut akses extended perlu dikonfirmasi dengan Sales; jangan anggap otomatis ada pada Base Trial | Menengah: dapat memperkaya fitur analitik internal bila akses dan kuota disetujui | Opsional, belum tersedia sampai entitlement terbukti |
| Soccer Probabilities package | Pre-match/live probability dan season outrights sesuai paket | Add-on/package khusus; endpoint probabilities hanya tersedia dengan plan yang sesuai | Rendah-menengah: data pembanding/riset saja, bukan odds atau pricing authority | Opsional; jangan dijadikan dependency |
| Soccer Push Feeds | Streaming events/statistics | Perlu akses khusus/sales; trial Push tidak otomatis tersedia | Tinggi untuk latency, tetapi tidak boleh diasumsikan gratis | Tidak digunakan sampai akses dan biaya/kuota terverifikasi |
| Live Odds API | Odds dan market eksternal live | Tidak self-service; perlu sales | Tidak diperlukan untuk otoritas odds karena GASTERUS membangun pricing sendiri | Di luar baseline Free Trial |
| API olahraga lain (mis. Tennis, Global Basketball, dan produk sport lain yang tersedia di Marketplace) | Fixture, score, results, stats sesuai produk masing-masing | Dinilai per produk; trial dan coverage tidak universal | Bergantung roadmap multi-sport GASTERUS | Jangan aktifkan sebelum sport scope dan entitlement disetujui |
| Images / Editorial / Widgets / Insights | Media, konten editorial, widget, insight | Produk dan package terpisah; sebagian memerlukan sales | Bukan dependency core sportsbook | Out of core kecuali ada kebutuhan produk spesifik |

Catatan:
- "Free Trial tersedia" berarti dapat mengajukan trial untuk produk self-service, bukan jaminan produk sudah aktif pada akun GASTERUS.
- Soccer API v4 dan Soccer Extended adalah dua produk berbeda.
- Win probabilities bukan bookmaker odds, bukan market price, dan tidak boleh dipakai sebagai harga taruhan.
- Dokumentasi katalog produk bukan bukti entitlement akun, coverage liga, atau hak penggunaan komersial.

Sumber:
- https://developer.sportradar.com/soccer/reference/soccer-overview
- https://developer.sportradar.com/soccer/docs/soccer-api-vs-soccer-extended-api
- https://developer.sportradar.com/soccer/reference/soccer-extended-overview
- https://developer.sportradar.com/soccer/docs/soccer-ig-push
- https://developer.sportradar.com/odds/reference/oc-live-odds-overview
- https://developer.sportradar.com/getting-started/docs/make-your-first-call

## 4. Kontrak data yang boleh masuk ke GASTERUS

### 4.1 Fakta pertandingan dari Soccer API v4

Data yang dapat dipertimbangkan setelah endpoint, payload, coverage, freshness, dan entitlement diverifikasi:

- Competition, season, competitor/team, player identifiers.
- Schedule/fixture dan perubahan fixture.
- Sport event status.
- Score dan hasil pertandingan.
- Timeline kejadian pertandingan.
- Lineups dan formasi.
- Standings, basic statistics, H2H, player/team profiles, missing-player information sesuai coverage.

Provider event ID, competitor ID, season ID, dan player ID adalah identitas entitas provider. Jangan menyamakannya dengan market ID atau selection ID.

### 4.2 Market dan odds adalah kontrak internal GASTERUS

Katalog market sportsbook harus dimiliki GASTERUS, termasuk namun tidak terbatas pada:

- FT 1X2
- HT 1X2
- Asian Handicap
- Over/Under
- BTTS
- Double Chance
- Correct Score
- HT/FT
- Goalscorer, hanya jika statistik/hasil dan aturan settlement internal dapat dibuktikan

Setiap market wajib memiliki:
1. Definisi outcome internal yang eksplisit.
2. Pricing model dan kalibrasi internal.
3. Settlement rule deterministik dari fakta pertandingan yang sah.
4. Risk/liability controls.
5. Freshness, suspension, dan bet-acceptance gates.
6. Test lengkap untuk win/half-win/push/half-loss/lose/void jika relevan.

Tidak diperlukan provider market mapping untuk market yang sepenuhnya dihitung dan diselesaikan oleh GASTERUS. Provider hanya memasok fakta pertandingan yang dibutuhkan oleh pricing/settlement. Tidak boleh mengarang field, outcome, atau hasil yang tidak disediakan feed.

## 5. Audit implementasi repository — status bukti

| Area | Temuan dari repository | Status |
|---|---|---|
| Soccer API v4 worker | Worker dan jalur fixture/result historis sudah ada dalam codebase menurut scope audit sebelumnya; kontrak endpoint dan coverage harus terus dirujuk ke dokumentasi Soccer v4 | Ada implementasi; entitlement akun dan seluruh endpoint runtime belum diverifikasi pada audit ini |
| Internal pricing authority | PR #224 mendeklarasikan model internal GASTERUS sebagai pricing authority | Keputusan arsitektur; kesiapan kalibrasi tidak otomatis terbukti |
| Regular v1 parser/repository | Terdapat parser, repository, serta promoter mapping Regular v1 FT/HT | Legacy/provider-specific path; tidak boleh dijadikan fondasi arsitektur Free Trial tanpa bukti produk dan entitlement |
| Mapping odds provider lama | Migrasi historis dan identifier market provider eksternal masih ada | Perlu audit referensi dan isolasi; tidak menjadi kontrak baru |
| Internal catalog Correct Score / HTFT | Parser mengenali kode, tetapi audit file sebelumnya belum membuktikan seluruh catalog, pricing, dan settlement contract | Belum terbukti siap |
| BTTS / Double Chance | Audit sebelumnya tidak menemukan settlement/catalog contract lengkap | Belum terbukti siap |
| Goalscorer | Ketersediaan data yang cukup dan settlement contract belum dibuktikan | Belum terbukti siap |
| Akun Sportradar GASTERUS | Package, API keys, trial dates, quotas, QPS, competition coverage | Belum diverifikasi; tidak ada API call akun dalam audit ini |

## 6. Quota, polling, dan fail-closed

Sebelum mengubah polling atau menambahkan produk:

1. Catat entitlement dan kuota aktual setiap produk secara terpisah.
2. Inventarisasi endpoint yang diperlukan dan TTL/update frequency resmi.
3. Hitung biaya request per fixture, per kompetisi, per hari, dan rolling 30 hari.
4. Sisihkan reserve operasional untuk hasil, koreksi, dan pemulihan.
5. Gunakan satu gateway backend, cache, conditional requests/ETag bila didukung, dan deduplikasi request.
6. Hormati 429; jangan retry agresif atau menghabiskan reserve.
7. Jangan panggil API Sportradar berkuota selama audit read-only.
8. Jika entitlement, payload, coverage, atau freshness tidak terbukti, tandai data tidak tersedia dan fail closed.

Dokumentasi praktik terbaik: https://developer.sportradar.com/getting-started/docs/bp-overview

## 7. Tahapan kerja yang direvisi

- **Tahap A — Product & entitlement inventory:** verifikasi Marketplace product, package, trial period, quota, QPS, competition coverage, dan API access yang benar-benar tersedia pada akun GASTERUS. Belum dilakukan.
- **Tahap B — Soccer API v4 contract audit:** audit endpoint dan payload yang benar-benar dipakai worker, termasuk fixture updates, status, results, timeline, dan coverage. Tanpa API call berkuota kecuali ada izin eksplisit.
- **Tahap C — Provider boundary cleanup:** pisahkan provider facts dari odds/market mapping; identifikasi seluruh referensi legacy produk odds dan pastikan tidak ada jalur yang diam-diam menjadikannya otoritas.
- **Tahap D — Internal sportsbook market contracts:** validasi catalog, pricing, settlement, risk, dan tests per market GASTERUS.
- **Tahap E — Quota plan & staging verification:** hanya setelah entitlement dan anggaran kuota terbukti; staging tetap tanpa perubahan ledger/settlement/production.
- **Tahap F — Go-live gate:** keputusan berdasarkan bukti E2E, legal entitlement, operational controls, dan CI.

## 8. Batas perubahan dan keputusan

- Tidak ada penggunaan OC Core sebagai fondasi atau kontrak market GASTERUS.
- Tidak ada asumsi bahwa Regular v1 otomatis tersedia dalam Free Trial.
- Tidak ada pembuatan mapping provider, market ID, outcome ID, alias, atau field_id berdasarkan tebakan.
- Tidak ada perubahan database, migration execution, ledger, settlement, production config, deployment, atau merge pada audit ini.
- Langkah berikutnya adalah menyelesaikan Tahap A dan B secara read-only. Bila akun Sportradar tidak dapat dibaca melalui konektor yang tersedia, status entitlement tetap BELUM DIVERIFIKASI dan tidak boleh ditebak.

**Keputusan sementara: NO-GO untuk mengikat desain pada produk odds provider mana pun. Baseline yang paling masuk akal untuk dievaluasi adalah Soccer API v4 Free Trial sebagai pemasok fakta pertandingan, dengan seluruh odds dan market tetap internal GASTERUS.**
