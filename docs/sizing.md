# Sizing server Thermis (pengganti Duende IdentityServer)

Analisis kebutuhan server untuk memindahkan dua instance Duende IdentityServer produksi ke Thermis
(Ory Hydra + gateway OIDC + login app + API + portal). Data diambil pada 9 Desember 2026 dari
metrik Azure (90 hari VM, 30 hari database), tabel `PersistedGrants` dan Query Store kedua database
Duende, serta load test Thermis.

## 1. Ringkasan

| Komponen | Duende sekarang | Rekomendasi Thermis |
|---|---|---|
| App A (82 client) | 2 VM D2s v5 (2 vCPU, 8 GiB) | **2 VM D2s v5 (2 vCPU, 8 GiB)** |
| App B (HCIS, 5 client) | 2 VM D2s v5 (2 vCPU, 8 GiB) | **2 VM D4ls v5 (4 vCPU, 8 GiB)** |
| Database | Azure SQL Standard S3 (100 DTU) | **1 PostgreSQL Flexible Server General Purpose D2ds_v5 (2 vCore, 8 GiB), storage 256 GiB**, berisi database A dan B |
| Dev | App 2 vCPU / 4 GiB, Azure SQL S0 | 1 VM D2s v5 (A dan B), PostgreSQL Burstable B1ms atau container |
| Total app prod | 8 vCPU, 32 GiB | 12 vCPU, 32 GiB |

- **A cukup sama seperti sekarang.** Beban terberatnya adalah membaca token yang sama berulang kali,
  dan sebagian besar bisa diserap token cache gateway Thermis.
- **B dinaikkan ke 4 vCPU per VM.** Aplikasi HCIS Mobile Android menghasilkan lonjakan refresh token
  sampai ±120 per detik saat jam absen pulang. Refresh menulis ke database dan tidak bisa di-cache.
- **Satu server database cukup untuk A dan B.** Database Duende sekarang hanya memakai CPU rata-rata
  ±5%.
- **Beberapa aplikasi client berperilaku tidak wajar** (loop refresh). Ini harus diperbaiki atau
  diantisipasi sebelum migrasi, karena Hydra lebih ketat terhadap pemakaian ulang refresh token.

## 2. Kondisi Duende sekarang

| | Duende A | Duende B |
|---|---|---|
| URL | Terpisah | Terpisah |
| VM | AIHODuendePrdSea01, AIHODuendePrdSea02 | AIHODuendePrdSea03, AIHODuendePrdSea04 |
| Spek VM | D2s v5 (2 vCPU, 8 GiB, Premium SSD 32 GiB) | D2s v5 (2 vCPU, 8 GiB, Premium SSD 32 GiB) |
| Database | `aiho.duende` | `aiho.duende.hcis` |
| Jumlah client | 82 | 5 (3 aplikasi HCIS + 2 client uji) |

**Pemakaian VM (90 hari, Peak CPU dan Peak Memory):**

| | VM 01 (A) | VM 02 (A) | VM 03 (B) | VM 04 (B) |
|---|---|---|---|---|
| CPU puncak umumnya | 15–30% | 10–25% | Rendah | **60–85%** |
| CPU puncak tertinggi | ±65% | ±50% | ±78% | ±85% |
| Memori | 75%, turun ke ±30% sejak pertengahan Okt | Stabil ±28–30% | 75%, turun ke ±20% sejak awal Nov | 75%, turun ke ±25% sejak ±10 Nov |

- Duende A hanya memakai ±1–1,5 vCPU saat puncak dari 4 vCPU yang tersedia.
- Pembagian beban di B tidak rata: VM 04 jauh lebih sibuk dari VM 03. Perlu dicek di load balancer
  atau job yang berjalan di VM 04.
- Memori 8 GiB dulu terpakai karena memori aplikasi .NET terus naik, bukan karena trafik. Setelah turun,
  pemakaian ±2,3–2,5 GB per VM.

**Pemakaian database (30 hari, rata-rata per 6 jam):**

| | `aiho.duende` (A) | `aiho.duende.hcis` (B) |
|---|---|---|
| CPU rata-rata | 4,95% | 5,07% |
| CPU puncak | ±20% | ±14% |
| Data space | 1% | **Naik dari 5% ke 10% dalam 30 hari** |

