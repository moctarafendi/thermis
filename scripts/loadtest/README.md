# Load test Thermis dengan k6

Tujuan: mencari **bottleneck** — di beban berapa tiap endpoint mulai melambat/gagal, dan komponen mana
(gateway, Hydra, login app, API, Postgres) yang jenuh lebih dulu.

| File | Isi |
|---|---|
| `thermis.k6.js` | Script k6: 4 skenario, beban dinaikkan bertahap, ringkasan per step & per hop |
| `admin-api.k6.js` | Script k6 untuk API admin (`/api/applications`, `/api/identity-providers`, `/api/email-domains`) |
| `admin-session.mts` | Membuat akun + session SUPER_ADMIN untuk load test API admin |
| `monitor.ps1` | Mencatat CPU/RAM/thread per service + koneksi TCP ke CSV selama tes |
| `results/` | Output ringkasan (`summary-*.json/.txt`) dan CSV monitor (di-gitignore) |

## Prasyarat

```powershell
winget install GrafanaLabs.k6     # buka terminal baru setelahnya
```

Stack jalan (lihat `SETUP-LOCAL.md` langkah 5): Hydra, `yarn dev:gateway`, `yarn dev:api`, `yarn dev:auth`.
Cek: `curl localhost:4444/.well-known/openid-configuration` dan `curl localhost:4000/health/ready`.

## Skenario

| Nama | Request | Jalur yang diuji | Butuh |
|---|---|---|---|
| `discovery` | GET discovery + JWKS | gateway → Hydra public | – |
| `health` | GET `:4000/health/ready` | API → Postgres + Hydra admin | – |
| `token` | POST `/connect/token` (client_credentials) + `/connect/introspect` | gateway → Hydra (verifikasi hash secret) → token hook API → Postgres (UPSERT statistik) | client WEB/M2M dengan grant `client_credentials` |
| `authorize` | GET `/connect/authorize` (PKCE) → halaman `/login` | gateway → Hydra (tulis login flow ke DB) → login app → Hydra admin + API `login-context` → Postgres | client terdaftar (SPA/WEB) + redirect URI-nya |
| `auth_code` | Login penuh: `/connect/authorize` (PKCE) → login & consent diterima lewat Hydra admin API → `POST /connect/token` (`authorization_code`) | gateway → Hydra (flow, token, ID token) → token hook API → Postgres | `SESSION_FILE` (aplikasi uji didaftarkan & dihapus otomatis) atau `CODE_CLIENT_ID`/`CODE_CLIENT_SECRET`; Hydra admin terjangkau |
| `refresh` | `POST /connect/token` (`refresh_token`) berulang; tiap VU login sekali lalu memakai refresh token terbarunya | gateway → Hydra (rotasi refresh token, tulis DB) → token hook API → Postgres | sama dengan `auth_code` |
| `resource` | `POST /connect/introspect` + `GET /connect/userinfo` dengan token yang sama berulang kali (setup login `TOKEN_POOL` kali) | gateway (`TOKEN_CACHE` off/memory/store) → Hydra admin introspect / Hydra public userinfo | sama dengan `auth_code` |

Di `auth_code`/`refresh`, langkah yang di produksi dikerjakan login app (menerima login dan consent
di Hydra admin API) dilakukan langsung oleh k6 dan diukur terpisah (`hop_admin_accept_login_consent`).
Hydra merotasi refresh token dan mencabut seluruh rantai bila token lama dipakai ulang, jadi setiap
VU memakai rantainya sendiri; rantai yang putus (mis. timeout) dihitung di `refresh_chain_lost` lalu
VU login ulang (`refresh_bootstrap_logins`). Admin API Hydra hanya boleh terjangkau di lingkungan uji.

Skenario tanpa kredensial dilewati otomatis. Redirect ke Azure/IdP luar **tidak pernah diikuti**.
`POST /login/local` dan `/login/identify` sengaja tidak dites: dibatasi rate limit per IP (20/15 menit,
30/5 menit), jadi dari satu PC hanya akan menghasilkan 429.

## Menjalankan

