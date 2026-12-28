# INVENTARISASI_MAPPING — GASTERUS Sportsbook

Tanggal audit: 2026-12-28  
Repository: `rajawali50121-cpu/gasterus-v3`  
Branch: `fix/ledger-exact-integer-arithmetic`  
Audit ref: `d04764fbb6d2fd81ba52b6142a5bc74248631eea`  
Mode: read-only; tidak ada query database, migration execution, atau perubahan runtime.

## Batas bukti

- Status di bawah adalah status kontrak yang dapat dibuktikan dari file repository pada HEAD audit, bukan status aktual row di database. Database tidak dibaca dalam Fase 0.
- `odds_type_id` Regular v1 adalah ID market provider dalam kontrak produk Regular v1. Itu tidak boleh disamakan dengan `sr:market:<id>` pada produk Odds Comparison prematch v2.
- `field_id` adalah identitas outcome/selection yang berasal dari payload; nilainya tidak dikatalogkan sebagai konstanta market dan tidak boleh ditebak.
- Regular v1 bersifat prematch. Kode menandai market hasil normalisasi `live:false` / `isInPlay:false`.
- Market normalized oleh parser belum otomatis berarti market terdaftar/aktif untuk penerimaan taruhan. Catalog, provider mapping, complete-observation promotion, publication gate, dan internal pricing/risk gates tetap berlaku.

## Tabel inventarisasi mapping

| Market GASTERUS | Internal market_code / settlement contract | Sportradar Regular v1 rujukan | Sportradar Odds Comparison prematch v2 (historis) | Status kontrak pada repository |
|---|---|---|---|---|
| FT 1X2 | `SOCCER_1X2_3WAY` | `odds_type_id=2`, name `3way`; outcome.type `home/draw/away` | `sr:market:1`, name `1x2` pada migrasi 048/049 | Regular v1: kandidat PENDING di migrasi 075; fungsi promotion memerlukan observasi lengkap. Legacy v2: migrasi 049 pernah memverifikasi mapping produk berbeda. Status row DB saat ini belum dibaca. |
| FT Asian Handicap | `SOCCER_ASIAN_HANDICAP_2WAY` | `odds_type_id=5`, name `asian_handicap` (alias `handicap` diterima parser); outcome.type `home/away`; line dari payload | `sr:market:16`, name `handicap` pada migrasi 055 | Regular v1: kandidat PENDING di migrasi 075; promotion mensyaratkan kedua sisi dan line berlawanan. Legacy v2: migrasi 055 memiliki bukti/aktivasi untuk produk prematch v2. Status row DB saat ini belum dibaca. |
| FT Totals | `SOCCER_TOTALS_2WAY` | `odds_type_id=3`, name `total`; outcome.type `over/under`; line dari payload | `sr:market:18`, name `total` pada migrasi 055 | Regular v1: kandidat PENDING di migrasi 075; promotion mensyaratkan OVER+UNDER pada line yang sama. Legacy v2: migrasi 055 memiliki bukti/aktivasi untuk produk prematch v2. Status row DB saat ini belum dibaca. |
| HT 1X2 | `SOCCER_1X2_3WAY`, period `HT` | `odds_type_id=102`, name `1x2_half_time`; outcome.type `home/draw/away` | Kandidat lama `sr:market:60` pada migrasi 056; dinonaktifkan/di-retire oleh migrasi 058 untuk sumber OC US v2 | Regular v1: PENDING seed pada migrasi 059; fungsi `activate_observed_regular_v1_ht_mappings()` mempromosikan setelah tiga outcome lengkap teramati. Repository memanggil promoter saat snapshot lengkap. Status row DB saat ini belum dibaca. |
| Correct Score | `SOCCER_CORRECT_SCORE` di normalizer | `odds_type_id=106`, name `correct_score`; outcome.type skor seperti `1-0` atau `others` | Tidak ada mapping prematch v2 yang terbukti pada scope audit | Parser mengenali kontrak outcome, tetapi tidak ditemukan seed catalog/provider mapping pada migrasi yang diaudit. Belum terbukti aktif; fail closed sampai catalog, settlement contract, dan mapping terverifikasi tersedia. |
| HT/FT | `SOCCER_HALF_TIME_FULL_TIME` di normalizer | `odds_type_id=107`, name `ht_ft`; outcome.type kombinasi seperti `1/1`, `X/2` | Tidak ada mapping prematch v2 yang terbukti pada scope audit | Parser mengenali kontrak outcome, tetapi tidak ditemukan seed catalog/provider mapping pada migrasi yang diaudit. Belum terbukti aktif; fail closed sampai catalog, settlement contract, dan mapping terverifikasi tersedia. |
| BTTS | Belum ditemukan internal market_code/catalog contract | Katalog resmi yang dirujuk dokumen parity: `odds_type_id=103`, `both_teams_to_score`; outcome schema belum ada di repo/payload fixture yang diaudit | Tidak ditemukan mapping terverifikasi | Tidak ada mapping. PENDING tidak boleh diisi alias/outcome tebakan; blocked menunggu payload outcome aktual dan settlement contract internal. |
| Double Chance | Belum ditemukan internal market_code/catalog contract | Katalog resmi yang dirujuk dokumen parity: `odds_type_id=109`, `double_chance`; outcome schema belum ada di repo/payload fixture yang diaudit | Tidak ditemukan mapping terverifikasi | Tidak ada mapping. PENDING tidak boleh diisi alias/outcome tebakan; blocked menunggu payload outcome aktual dan settlement contract internal. |
| Goalscorer | Belum ditemukan internal market_code/catalog contract | Tidak ditemukan pada daftar market Regular v1 yang dicatat dalam dokumen parity; Soccer v4 timeline bukan odds market feed | Tidak ditemukan mapping terverifikasi | Tidak ada mapping. Blocked; jangan buat mapping tanpa bukti produk feed yang benar-benar menyediakan pasar dan kontrak outcome. |