Kedua database jauh di bawah kapasitas S3. Rata-rata per 6 jam menutupi lonjakan sesaat, jadi angka
puncak sebenarnya lebih tinggi, tapi tetap rendah.

## 3. Sumber data dan cara membaca

| Sumber | Yang diukur | Keterbatasan |
|---|---|---|
| Tabel `PersistedGrants` | Token yang **dibuat** (reference token, refresh token) per menit, per client, per user | Tidak mencatat token yang **dibaca** (introspect, userinfo). Token yang sudah dibersihkan tidak terhitung. |
| Query Store Azure SQL | Berapa kali query pencarian token per kunci dijalankan per jam ≈ introspect + userinfo + refresh | Rata-rata per jam. Menit tersibuk diperkirakan 1,5–2 kali rata-rata jam tersebut. |
| Metrik VM dan database Azure | CPU, memori, data space | Rata-rata per interval, lonjakan sesaat tertutupi |
| Load test Thermis | Kapasitas Thermis per request | Dijalankan di laptop dengan mode dev. Angka absolut lebih rendah dari server. |

Catatan teknis: DBeaver menampilkan kolom `datetime2` 7 jam lebih awal dari nilai sebenarnya. Semua
waktu di dokumen ini sudah dikoreksi. Hasil Query Store tidak terdampak karena bertipe
`datetimeoffset`.

## 4. Beban Duende A

**Statistik 30 hari (token dibuat per menit):**

| Jenis token | Median | p99 | Puncak |
|---|---|---|---|
| Reference token (access token) | 1 | 17 | 56 |
| Refresh token | 4 | 111 | 2.563 |

**Pembacaan token (Query Store), jam tersibuk:**

| Waktu (WIB) | Rata-rata per detik | Catatan |
|---|---|---|
| Jumat 20 Nov 15:00 | **55** | Tetap 40–48/detik sampai Sabtu 21 Nov 02:00 |
| Minggu 29 Nov 10:00 | 52 | |
| Sabtu 28 Nov 10:00–20:00 | ±40 | Terus-menerus 10 jam |

Beban terberat A terjadi di luar jam kerja dan berlangsung berjam-jam. Polanya mesin, bukan manusia.

**Jendela beban terberat: Jumat 20 Nov 15:00 – Sabtu 21 Nov 03:00 WIB (12 jam)**

| Client | Refresh token | User | Refresh per user | Interval per user | Penilaian |
|---|---|---|---|---|---|
| **PSS Car Status Board** | **863** | **1** | **863** | **≈ setiap 50 detik** | ⚠️ Satu akun, aktif terus semalaman |
| ERA Agent App AWO | 531 | 16 | 33,2 | ≈ setiap 22 menit | Agak sering |
| ATHENA VVIP | 83 | 5 | 16,6 | ≈ setiap 43 menit | Wajar |
| Airsys | 41 | 6 | 6,8 | ≈ setiap 1,8 jam | Normal |
| ATRISS | 54 | 15 | 3,6 | ≈ setiap 3,3 jam | Normal |
| Astranet | 679 | 443 | 1,5 | 1–2 kali per 12 jam | Normal |
| Meta Portal Web | 49 | 37 | 1,3 | 1–2 kali per 12 jam | Normal |
| Meta Mobile | 89 | 81 | 1,1 | sekali | Normal |
| Moodle | 92 | 88 | 1,0 | sekali | Normal |
| HRApps | 39 | 38 | 1,0 | sekali | Normal |

| Ukuran | Nilai |
|---|---|
| Total refresh (10 client teratas) | ±2.500 dalam 12 jam ≈ 3,5 per menit |
| Pembacaan token di jendela yang sama | ±1,7–2,4 juta (40–55 per detik) |
| Artinya | Setiap token dibaca ±700–900 kali. Beban A adalah **membaca token berulang**, bukan membuat token. |

Tersangka utama: **PSS Car Status Board**. Layar papan status dengan satu akun yang menyala terus,
refresh setiap 50 detik, dan kemungkinan memanggil API setiap beberapa detik sehingga setiap panggilan
memicu introspect. `PersistedGrants` tidak mencatat pembacaan, jadi ini perlu dikonfirmasi ke pemilik
aplikasi.

**Lonjakan refresh: Rabu 2 Des 08:30–09:30 WIB (1 jam)**