```powershell
# Terminal 1 — monitor resource (Ctrl+C untuk berhenti)
powershell -ExecutionPolicy Bypass -File scripts\loadtest\monitor.ps1

# Terminal 2 — load test
$env:CC_CLIENT_ID     = "<client_id app M2M>"
$env:CC_CLIENT_SECRET = "<secret>"
$env:SPA_CLIENT_ID    = "<client_id App A>"
$env:SPA_REDIRECT_URI = "http://localhost:5174/callback"
k6 run -e PROFILE=smoke  scripts/loadtest/thermis.k6.js   # 30 detik, cek semuanya hijau
k6 run -e PROFILE=stress scripts/loadtest/thermis.k6.js   # ±7 menit, cari titik jenuh
```

Contoh lain:

```powershell
k6 run -e PROFILE=stress -e SCENARIO=token scripts/loadtest/thermis.k6.js          # satu endpoint saja (paling jelas untuk bottleneck)
k6 run -e PROFILE=stress -e SCALE=2 -e ABORT_ON_FAIL=0 scripts/loadtest/thermis.k6.js
k6 run -e PROFILE=soak -e SOAK_DURATION=1h scripts/loadtest/thermis.k6.js          # cari memory leak / koneksi bocor
k6 run --out csv=scripts/loadtest/results/raw.csv -e PROFILE=stress scripts/loadtest/thermis.k6.js
```

### Variabel

| Env | Default | Arti |
|---|---|---|
| `PROFILE` | `stress` | `smoke` (30 dtk, 2%), `load` (60% selama 5 mnt), `stress` (10→25→50→75→100→150→200%, 1 mnt/step), `spike` (10%→200%→10%), `soak` (60% selama `SOAK_DURATION`) |
| `SCENARIO` | `all` | `discovery,health,token,authorize` (pisah koma) |
| `RPS_DISCOVERY` / `RPS_HEALTH` / `RPS_TOKEN` / `RPS_AUTHORIZE` | 200 / 50 / 80 / 40 | RPS iterasi pada 100% |
| `SCALE` | `1` | Pengali semua RPS |
| `MAX_VUS` | `400` | Batas VU per skenario |
| `ABORT_ON_FAIL` | `1` | Hentikan tes bila error > `MAX_ERROR_RATE` (default 5%) |
| `P95_MS` | `1000` | Threshold p95 per skenario |
| `INTROSPECT` | `1` | Ikut panggil `/connect/introspect` di skenario token |
| `RPS_AUTH_CODE` / `RPS_REFRESH` | 20 / 60 | RPS iterasi pada 100% untuk `auth_code` / `refresh` |
| `RPS_RESOURCE` / `TOKEN_POOL` | 200 / 50 | RPS iterasi `resource` pada 100% (1 iterasi = introspect + userinfo) / jumlah token user yang dipakai bergantian |
| `SESSION_FILE` | – | Output `admin-session.mts`; dipakai `auth_code`/`refresh` untuk mendaftarkan aplikasi uji sementara |
| `CODE_CLIENT_ID` / `CODE_CLIENT_SECRET` / `CODE_REDIRECT_URI` / `CODE_SCOPE` | – / – / `https://loadtest.thermis.test/callback` / `openid profile email offline_access` | Pakai client yang sudah ada alih-alih mendaftarkan aplikasi uji |
| `HYDRA_ADMIN` | `http://127.0.0.1:4445` | Hydra admin API (menerima login/consent di `auth_code`/`refresh`) |
| `REFRESH_MAX_VUS` | `100` | Batas VU skenario `refresh` (= batas login bootstrap); beban di atasnya muncul sebagai `dropped_iterations`, bukan badai login |
| `GATEWAY` / `API` / `AUTH` | `localhost:4444/4000/3001` | Base URL (bisa diarahkan ke staging) |
| `DEBUG` | – | `1` = cetak response yang gagal |

## Membaca hasil

Di akhir tes muncul tabel **per step**:

```
▶ token
  step   target   aktual/s      p95     p99   error
     1        8        8.1     55ms    70ms   0.00%
     2       20       20.0     60ms    90ms   0.00%
     3       40       31.2   1800ms  2500ms   0.00%   <- knee: aktual < target, p95 melonjak
```

- **Knee** = step pertama di mana p95 naik tajam, `aktual/s` < `target`, atau error naik. Kapasitas
  aman ≈ step sebelumnya.
