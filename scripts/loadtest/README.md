# Load test Thermis dengan k6

Tujuan: mencari **bottleneck** — di beban berapa tiap endpoint mulai melambat/gagal, dan komponen mana
(gateway, Hydra, login app, API, Postgres) yang jenuh lebih dulu.

| File | Isi |
|---|---|
| `thermis.k6.js` | Script k6: 4 skenario, beban dinaikkan bertahap, ringkasan per step & per hop |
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

Catatan:
- k6 dan service jalan di PC yang sama, jadi k6 ikut memakan CPU (lihat kolom `k6` di monitor).
  Angka absolut lebih rendah dari server sungguhan; yang dicari adalah **komponen mana yang jenuh dulu**.
- Mode `yarn dev` (tsx watch, tanpa build) lebih lambat dari build produksi. Untuk angka yang mendekati
  produksi: `yarn build` lalu jalankan `node dist/...`, atau stack Docker di `infra/docker`.
- Skenario `authorize` membuat satu baris login flow Hydra per iterasi dan `token` menambah token di
  DB Hydra. Jalankan di DB lokal/staging, bukan produksi.