| Client | Refresh token | User | Refresh per user | Aktif (WIB) | Interval per user | Penilaian |
|---|---|---|---|---|---|---|
| **BIM** | **2.613** | **7** | **373** | 08:47–09:29, menumpuk di ±09:00 | Beberapa kali per detik | ⚠️ Loop refresh |
| ERA Agent App AWO | 41 | 2 | 20,5 | 09:06–09:12 | ≈ setiap 17 detik | ⚠️ Lonjakan singkat |
| ATHENA VVIP | 31 | 2 | 15,5 | 08:46–09:00 | ≈ setiap 53 detik | ⚠️ Terlalu sering |
| TSO GateToGateBP | 38 | 2 | 19 | 08:49–09:13 | ≈ setiap 76 detik | ⚠️ Terlalu sering |
| PSS Car Status Board | 65 | 2 | 32,5 | 08:36–09:23 | ≈ setiap 1,4 menit | ⚠️ Pola sama dengan 20–21 Nov |
| ISH - Orion | 24 | 3 | 8 | 08:44–09:27 | ≈ setiap 5 menit | Agak sering |
| ATRISS | 90 | 14 | 6,4 | 08:34–09:27 | ≈ setiap 8 menit | Agak sering |
| Astranet | 494 | 282 | 1,8 | sepanjang jam | 1–2 kali per jam | Normal |
| Moodle | 31 | 28 | 1,1 | sepanjang jam | sekali | Normal |
| HRApps | 25 | 25 | 1,0 | sepanjang jam | sekali | Normal |

| Ukuran | Nilai |
|---|---|
| Menit tersibuk (±09:00 WIB) | 2.563 refresh per menit ≈ 43 per detik, hampir semuanya BIM |
| Pola | Lonjakan sesaat, sekitar satu menit |
| Dampak ke kapasitas | Kecil. Masih jauh di bawah kapasitas 2 VM D2s v5. |

## 5. Beban Duende B (HCIS)

**Statistik 30 hari (token dibuat per menit):**

| Jenis token | Median | p99 | Puncak |
|---|---|---|---|
| Reference token (access token) | 45 | 126 | 134 |
| Refresh token | 44 | **2.081** | **7.159** |

p99 refresh 2.081 per menit berarti sekitar 1% menit (±7 jam per bulan) ada di atas 35 refresh per
detik. Lonjakan refresh kemungkinan besar berulang, tidak hanya sekali.

**Pembacaan token (Query Store), jam tersibuk:**

| Waktu (WIB) | Rata-rata per detik |
|---|---|
| Senin 30 Nov 07:00 | **72 + 26,5 (query kedua) ≈ 98** |
| Senin 23 Nov 07:00 | 71 + 26 |
| Rabu 2 Des 07:00 | 69 |

Ke-20 jam tersibuk semuanya pukul **07:00–08:00 WIB** (jam absen masuk), dan tiga teratas jatuh di hari
Senin. Ini pemakaian manusia.

**Lonjakan refresh: Jumat 13 Nov 16:00–17:30 WIB (90 menit, jam absen pulang)**

| Client | Refresh token | User | Refresh per user | Interval per user | Kondisi normal (20–21 Nov) |
|---|---|---|---|---|---|
| **HCIS Mobile Android** | **403.279** | **3.825** | 105 | **≈ setiap 51 detik** | ≈ setiap 13 menit |
| HCIS Mobile IOS | 275 | 17 | 16 | ≈ setiap 5,6 menit | ≈ setiap 38 menit |
| HCIS WEB | 2 | 2 | 1 | normal | normal |

| Ukuran | Nilai |
|---|---|
| Rata-rata selama 90 menit | **±75 refresh per detik** |
| Menit tersibuk (16:08 WIB) | **±120 refresh per detik** (7.213 per menit) |
| Pola | 3.825 user membuka aplikasi bersamaan saat absen pulang. Aplikasi Android refresh ±15 kali lebih sering dari biasanya. |

**Kondisi normal: Jumat 20 Nov 15:00 – Sabtu 21 Nov 03:00 WIB (12 jam)**

| Client | Refresh token | User | Refresh per user | Interval per user |
|---|---|---|---|---|
| HCIS Mobile Android | 24.535 | 448 | 54,8 | ≈ setiap 13 menit |
| HCIS Mobile IOS | 1.164 | 61 | 19,1 | ≈ setiap 38 menit |
| HCIS WEB | 253 | 5 | 50,6 | ≈ setiap 14 menit |
| **Total** | ±26.000 | | | ≈ 0,6 per detik |

