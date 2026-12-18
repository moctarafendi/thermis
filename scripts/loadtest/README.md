# Load test Thermis dengan k6

Tujuan: mencari **bottleneck** — di beban berapa tiap endpoint mulai melambat/gagal, dan komponen mana
(gateway, Hydra, login app, API, Postgres) yang jenuh lebih dulu.

| File | Isi |
|---|---|
| `thermis.k6.js` | Script k6: 4 skenario, beban dinaikkan bertahap, ringkasan per step & per hop |
| `admin-api.k6.js` | Script k6 untuk API admin (`/api/applications`, `/api/identity-providers`, `/api/email-domains`) |
| `admin-session.mts` | Membuat akun + session SUPER_ADMIN untuk load test API admin |
| `monitor.ps1` | Mencatat CPU/RAM/thread per service + koneksi TCP ke CSV selama tes (Windows, stack lokal) |
| `monitor.sh` | Sama untuk server Linux: CPU/RAM per container Docker, CPU nginx, koneksi TCP (lihat [staging](#load-test-ke-staging-linux--nginx)) |
| `wsl/` | Stack Docker uji di WSL2 dan load test token cache gateway (lihat [Load test stack Docker di WSL2](#load-test-stack-docker-di-wsl2)) |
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

## Load test ke staging (Linux + Nginx)

Target: Thermis yang berjalan dengan Docker Compose (`infra/docker`) di server Linux, di belakang nginx
([infra/nginx/README-STAGING.md](../../infra/nginx/README-STAGING.md)), mis. `https://stg-thermis.astra.co.id`.

Sebelum mulai:

- **Minta izin tim infra/security pemilik server** dan sepakati jam tes. WAF/IDS bisa memblokir IP
  mesin k6, dan servernya mungkin dipakai aplikasi lain.
- **Hanya di staging, jangan di produksi.** `authorize`, `token`, `auth_code` dan `refresh` menulis ke
  database Hydra dan API.
- **Jalankan k6 dari mesin terpisah** di jaringan yang sama dengan server, misalnya VM Linux lain di
  datacenter/VNet yang sama. Kalau k6 jalan di server Thermis, k6 ikut memakai CPU. Kalau dari laptop
  lewat VPN atau internet, yang terukur adalah jaringannya.

### 1. Siapkan mesin k6

```bash
# Ubuntu/Debian
sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install -y k6
# RHEL/Rocky/Alma: sudo dnf install https://dl.k6.io/rpm/repo.rpm && sudo dnf install k6

git clone <repo> thermis && cd thermis/scripts/loadtest   # atau salin folder scripts/loadtest saja
ulimit -n 65535                                            # supaya k6 tidak kehabisan file descriptor
```

Kalau sertifikat staging diterbitkan CA internal, pasang CA itu di mesin k6
(`/usr/local/share/ca-certificates/` lalu `sudo update-ca-certificates`). Opsi `--insecure-skip-tls-verify`
hanya untuk darurat.

Pantau juga CPU mesin k6 (`top`). Di atas ±80%, k6 sendiri sudah jadi bottleneck dan hasilnya tidak
valid. Tambah core, atau bagi beban ke dua mesin dengan `-e SCALE=0.5` di masing-masing mesin.

### 2. Tentukan URL

| Env | Nilai di staging |
|---|---|
| `GATEWAY` | `https://stg-thermis.astra.co.id`: issuer tanpa path dan **tanpa** garis miring di akhir |
| `AUTH` | `https://stg-thermis.astra.co.id/auth`. Skenario `authorize` menolak redirect halaman login ke host selain host `AUTH` ("redirect ke host tak terduga"), jadi variabel ini wajib diisi |
| `API` | Biarkan default, atau tunnel (langkah 3). Tanpa tunnel, `setup` mencetak peringatan `health/ready` yang boleh diabaikan |
| `HYDRA_ADMIN` | Lewat tunnel (langkah 3) |

Endpoint OIDC dipasang di root domain ([stg-thermis.conf.template](../../infra/nginx/stg-thermis.conf.template)).
Pastikan issuer di server sama dengan nilai `GATEWAY`:

```bash
curl -s https://stg-thermis.astra.co.id/.well-known/openid-configuration | grep -o '"issuer":"[^"]*"'
```

Access log nginx staging (`/var/log/nginx/stg-thermis.access.log`) mencatat `rt=` (waktu total) dan
`urt=` (waktu di upstream) per request. Selisih keduanya adalah waktu yang dihabiskan di nginx dan TLS,
jadi bisa dipakai untuk membedakan "nginx yang lambat" dari "aplikasi yang lambat" selama tes.

### 3. Skenario yang bisa lewat nginx

| Skenario | Lewat nginx | Yang dibutuhkan |
|---|---|---|
| `discovery` | Ya | – |
| `token` | Ya | `CC_CLIENT_ID`/`CC_CLIENT_SECRET`: client khusus load test dengan grant `client_credentials` |
| `authorize` | Ya | `SPA_CLIENT_ID` + `SPA_REDIRECT_URI` yang terdaftar di client itu |
| `auth_code`, `refresh`, `resource` | Ya, ditambah tunnel | `HYDRA_ADMIN` (port 4445 hanya ada di network Docker) dan `CODE_CLIENT_ID`/`CODE_CLIENT_SECRET`/`CODE_REDIRECT_URI` |
| `health` | Tidak, hanya lewat tunnel | Port API 4000 tidak di-publish |

Hydra admin dan API sengaja tidak dibuka di nginx maupun di firewall. Jangan membukanya untuk keperluan
tes; pakai SSH tunnel:

```bash
# Di server Thermis: IP container di network Docker (berubah setiap container dibuat ulang)
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' thermis-hydra-1
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' thermis-api-1

# Di mesin k6, biarkan terbuka selama tes
ssh -N -L 4445:<IP hydra>:4445 -L 4000:<IP api>:4000 <user>@<server-thermis>
```

Lewat tunnel hanya lewat langkah menerima login/consent (diukur terpisah sebagai
`hop_admin_accept_login_consent`) dan `health`. Endpoint OIDC yang diuji tetap lewat nginx.

### 4. Siapkan server sebelum tes

- **Samakan setelan aplikasi dengan rencana produksi** di `infra/docker/.env`, lalu
  `docker compose up -d gateway`:
  - `GATEWAY_WORKERS`: default 1, artinya gateway hanya memakai 1 core.
  - `GATEWAY_TOKEN_CACHE`: `memory` atau `store`.
- **`worker_connections` nginx**: default Ubuntu 768, dan setiap request memakai satu koneksi ke client
  dan satu ke upstream. Naikkan di `/etc/nginx/nginx.conf`, lalu jalankan
  `sudo nginx -t && sudo systemctl reload nginx`:

  ```nginx
  worker_rlimit_nofile 65535;
  events { worker_connections 8192; }
  ```

- **`keepalive 16` per upstream**: kalau `tcp_timewait` di server terus naik, nginx membuka koneksi baru
  ke upstream untuk setiap request. Naikkan ke 64.
- **`proxy_read_timeout`**: 30 detik di lokasi OIDC dan 60 detik di lokasi lain. Request yang lebih lama
  dibalas 504 oleh nginx, bukan oleh aplikasi.
- **Rate limit per IP**: semua traffic k6 datang dari satu IP, dan nginx menimpa `X-Forwarded-For` dengan
  `$remote_addr`. Akibatnya `/login/local`, `/login/identify` dan API admin (300/menit) dibalas 429. Itu
  perilaku yang benar, bukan bottleneck. `thermis.k6.js` tidak memanggil endpoint-endpoint itu.

### 5. Menjalankan

```bash
# Terminal di server Thermis: monitor resource (Ctrl+C untuk berhenti)
bash scripts/loadtest/monitor.sh
# Terminal kedua di server: error nginx yang menandakan nginx sendiri jenuh
sudo tail -f /var/log/nginx/error.log | grep -E 'worker_connections|upstream timed out|too big header|connect\(\) failed'
```

```bash
# Mesin k6
cd scripts/loadtest
export GATEWAY=https://stg-thermis.astra.co.id
export AUTH=https://stg-thermis.astra.co.id/auth
export CC_CLIENT_ID=<client load test>
read -rs CC_CLIENT_SECRET && export CC_CLIENT_SECRET     # secret tidak masuk history shell
export SPA_CLIENT_ID=<client SPA> SPA_REDIRECT_URI=<redirect URI terdaftar>

k6 run -e PROFILE=smoke  -e SCENARIO=discovery,token,authorize thermis.k6.js   # pastikan semua hijau dulu
k6 run -e PROFILE=stress -e SCENARIO=token thermis.k6.js                       # satu skenario per run

# Dengan tunnel aktif (langkah 3)
export HYDRA_ADMIN=http://127.0.0.1:4445 API=http://127.0.0.1:4000
export CODE_CLIENT_ID=<client authorization_code + refresh_token> CODE_REDIRECT_URI=<redirect URI terdaftar>
read -rs CODE_CLIENT_SECRET && export CODE_CLIENT_SECRET
k6 run -e PROFILE=stress -e SCENARIO=refresh thermis.k6.js
```

Ringkasan tersimpan di `results/` mesin k6. Salin CSV monitor dari server
(`scp <user>@<server>:<repo>/scripts/loadtest/results/monitor-linux-*.csv .`) supaya jamnya bisa
dicocokkan dengan step k6.

### 6. Membaca hasil di staging

Cara membaca tabel per step sama dengan bagian [Membaca hasil](#membaca-hasil). Yang berbeda dari tes lokal:

- **Kolom CPU container di `monitor.sh` memakai skala `docker stats`**: 100 = 1 core penuh. Service
  Node.js (gateway, api, auth, portal) jenuh di sekitar 100, atau di 100 × `GATEWAY_WORKERS` untuk
  gateway. Hydra bisa memakai beberapa core.
- **nginx atau TLS jenuh** kalau `nginx_cpu_pct` mendekati 100 × jumlah worker nginx, atau kalau muncul
  `worker_connections are not enough` di error.log.
- **Overhead nginx + TLS**: kalau firewall mengizinkan mesin k6 mengakses port 4444 server (port ini
  di-publish oleh compose), jalankan `-e SCENARIO=token -e GATEWAY=http://<IP server>:4444` dan
  bandingkan p95-nya dengan run lewat nginx. Cara ini hanya berlaku untuk `discovery` dan `token`,
  karena `authorize` selalu diarahkan Hydra ke host issuer.
- **Postgres** berjalan di server lain (`POSTGRES_HOST`), jadi tidak tercatat di `monitor.sh`. Lihat
  metrik server database itu, dan jumlah koneksi aktif di `pg_stat_activity` selama tes.

### 7. API admin dan SAML di staging

- **`admin-api.k6.js`**: pakai `-e API=https://stg-thermis.astra.co.id`. Request `/api/*` lewat nginx,
  lalu portal Next.js, lalu `api:4000`, jadi CPU portal ikut terukur.
  - Session harus dibuat di **database staging**. Jalankan `admin-session.mts` dari mesin yang punya
    akses ke database itu, dengan `.env` backend-api yang `DATABASE_URL`, `PORTAL_ORIGIN` dan
    `SESSION_COOKIE_NAME`-nya sama dengan staging.
  - `RATE_LIMIT_MAX` tidak diteruskan oleh `docker-compose.yml`. Untuk menaikkannya sementara, buat file
    override (jangan di-commit):

    ```yaml
    # infra/docker/docker-compose.loadtest.yml
    services:
      api:
        environment:
          RATE_LIMIT_MAX: "100000000"
    ```

    Jalankan `docker compose -f docker-compose.yml -f docker-compose.loadtest.yml up -d api`. Setelah tes,
    kembalikan dengan `docker compose up -d api` lalu hapus file itu.
- **`saml.k6.js`** butuh SP tiruan dan bridge dari `saml-stack.mts`, jadi saat ini hanya untuk stack lokal.

### 8. Bersihkan setelah selesai

- Tutup SSH tunnel. Kembalikan setelan nginx, `GATEWAY_WORKERS` dan override compose kalau hanya untuk
  tes.
- Hapus client khusus load test di portal (`CC_*`, `SPA_*`, `CODE_*`) kalau dibuat hanya untuk tes ini.
- Login flow dan token dari tes dibersihkan otomatis oleh `hydra-janitor` (sekali sehari, data yang lebih
  tua dari 24 jam).
- Session admin: jalankan SQL di bagian [Bersihkan setelah selesai](#bersihkan-setelah-selesai) API admin
  pada database staging.

## Load test stack Docker di WSL2

Untuk menguji stack `infra/docker` apa adanya (image produksi, hardening, Redis) di laptop Windows tanpa
Docker Desktop. Butuh WSL2 + Docker Engine, dan `C:\Users\<user>\.wslconfig` dengan `processors=4`
(atau lebih) dan `memory=8GB`. Semua skrip dijalankan **di dalam WSL** dari folder repo di `/mnt/c/...`:

| Skrip | Isi |
|---|---|
| `wsl/setup.sh` | Menyalin working tree (termasuk perubahan yang belum di-commit) ke `~/thermis-lt`, membuat `.env` uji (secret acak, Hydra `--dev` karena http lokal), Postgres di container, lalu build dan start. Stack di-pin ke CPU 0–1 (= satu server 2 vCPU); k6 memakai CPU 2–3 |
| `wsl/verify.sh` | Cek fungsional: hardening container, Hydra tanpa `--dev`, dan pencabutan token end to end (cabut sesi lewat API → gateway mode store menjawab `active: false` dalam ±1 detik) |
| `wsl/run.sh` | Satu run `stress` skenario `resource` per konfigurasi gateway, mis. `run.sh "memory-w1:memory:1 store-w1:store:1"` |
| `wsl/chaos.sh` | Redis di-pause lalu di-stop di tengah beban ±300 it/s; timeline per 10 detik |
| `wsl/analyze.py`, `wsl/analyze-chaos.py` | Ringkasan dari folder `results/cache-<STAMP>` |
| `wsl/stop.sh` | Menghentikan tes dan stack |

```bash
cd /mnt/c/<path>/ory
bash scripts/loadtest/wsl/setup.sh
bash scripts/loadtest/wsl/verify.sh
STAMP=coba bash scripts/loadtest/wsl/run.sh "memory-w1:memory:1 store-w1:store:1"   # ±8 menit per konfigurasi
python3 scripts/loadtest/wsl/analyze.py scripts/loadtest/results/cache-coba
bash scripts/loadtest/wsl/chaos.sh
bash scripts/loadtest/wsl/stop.sh
```

Catatan WSL:
- **k6 jalan di dalam WSL** (container `grafana/k6`, network host), bukan di Windows. Dari Windows, port
  Docker di WSL tidak terjangkau dengan stabil walaupun `networkingMode=mirrored`; memperbaikinya butuh
  aturan firewall Hyper-V (admin).
- **Build memakai network host WSL** (`build.network: host` di `docker-compose.loadtest.yml`). Lewat VPN
  kantor, network bridge Docker (MTU 1500) bisa membuat unduhan paket npm macet tanpa error.
- **`setup.sh` mengembalikan line ending (LF) dan mode file sesuai repo.** Checkout Windows memakai CRLF
  dan di `/mnt/c` semua file tampak executable; keduanya mengubah cache key Docker, sehingga semua image
  di-build ulang dari nol.

## Hasil: token cache gateway, memory vs store (Desember 2026)

> Diuji pertama kali sebelum docker-compose beralih ke Redis 8.2, dengan server store versi sebelumnya
> (protokol dan perintah yang dipakai gateway sama). Diulang dengan Redis 8.2 pada 17 Desember 2026
> (`memory-w1` dan `store-w1` saja): `memory` 875 it/s, `store` ≥1.275 it/s (semua step lolos, p95
> 8,1 ms, 12 dropped, CPU Hydra 1–4%), 0 error. `store-w4` juga diulang: ≥1.275 it/s (semua step lolos,
> p95 7,3 ms, 0 dropped). Angkanya sama dengan tabel di bawah. Uji gangguan diulang 7 kali (lihat di
> bawah); hasilnya mengoreksi angka latensi dari run pertama.

Dasar keputusan desain token cache di `tools/oidc-gateway` (lihat `docs/architecture.md`, bagian OIDC
gateway). Diuji di laptop dengan WSL2 dan Docker Engine:
- stack (Postgres, Hydra, API, gateway, Redis) di-pin ke **2 vCPU**, setara satu VM D2s v5;
- k6 berjalan sebagai container di 2 CPU lain;
- skenario `resource`, profil `stress`, `SCALE=3` (60 → 1.200 iterasi/detik; 1 iterasi = introspect +
  userinfo), pool 200 token.

| Konfigurasi | Sebelum perbaikan | Sesudah (Opsi B) |
|---|---|---|
| `memory`, 1 worker | 874 it/s | 873 it/s (tidak berubah) |
| `store` (Redis), 1 worker | 588 it/s, lalu runtuh: breaker terbuka karena timeout palsu dan Hydra kebanjiran | **≥1.275 it/s** (semua step lolos), 0 dropped, CPU Hydra ±1% |
| `store`, 4 worker | 437 it/s, lalu runtuh | **≥1.273 it/s** |

Kapasitas = step terakhir dengan p95 < 100 ms dan aktual ≥95% dari target. Tidak ada error HTTP di
semua run.

**Uji gangguan** (`chaos.sh`: `store`, ±300 it/s = 600 req/s; Redis di-`docker pause` 30 detik mulai
t=90 s, lalu di-`docker stop` 30 detik mulai t=180 s). Diulang 7 kali pada 17 Desember 2026: 4 kali dengan
Redis 8.2.13 dan, sebagai pembanding, 3 kali dengan Valkey 8.1.13 (store sebelum Redis; kode, beban dan
pin CPU sama). Yang konsisten di ketujuh run:
- **0 error** dari ±1,4 juta request (±201 ribu per run).
- Breaker terbuka 0,4–0,6 detik setelah pause, dan 0,4–0,6 detik setelah stop.
- Di luar 2–5 detik pertama gangguan, p95 per detik kembali ≤ ±10 ms walaupun store masih mati.

Yang **tidak** konsisten: lonjakan latensi sesaat, 2–5 detik, bersamaan dengan CPU Hydra naik ke ±50%
(request yang tidak menemukan entri di cache diteruskan ke Hydra sekaligus).

| Store | Run | Request >100 ms saat pause | Request >100 ms saat stop | p95 terburuk per 10 dtk | Request terlama |
|---|---|---|---|---|---|
| Redis 8.2 | 1 | 518 | 0 | 288 ms | 1,2 dtk |
| Redis 8.2 | 2 | 697 | 1.334 | 613 ms | 2,75 dtk |
| Redis 8.2 | 3 | 55 | 0 | 12 ms | 290 ms |
| Redis 8.2 | 4 | 29 | 415 | 172 ms | 773 ms |
| Valkey 8.1 | 1 | 891 | 11 | 884 ms | 2,28 dtk |
| Valkey 8.1 | 2 | 54 | 0 | 14 ms | 298 ms |
| Valkey 8.1 | 3 | 43 | 4 | 18 ms | 270 ms |

Semua kolom dihitung atas 30 detik gangguan (t=90–120 dan t=180–210), ±18.000 request per jendela.
Kesimpulan:
- Lonjakan saat **pause** terjadi dengan kedua store (2 dari 4 run Redis, 1 dari 3 run Valkey): ini
  perilaku gateway atau lingkungan uji 2 vCPU, bukan efek Redis 8.2.
- Lonjakan besar saat **stop** hanya terlihat dengan Redis (2 dari 4 run, sekali baru 6 detik setelah
  breaker terbuka); Valkey paling banyak 11 request >100 ms. Sampelnya terlalu kecil untuk menyimpulkan
  perbedaan store.
- Run pertama (11 Desember, sebelum Redis 8.2) mencatat p95 per 10 detik ≤ 10,4 ms; itu satu run yang
  kebetulan tanpa lonjakan, bukan batas atas.

Sebelum perbaikan, p95 di 10 detik pertama gangguan mencapai 1,2–1,7 detik **di seluruh jendela**, dan
breaker baru terbuka setelah 7–9 detik.

**Penyebab lonjakan tersebut, dan perbaikannya (18 Desember 2026).** Metrik gateway yang diambil ±5 kali
per detik selama uji gangguan menunjukkan: begitu Redis tidak bisa dipakai, 330–510 cache miss terjadi
dalam 1–2 detik (semua token aktif × introspect/userinfo), karena memori gateway hanya menyimpan jawaban
1 detik di depan Redis. Semuanya diteruskan ke Hydra, CPU stack naik ke 183–190% dari 200% (Hydra dan
Postgres), delay event loop gateway naik ke 94–395 ms, dan jawaban penggantinya habis serentak lagi 5 detik
kemudian. Perbaikan di `tools/oidc-gateway/src/token-cache.mjs`: memori menyimpan jawaban sampai
`TOKEN_CACHE_SECONDS` sebagai cadangan, yang dipakai hanya saat Redis tidak bisa menjawab, dengan batas
umur acak 50–100% dari `TOKEN_CACHE_SECONDS` (lihat `docs/architecture.md`, bagian OIDC gateway).
Sesudahnya (3 run, Redis 8.2):

| Run | Request >100 ms saat pause / stop | p95 terburuk per 10 dtk | Request terlama | CPU stack puncak | Error |
|---|---|---|---|---|---|
| 1 | 30 / 0 | 6 ms | 144 ms | 69% | 0 |
| 2 | 31 / 2 | 10 ms | 105 ms | 94% | 1* |
| 3 | 35 / 0 | 6 ms | 104 ms | 80% | 0 |

Sisa ±30 request lambat adalah request di detik pertama yang menunggu timeout Redis (100 ms) sebelum
breaker terbuka. Kapasitas saat Redis sehat tidak turun: `store-w1` dua kali ≥1.275 it/s (semua step
lolos), p95 4,8 dan 4,1 ms, 0 dan 4 dropped.

\* `EOF` pada satu `POST /connect/introspect` di t=16 detik, saat Redis masih sehat dan beban masih naik
(cache cadangan tidak terlibat). Kemungkinan race koneksi keep-alive: server gateway memakai
`keepAliveTimeout` bawaan Node (5 detik). Satu kali dalam 16 run (±3,2 juta request); belum diselidiki.

Versi pertama perbaikan menghitung umur cadangan sejak gateway *bertanya* ke Hydra. Saat Hydra melambat,
jawaban tiba sudah setengah kedaluwarsa, sehingga miss bertambah dan Hydra makin lambat (satu dari tiga run
melonjak lagi, p95 sampai 3 detik). Umur kini dihitung sejak jawaban *tiba*.

**Pencabutan:** pencabutan sesi lewat portal membuat gateway menjawab `active: false` dalam 1,2 detik,
walaupun entri cache di Redis masih punya TTL ±299 detik. Token yang dicabut langsung di Hydra admin
API (tanpa lewat portal) masih dijawab dari cache sampai TTL habis; celah ini terdokumentasi.

Yang mengubah hasil:
- **Timeout yang sadar event loop:** sebelumnya CPU sibuk dikira Redis lambat.
- **Perintah yang lambat tidak memutus koneksi:** sebelumnya satu timeout menggagalkan ratusan perintah.
- **Breaker yang menilai 20 panggilan terakhir** dan langsung terbuka saat Redis tidak bisa dihubungi.
- **Cache lokal 5 detik** selama Redis dilewati.
- **TTL Redis 300 detik dengan penanda pencabutan.**

Catatan:
- Uji kapasitas: setiap konfigurasi dijalankan sekali per tanggal. memory-w1 pernah turun ke 587 it/s di
  satu run lalu kembali ke 873 di rerun, jadi variasi antar-run bisa besar di sekitar titik jenuh.
  Uji gangguan juga bervariasi antar-run (tabel di atas): ulangi beberapa kali sebelum menyimpulkan.
- Data mentah ada di `results/cache-20261211-*` dan `results/cache-20261217-*` (folder ini di-gitignore).