- `dropped_iterations` > 0 = server tidak sanggup lagi menyelesaikan request sehingga k6 kehabisan VU.
- Tabel **per hop** memisahkan waktu gateway/Hydra dari login app/API.
- Cocokkan jam knee dengan CSV monitor: service yang CPU-nya mendekati **100 / jumlah core × 1 core**
  (Node.js single thread ≈ 16,7% di CPU 6 core) adalah bottleneck-nya. Postgres/Hydra bisa memakai
  banyak core. `tcp_time_wait` yang terus naik ke puluhan ribu = kehabisan port ephemeral Windows.

Kredensial diberikan lewat variabel environment (`$env:CC_CLIENT_SECRET = ...`), bukan file `.env`:
k6 tidak membaca `.env`, dan nilai environment tidak tampil di daftar proses maupun di output k6.
Pakai client khusus load test (dihapus setelahnya), jangan secret produksi.

Gateway: `GATEWAY_WORKERS=4 yarn dev:gateway` menjalankan 4 proses worker (satu proses Node mentok di
1 core). `monitor.ps1` menjumlahkan CPU worker ke kolom `gateway`.

Catatan:
- k6 dan service jalan di PC yang sama, jadi k6 ikut memakan CPU (lihat kolom `k6` di monitor).
  Angka absolut lebih rendah dari server sungguhan; yang dicari adalah **komponen mana yang jenuh dulu**.
- Mode `yarn dev` (tsx watch, tanpa build) lebih lambat dari build produksi. Untuk angka yang mendekati
  produksi: `yarn build` lalu jalankan `node dist/...`, atau stack Docker di `infra/docker`.
- Skenario `authorize` membuat satu baris login flow Hydra per iterasi dan `token` menambah token di
  DB Hydra. Jalankan di DB lokal/staging, bukan produksi.

## API admin (`admin-api.k6.js`)

Menguji endpoint management API yang dipakai portal. Semua request memakai session admin (cookie +
header `x-csrf-token` + `Origin`), sama seperti browser.

| Skenario | Request | Default RPS pada 100% |
|---|---|---|
| `app_read` | GET list aplikasi → detail (memanggil Hydra `getClient`) → history | 60 |
| `idp_read` | GET list identity provider → detail → list email domain | 60 |
| `domain_write` | POST → PUT → DELETE email domain (transaksi DB + audit) | 20 |
| `app_write` | POST aplikasi SPA (buat client Hydra) → PUT → DELETE | 4 |

### 1. Buat session admin (DB lokal/staging saja)

```powershell
cd apps/backend-api
npx tsx --env-file=.env ../../scripts/loadtest/admin-session.mts > ../../scripts/loadtest/results/admin-session.json
cd ../..
```

Script ini membuat (atau mengaktifkan lagi) akun `loadtest-admin@thermis.test` dengan role SUPER_ADMIN
dan satu session yang berlaku 8 jam. Ganti email dengan `$env:LOADTEST_ADMIN_EMAIL`.

### 2. Matikan rate limit, lalu jalankan

API membatasi 300 request/menit per IP (`RATE_LIMIT_MAX`). Satu PC pasti kena 429, jadi jalankan
instance terpisah dengan batas yang dinaikkan. Pakai build produksi supaya angkanya realistis:

```powershell
cd apps/backend-api; yarn build
$env:PORT=4100; $env:INTERNAL_PORT=4101; $env:RATE_LIMIT_MAX=100000000
node --env-file=.env dist/server.js          # terminal terpisah
```

```powershell
k6 run -e API=http://localhost:4100 -e PROFILE=smoke  scripts/loadtest/admin-api.k6.js   # cek semua hijau
k6 run -e API=http://localhost:4100 -e PROFILE=stress scripts/loadtest/admin-api.k6.js   # ±5 menit, cari titik jenuh
k6 run -e API=http://localhost:4100 -e PROFILE=steady -e LABEL=v2 scripts/loadtest/admin-api.k6.js
```