**Masa berlaku token:**

| | A | B |
|---|---|---|
| Refresh token | 30 hari | **60 hari** |
| Refresh token lama yang sudah dipakai tapi masih tersimpan | | **90%** |

Setiap refresh membuat baris baru, dan baris lama tetap tersimpan sampai 60 hari. Dengan lonjakan
seperti 13 Nov, ini menjelaskan kenapa data space database B naik dua kali lipat dalam sebulan.

## 6. Perbandingan A dan B

| | A (82 client) | B (HCIS, 5 client) |
|---|---|---|
| Beban terberat | **Membaca token** 40–55 per detik selama berjam-jam | **Refresh token** ±75 per detik, puncak 120 per detik, selama 90 menit |
| Waktu | Di luar jam kerja (Jumat malam, akhir pekan) | Jam absen: 07:00 (baca) dan 16:00–17:30 (refresh) |
| Client penyebab | Kemungkinan PSS Car Status Board; lonjakan sesaat dari BIM | HCIS Mobile Android |
| Jenis beban | Baca. Bisa diserap token cache gateway. | Tulis ke database. Tidak bisa di-cache. |
| Perkiraan beban puncak | ±80–110 request per detik | ±150–200 request per detik |

Jumlah client tidak menentukan beban: B hanya punya 3 aplikasi aktif tapi bebannya lebih berat dari A.

## 7. Kapasitas Thermis dari load test

Kondisi uji: laptop Intel Core Ultra 5 135U (14 thread, 15,5 GB RAM). Semua service dan k6 berjalan
di satu mesin dalam mode dev. Server sungguhan akan lebih kuat.

| Uji | Throughput | p95 | Error |
|---|---|---|---|
| Campuran (discovery, health, token + introspect, authorize) | **590 request per detik** | 16 ms | 0% |
| Token + introspect | 230 token + 230 introspect per detik | 22 ms | 0% |
| Titik jenuh token | ±335 token per detik | 142 ms | 0% |
| Login SAML | 10 login per detik | ±220 ms | 0% |

**Pemakaian sumber daya pada ±500 request per detik:**

| Service | CPU | RAM puncak |
|---|---|---|
| Hydra | ±2–3 thread | ±130 MB |
| Gateway (4 worker) | ±1,5 thread | ±500 MB |
| Postgres | ±0,5–1 thread | (tergantung konfigurasi) |
| API | ±0,5 thread | ±230 MB |
| Login app | ±0,4 thread | ±130 MB |
| **Total** | **±5–6 thread** | **di bawah 1,5 GB** (tanpa Postgres) |

**Perkiraan kapasitas per VM (konservatif):**

| VM | Kapasitas |
|---|---|
| D2s v5 (2 vCPU) | ±150 request per detik |
| D4ls v5 (4 vCPU) | ±300 request per detik |

## 8. Perhitungan spek

Syarat: kalau satu VM mati, VM yang tersisa harus sanggup melayani beban puncak sendirian.

| | A | B |
|---|---|---|
| Rata-rata pada jam tersibuk | ±55 request per detik | ±98 request per detik (baca), ±75 refresh per detik (lonjakan) |
| Perkiraan menit tersibuk | ±80–110 request per detik | ±150–200 request per detik |
| Dengan D2s v5 (±150 per VM) | ✔ cukup | ✘ kurang saat satu VM mati |
| Dengan D4ls v5 (±300 per VM) | (tidak perlu) | ✔ cukup |
| **Rekomendasi** | **2 VM D2s v5** | **2 VM D4ls v5** |

**Database:**

| Aspek | Perhitungan | Kesimpulan |
|---|---|---|
| CPU | Duende sekarang ±5% rata-rata. Puncak A dan B terjadi di jam berbeda. Total di bawah 200 query ringan per detik. | D2ds_v5 (2 vCore) cukup |
| Penulisan | Lonjakan refresh B ±120 per detik × 4–6 penulisan per refresh ≈ 500–700 penulisan per detik | Storage **256 GiB**, bukan 128 GiB, karena IOPS Premium SSD mengikuti ukuran storage (perlu dicek di dokumentasi Azure) |
| Koneksi | Per VM: Hydra 40 + API 10 = ±50. A + B dengan 4 VM = ±200. | Di bawah `max_connections` default untuk 8 GiB (±859, perlu dicek di parameter server) |
| Ketersediaan | | Zone-redundant HA disarankan untuk SLA tinggi (biaya database jadi dua kali) |