## Internal market identifiers yang ditemukan

- `SOCCER_1X2_3WAY`
- `SOCCER_ASIAN_HANDICAP_2WAY`
- `SOCCER_TOTALS_2WAY`
- `SOCCER_CORRECT_SCORE` dan `SOCCER_HALF_TIME_FULL_TIME` hanya ditemukan sebagai kode yang diproduksi oleh normalizer; tidak ditemukan bukti catalog/provider mapping di migrasi yang diaudit.
- Tidak ditemukan internal catalog contract untuk BTTS, Double Chance, atau Goalscorer.

Tidak ada integer "ID internal GASTERUS" yang boleh diasumsikan dari `market_code`; primary key catalog yang ditemukan adalah `market_code` (TEXT).

## Mekanisme PENDING → VERIFIED

1. `regular-v1-worker.js` mengambil Regular v1 dan memanggil normalizer, kemudian menyimpan snapshot melalui `regular-v1-repository.js`.
2. `persistRegularV1Snapshot()` hanya menjalankan promoter saat snapshot dinyatakan complete/valid complete.
3. Repository memeriksa keberadaan fungsi SQL `activate_observed_regular_v1_ht_mappings()` dan `activate_observed_regular_v1_ft_mappings()`, lalu memanggil fungsi yang tersedia.
4. Fungsi HT berasal dari migrasi 059. Ia mensyaratkan market ID/name/key yang tepat, prematch event, active odds, serta tiga outcome distinct `home/draw/away`.
5. Fungsi FT berasal dari migrasi 075. Ia mensyaratkan market ID/name yang tepat, prematch event, active bookmaker prices, dan kelengkapan outcome per event/book/line; AH mensyaratkan line berlawanan.
6. Partial snapshot tidak menjalankan promoter. Promoter tidak membuktikan kalibrasi model atau kesiapan menerima taruhan; ia hanya mengesahkan identitas/kelengkapan mapping.

## Migrasi mapping yang diperiksa

- `042_sportsbook_v2_core.sql` — struktur market, price, provider identifiers, `field_id`, `outcome_type`.
- `044_sportsbook_v2_market_results_settlement.sql` — market catalog dan provider mapping dengan status PENDING/VERIFIED/DISABLED.
- `048_sportsbook_v2_official_1x2_mapping_candidate.sql`, `049_sportsbook_v2_verify_soccer_ft_1x2_mapping.sql` — kandidat dan verifikasi 1X2 untuk produk prematch v2.
- `052_sportsbook_v2_asian_handicap_totals_settlement.sql`, `053_sportsbook_v2_asian_handicap_totals_catalog.sql`, `055_sportsbook_v2_verify_asian_handicap_totals_mappings.sql` — kontrak AH/Totals dan mapping prematch v2.
- `056_sportsbook_v2_observed_soccer_ht_mappings.sql`, `057_sportsbook_v2_ht_market_name_reconciliation.sql`, `058_sportsbook_v2_retire_oc_core_ht_candidates.sql` — HT candidates dan retirement sumber lama.
- `059_sportsbook_regular_v1_ht_1x2_mapping.sql` — HT Regular v1 PENDING dan promoter.
- `075_regular_v1_ft_mapping_verification.sql` — FT Regular v1 PENDING dan promoter.
- `079_regular_v1_markets_prematch_only.sql` — batas prematch Regular v1.

## Temuan Fase 0 / keputusan

- **SUDAH DIPERIKSA:** mapping Regular v1 FT 1X2/AH/Totals dan HT memiliki kontrak candidate + promoter berbasis observasi lengkap.
- **SUDAH DIPERIKSA:** parser mengenali Correct Score dan HT/FT, tetapi bukti parser saja tidak membuktikan market catalog/provider mapping aktif.
- **BELUM TERBUKTI:** status aktual row database untuk seluruh mapping; tidak ada koneksi/query database dilakukan dalam audit ini.
- **BLOCKED:** BTTS dan Double Chance tidak memiliki outcome schema/payload teramati maupun internal settlement contract dalam repo.
- **BLOCKED:** Goalscorer tidak memiliki bukti ketersediaan di Regular v1 dan tidak memiliki mapping.
- Tidak ada market ID, outcome ID, alias, atau field_id baru yang dibuat dalam Fase 0.

Fase 0 selesai. Fase 1 belum dimulai.