| Env | Default | Arti |
|---|---|---|
| `PROFILE` | `stress` | `smoke` (5%, 30 dtk), `steady` (25% selama 60 dtk, di bawah titik jenuh), `stress` (10→25→50→75→100→150→200%, 40 dtk/step) |
| `SCENARIO` | `all` | `app_read,idp_read,domain_write,app_write` (pisah koma) |
| `RPS_APP_READ` / `RPS_IDP_READ` / `RPS_DOMAIN_WRITE` / `RPS_APP_WRITE` | 60 / 60 / 20 / 4 | RPS iterasi pada 100% |
| `SCALE`, `MAX_VUS` | `1`, `300` | Pengali RPS, batas VU per skenario |
| `API` | `http://localhost:4000` | Base URL API |
| `SESSION_FILE` | `./results/admin-session.json` | Output `admin-session.mts` (relatif ke folder script) |
| `LABEL` | `admin` | Masuk ke nama file hasil `results/admin-<LABEL>-<PROFILE>-<waktu>.json/.txt` |

### Membandingkan dua versi kode (A/B)

1. Checkout versi lama ke worktree terpisah: `git worktree add ../thermis-old <commit>`, lalu
   `yarn install` dan `yarn build` di sana (atau salin `.env` dan `node_modules`).
2. Jalankan versi lama di port 4100, tes `-e LABEL=lama`, matikan. Ulangi untuk versi baru dengan `-e LABEL=baru`.
   Jalankan bergantian minimal 2× per versi, karena hasil satu run bisa bervariasi ±10%.
3. Bandingkan:
   - `PROFILE=steady`: p95, median, dan CPU per request. CPU per request = selisih `TotalProcessorTime`
     proses node sebelum/sesudah tes ÷ jumlah request.
   - `PROFILE=stress`: step knee dan error rate.

Data uji diberi awalan `LT ` (aplikasi) dan `lt-` (domain), dihapus di iterasi yang sama, dan sisanya
dibersihkan di `teardown`.

Catatan dari pengukuran pertama (refactor modul applications + identity providers, Desember 2026):
- Di bawah titik jenuh, versi refactor ±13% lebih hemat CPU per request.
- Saat kelebihan beban, bottleneck pindah ke pool koneksi DB: Prisma melempar `P2028` (transaksi gagal
  mendapat koneksi dalam 2 detik). `DATABASE_POOL_MAX=20` menghilangkan error tersebut. Pastikan
  pool × jumlah replika tetap di bawah `max_connections` Postgres.

### Bersihkan setelah selesai

```sql
DELETE FROM "AdminSession" WHERE "administratorId" IN (SELECT id FROM "Administrator" WHERE email = 'loadtest-admin@thermis.test');
UPDATE "Administrator" SET status = 'SUSPENDED' WHERE email = 'loadtest-admin@thermis.test';
```

Akun tidak dihapus agar jejak audit (aksi yang dicatat atas nama akun ini) tetap utuh. Menjalankan
`admin-session.mts` lagi akan mengaktifkannya kembali.

## Login SAML (`saml.k6.js`)

Login SAML lewat stack sungguhan: SP tiruan → gateway `/saml` → SAML bridge → Hydra → consent login app
→ bridge → SP tiruan. Login user diterima lewat Hydra admin API (seperti `auth_code`), karena
`/login/local` login app dibatasi per alamat IP.

Prasyarat: Hydra, login app, gateway dengan `SAML_BRIDGE_URL=http://127.0.0.1:4600`, API dengan
`SAML_BRIDGE_PUBLIC_URL=http://localhost:4444` dan `SAML_BRIDGE_JWKS_URI=http://127.0.0.1:4600/saml/jwks`.

```powershell
# Terminal 1: daftarkan aplikasi SAML uji, jalankan bridge + SP tiruan (dibersihkan otomatis di akhir)
cd apps/backend-api
npx tsx --env-file=.env ../../scripts/e2e/saml-stack.mts --serve 300

# Terminal 2
cd scripts/loadtest
k6 run -e RATES=5,10,20 -e STEP=30s saml.k6.js
```

Tanpa `--serve`, `saml-stack.mts` hanya menjalankan satu login lewat form login app (akun lokal
sungguhan) sebagai uji end-to-end, lalu membersihkan semuanya.

Hasil pertama (laptop, semua service + k6 di satu mesin, bridge dan SP tiruan dalam satu proses Node):
5 dan 10 login/detik p95 sekitar 220 ms tanpa error; 20 login/detik jenuh (p95 6 detik, SP tiruan
memutus koneksi). Hydra mengambil `/saml/jwks` bridge sekali lalu meng-cache-nya.