**Kapan spek diubah setelah go-live** (dipantau lewat metrik `/metrics` di Grafana Cloud, setelah DevOps mengambilnya):

| Kondisi | Tindakan |
|---|---|
| p95 di atas 2 detik, atau CPU terus-menerus di atas 70% | Naikkan VM yang bersangkutan ke D4ls v5 (resize, tanpa perubahan kode) |
| B: aplikasi Android sudah diperbaiki dan CPU Senin 07:00 di bawah 40% | B bisa diturunkan ke 2 VM D2s v5 |

## 9. Risiko migrasi

| # | Risiko | Dampak | Mitigasi |
|---|---|---|---|
| 1 | **Hydra mencabut sesi saat refresh token dipakai ulang.** Sejak Desember 2026 Thermis memakai grace period 30 detik dengan 1 kali pakai ulang (`rotation_grace_period: 30s`, `rotation_grace_reuse_count: 2`). | Satu retry atau dua refresh paralel kini aman. Pemakaian ketiga, atau pemakaian ulang setelah 30 detik, tetap mencabut sesi. Aplikasi yang refresh 3 kali paralel atau lebih (HCIS Android, BIM) masih bisa membuat user ter-logout. | Perbaiki aplikasi |
| 2 | Lonjakan refresh HCIS Android (±120 per detik) | Beban tulis tinggi ke Hydra dan database. Gateway tidak membatasi endpoint token per IP, jadi semua diteruskan ke Hydra. | Spek B 2 VM D4ls v5; perbaiki aplikasi Android |
| 3 | Masa berlaku refresh token B 60 hari | Tabel token membesar cepat | Set masa berlaku per aplikasi di Thermis; `hydra-janitor` membersihkan token secara berkala |
| 4 | Beban baca berulang dari PSS Car Status Board | Beban introspect tinggi di luar jam kerja | Token cache gateway (5 detik) menyerap sebagian besar; pertimbangkan pindah ke `client_credentials` |
| 5 | Client uji di produksi | Ikut termigrasi tanpa sengaja | Jangan migrasikan: Perf Test Prod, TESTING APP (B), Test App (A) |
| 6 | Nama client ganda | Membingungkan saat migrasi | Cek apakah keduanya masih dipakai: AISS CSC Web, Athena Mobile (A) |

## 10. Penyesuaian di Thermis sebelum go-live

| Item | Status |
|---|---|
| Nama database Hydra bisa diatur per deployment (`HYDRA_DB_NAME`, opsional `HYDRA_DB_USER`/`HYDRA_DB_PASSWORD`), supaya A dan B bisa berbagi satu server database. Koneksi DB memakai TLS (`POSTGRES_SSLMODE=require`, default) | Sudah dikerjakan |
| `rotation_grace_period` Hydra: 30 detik, 1 kali pakai ulang | Sudah dikerjakan |
| `TOKEN_CACHE=memory` di gateway (default 5 detik) | Sudah tersedia |
| Rate limit login bersama antar VM lewat Redis (`RATE_LIMIT_STORE_URL`) | Sudah tersedia |
| Metrik gateway: jalankan beberapa container dengan `GATEWAY_WORKERS=1`, bukan satu container multi-worker | Konfigurasi deployment |
| `DATABASE_POOL_MAX` × jumlah instance di bawah `max_connections` | Konfigurasi deployment |

## 11. Tindak lanjut

| # | Item | Pemilik |
|---|---|---|
| 1 | Pastikan apakah lonjakan refresh HCIS Android berulang setiap hari kerja (query di Lampiran, A.5) | Tim Thermis |
| 2 | Cek masa berlaku access token client yang refresh terlalu sering (query di Lampiran, A.6) | Tim Thermis |
| 3 | Perbaiki loop refresh di HCIS Mobile Android | Tim aplikasi HCIS |
| 4 | Perbaiki loop refresh di BIM | Tim aplikasi BIM |
| 5 | Konfirmasi pola pemanggilan API PSS Car Status Board | Tim aplikasi PSS |
| 6 | ~~Putuskan grace period refresh token Hydra~~ Selesai: 30 detik, 1 kali pakai ulang | Tim Thermis |
| 7 | Cek pembagian beban VM 03 dan VM 04 Duende B | Tim infra |
| 8 | Load test skenario `resource` (introspect + userinfo) dengan build produksi pada 2× beban puncak | Tim Thermis |

## Lampiran: query yang dipakai

Semua query dijalankan di database Duende (SQL Server). Kolom `CreationTime` dan `Expiration` dalam
UTC. Query yang membaca seluruh `PersistedGrants` sebaiknya dijalankan di luar jam sibuk.

**A.1 Token dibuat per menit, per jenis (30 hari)**

```sql
DECLARE @dari datetime2 = DATEADD(DAY, -30, SYSUTCDATETIME());

WITH per_menit AS (
    SELECT Type,
           DATEADD(MINUTE, DATEDIFF(MINUTE, 0, CreationTime), 0) AS menit_utc,
           COUNT(*) AS jumlah
    FROM dbo.PersistedGrants WITH (NOLOCK)
    WHERE CreationTime >= @dari
    GROUP BY Type, DATEADD(MINUTE, DATEDIFF(MINUTE, 0, CreationTime), 0)
)
SELECT DISTINCT
       Type,
       MAX(jumlah) OVER (PARTITION BY Type)                                          AS puncak_per_menit,
       PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY jumlah) OVER (PARTITION BY Type) AS p99_per_menit,
       PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY jumlah) OVER (PARTITION BY Type) AS median_per_menit
FROM per_menit
ORDER BY Type;
```

**A.2 Query Store: cari query pencarian token, lalu hitung per jam**

```sql
-- Langkah 1: cari query_id untuk "... FROM [PersistedGrants] AS [p] WHERE [p].[Key] = @..."
WITH eksekusi AS (
    SELECT p.query_id, SUM(rs.count_executions) AS total_eksekusi
    FROM sys.query_store_plan AS p
    JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id
    GROUP BY p.query_id
)
SELECT TOP (20) e.query_id, e.total_eksekusi,
       CAST(LEFT(qt.query_sql_text, 400) AS nvarchar(400)) AS potongan_sql
FROM eksekusi AS e
JOIN sys.query_store_query      AS q  ON q.query_id       = e.query_id
JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id
WHERE qt.query_sql_text LIKE N'%PersistedGrants%'
ORDER BY e.total_eksekusi DESC;

-- Langkah 2: interval tersibuk untuk query_id tersebut
DECLARE @query_ids TABLE (id bigint);
INSERT INTO @query_ids (id) VALUES (0);   -- ganti dengan query_id dari langkah 1

SELECT TOP (20)
       SWITCHOFFSET(rsi.start_time, '+07:00') AS mulai_wib,
       SUM(rs.count_executions)               AS eksekusi,
       SUM(rs.count_executions) * 1.0 / DATEDIFF(SECOND, rsi.start_time, rsi.end_time) AS rata2_per_detik
FROM sys.query_store_runtime_stats          AS rs
JOIN sys.query_store_plan                   AS p   ON p.plan_id = rs.plan_id
JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id
WHERE p.query_id IN (SELECT id FROM @query_ids)
GROUP BY rsi.start_time, rsi.end_time
ORDER BY eksekusi DESC;
```

**A.3 Client paling aktif dalam satu jendela waktu**

```sql
DECLARE @dari_wib   datetime2 = '2026-11-13 16:00:00',
        @sampai_wib datetime2 = '2026-11-13 17:30:00';

SELECT TOP (10)
       ClientId, Type,
       COUNT(*)                                              AS jumlah,
       COUNT(DISTINCT SubjectId)                             AS jumlah_user,
       COUNT(*) * 1.0 / NULLIF(COUNT(DISTINCT SubjectId), 0) AS per_user,
       CONVERT(varchar(19), DATEADD(HOUR, 7, MIN(CreationTime)), 120) AS pertama_wib,
       CONVERT(varchar(19), DATEADD(HOUR, 7, MAX(CreationTime)), 120) AS terakhir_wib
FROM dbo.PersistedGrants WITH (NOLOCK)
WHERE CreationTime >= DATEADD(HOUR, -7, @dari_wib)
  AND CreationTime <  DATEADD(HOUR, -7, @sampai_wib)
GROUP BY ClientId, Type
ORDER BY jumlah DESC;
```

**A.4 Masa berlaku refresh token dalam satu jendela waktu**

```sql
DECLARE @dari_utc   datetime2 = '2026-11-13 02:00:00',
        @sampai_utc datetime2 = '2026-11-13 03:00:00';

SELECT DB_NAME() AS db,
       COUNT(*)                                                  AS jumlah_refresh,
       AVG(DATEDIFF(HOUR, CreationTime, Expiration))             AS rata2_masa_berlaku_jam,
       SUM(CASE WHEN ConsumedTime IS NOT NULL THEN 1 ELSE 0 END) AS sudah_dipakai
FROM dbo.PersistedGrants WITH (NOLOCK)
WHERE Type = 'refresh_token'
  AND CreationTime >= @dari_utc
  AND CreationTime <  @sampai_utc;
```

**A.5 Apakah lonjakan refresh HCIS Android berulang (per hari)**

```sql
DECLARE @client nvarchar(200) = '2aadfe88-6125-4b24-b695-b259828bba3a',
        @dari   datetime2     = DATEADD(DAY, -30, SYSUTCDATETIME());

WITH per_menit AS (
    SELECT DATEADD(MINUTE, DATEDIFF(MINUTE, 0, CreationTime), 0) AS menit_utc,
           COUNT(*) AS jumlah
    FROM dbo.PersistedGrants WITH (NOLOCK)
    WHERE ClientId = @client AND Type = 'refresh_token' AND CreationTime >= @dari
    GROUP BY DATEADD(MINUTE, DATEDIFF(MINUTE, 0, CreationTime), 0)
)
SELECT CONVERT(varchar(10), DATEADD(HOUR, 7, menit_utc), 120) AS tanggal_wib,
       DATENAME(WEEKDAY, DATEADD(HOUR, 7, menit_utc))          AS hari,
       SUM(jumlah)                                              AS refresh_sehari,
       MAX(jumlah)                                              AS puncak_per_menit,
       SUM(CASE WHEN jumlah >= 2000 THEN 1 ELSE 0 END)          AS menit_di_atas_2000,
       CONVERT(varchar(5), DATEADD(HOUR, 7, MIN(CASE WHEN jumlah >= 2000 THEN menit_utc END)), 108) AS lonjakan_mulai_wib,
       CONVERT(varchar(5), DATEADD(HOUR, 7, MAX(CASE WHEN jumlah >= 2000 THEN menit_utc END)), 108) AS lonjakan_selesai_wib
FROM per_menit
GROUP BY CONVERT(varchar(10), DATEADD(HOUR, 7, menit_utc), 120),
         DATENAME(WEEKDAY, DATEADD(HOUR, 7, menit_utc))
ORDER BY tanggal_wib;
```

**A.6 Konfigurasi token per client**

```sql
SELECT ClientId, ClientName,
       CASE AccessTokenType WHEN 0 THEN 'JWT' WHEN 1 THEN 'Reference' END            AS jenis_access_token,
       AccessTokenLifetime / 60                                                     AS access_token_menit,
       CASE RefreshTokenUsage WHEN 0 THEN 'ReUse' WHEN 1 THEN 'OneTimeOnly' END     AS refresh_token_usage,
       CASE RefreshTokenExpiration WHEN 0 THEN 'Sliding' WHEN 1 THEN 'Absolute' END AS refresh_token_expiration,
       SlidingRefreshTokenLifetime / 86400                                          AS sliding_hari,
       AbsoluteRefreshTokenLifetime / 86400                                         AS absolute_hari
FROM dbo.Clients
WHERE ClientId IN (
    'fa84e8f6-01b5-4e5f-8c50-d212d0b19db1',  -- BIM
    'b11c2ffc-458f-4410-8805-0b1b0754bdfb',  -- PSS Car Status Board
    'a7dd2ada-679d-4beb-b5da-71b408e2b29c',  -- ERA Agent App AWO
    'aa45328d-5543-4dc9-9765-d3d92b9b4ff8',  -- ATHENA VVIP
    'ca54c25b-bc0c-4b1c-847c-f12067334a02',  -- TSO GateToGateBP
    '3a17426c-4615-4e49-a411-b735702017fc',  -- Astranet (pembanding normal)
    '2aadfe88-6125-4b24-b695-b259828bba3a',  -- HCIS Mobile Android (database B)
    'eb041e18-8ae5-412b-8306-17a7a7c2082a'   -- HCIS Mobile IOS (database B)
);
```
