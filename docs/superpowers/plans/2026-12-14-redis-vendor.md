# Redis 8.2.13 dari source di repo: rencana implementasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Image Redis untuk docker-compose dibangun dari source rilis resmi Redis 8.2.13 yang disimpan
di `infra/redis/source/`. Keaslian source itu bisa dibuktikan offline.

**Architecture:**
- Dua script bash di `scripts/vendor/`:
  - `redis-update.sh` mengunduh tarball resmi, mencocokkan SHA-256, lalu menulis `infra/redis/`.
  - `redis-verify.sh` mencocokkan isi `source/` dengan daftar checksum dan daftar file executable.
- `infra/docker/redis.Dockerfile` memverifikasi lalu mengompilasi source itu tanpa jaringan.
  docker-compose mem-build service `redis` dari Dockerfile itu.

**Tech Stack:** bash, coreutils (`sha256sum`, `tar`, `curl`), git, Docker BuildKit, Alpine 3.22, GNU make/gcc.

**Spec:** `docs/superpowers/specs/2026-12-14-redis-vendor-design.md`

## Global Constraints

**Sumber dan lokasi**
- Sumber: `https://download.redis.io/releases/redis-8.2.13.tar.gz`, SHA-256
  `34b9e449ed87a2ff452ad703a52823248a2b5d14c4652d401d99a71e5f42dacf` (dari `github.com/redis/redis-hashes`).
- `infra/redis/source/` berisi isi tarball apa adanya (tanpa folder `redis-8.2.13/`) dan tidak
  pernah diubah tangan. File lain di `infra/redis/`: `README.md`, `redis.lock`, `redis.sha256sums`,
  `redis.executables`.
- `.gitattributes`: `infra/redis/source/** -text`. Baris ini diletakkan **setelah** `*.sh text eol=lf`,
  supaya aturannya menang.

**Bit executable**
- Tepat 46 file di tarball punya bit executable (antara lain `deps/jemalloc/configure` dan
  `src/mkreleasehdr.sh`), dan bit itu wajib tercatat sebagai `100755` di index git.
- Repo ini memakai `core.filemode=false` di Windows, jadi bit itu harus dipasang lewat
  `git update-index --chmod=+x`, bukan bergantung pada filesystem.

**Build**
- Tanpa modul dan tanpa TLS: `BUILD_WITH_MODULES` tidak diset, `BUILD_TLS=no`.
- Hasilnya hanya `redis-server` dan `redis-cli`. `MODULE LIST` hanya berisi `vectorset`.
- Kompilasi berjalan tanpa jaringan (`RUN --network=none`). Jaringan hanya dipakai untuk image dasar
  dan `apk add`.

**Runtime** (sama dengan sekarang)
- user `redis` uid 999 gid 1000, read-only, `cap_drop: [ALL]`, `--save "" --appendonly no`,
  `--maxmemory-policy volatile-ttl`, password wajib (`REDIS_PASSWORD`).

**Konfigurasi dan aturan repo**
- Image dasar bisa diganti lewat build-arg `BASE_IMAGE` (default `alpine:3.22`). Di `.env` namanya
  `REDIS_BASE_IMAGE`, untuk mirror Harbor.
- `infra/docker/.env.example` dan docker-compose harus tetap cocok 1:1. Variabel baru wajib punya
  baris dan keterangan.
- Tidak ada pengecualian dari pencarian editor atau pemindaian. Gitleaks tetap bersih tanpa
  pengecualian baru.
- Aturan repo: commit hanya setelah pemilik repo bilang "commit". Langkah "Commit" di setiap task
  berarti: siapkan, tunjukkan, lalu tunggu.

## Review Focus

1. **Bit executable hilang saat source di-commit dari Windows.** `redis-verify.sh` di checkout git
   harus menolaknya. Test di Task 1: `test_mode_lost_in_index`.
2. **Download gagal atau terpotong saat upgrade.** `infra/redis/` lama tetap utuh dan script keluar
   dengan error. Test di Task 1: `test_download_failure_keeps_tree`.
3. **Checkout Windows dengan `core.autocrlf=true`.** Verify tetap lolos di working copy Windows.
   Pemeriksaan di Task 2, langkah 7.
4. **Build dari working copy tanpa bit executable** (misalnya konteks build dari Windows). Dockerfile
   tetap berhasil karena memasang bit dari `redis.executables`. Pemeriksaan di Task 3, langkah 5.
5. **Perilaku Redis berubah karena build sendiri.** PING tanpa password harus ditolak (`NOAUTH`), dan
   `maxmemory-policy` tetap `volatile-ttl`. Pemeriksaan di Task 3, langkah 4.

---

### Task 1: Script update dan verify, dengan test

**Files:**
- Create: `scripts/vendor/redis-update.sh`, `scripts/vendor/redis-verify.sh`
- Test: `scripts/vendor/redis-vendor.test.sh`

**Interfaces:**
- Produces:
  - `scripts/vendor/redis-update.sh <version> <sha256>`
    - Env: `REDIS_DOWNLOAD_BASE` (default `https://download.redis.io/releases`) dan
      `REDIS_VENDOR_DIR` (default `<repo>/infra/redis`).
    - Mengunduh `$REDIS_DOWNLOAD_BASE/redis-<version>.tar.gz` dan menolak kalau SHA-256 berbeda.
    - Mengekstrak ke folder sementara; folder puncak harus `redis-<version>/`.
    - Baru setelah semua lolos, menukar `$REDIS_VENDOR_DIR/source` dan menulis:
      - `redis.lock`: baris `version=`, `url=`, `sha256=`, `date=` (YYYY-MM-DD UTC);
      - `redis.sha256sums`: format keluaran `sha256sum`, path relatif terhadap `source/`, diurutkan
        dengan `LC_ALL=C`;
      - `redis.executables`: path relatif file executable di tarball, diurutkan.
    - Di dalam repo git: menjalankan `git add -A source` + `git update-index --chmod=+x` untuk setiap
      file di `redis.executables`.
    - Kode keluar 0 kalau sukses, selain 0 kalau gagal. Kalau gagal, `$REDIS_VENDOR_DIR` lama tidak
      berubah.
  - `scripts/vendor/redis-verify.sh`
    - Env: `REDIS_VENDOR_DIR` (sama seperti di atas).
    - Keluaran: `OK: <n> files match redis-<version>` dengan kode 0. Kalau gagal, satu baris per
      masalah dengan awalan `changed:`, `missing:`, `extra:`, atau `mode:`, lalu kode 1.
    - Pemeriksaan `mode:` lewat `git ls-files -s` hanya dijalankan kalau berada di dalam repo git.
      Di luar git (misalnya di dalam build Docker) dilewati dengan pesan `mode check skipped (no git)`.

- [ ] **Step 1: Tulis test yang gagal: `scripts/vendor/redis-vendor.test.sh`.**
  - Persiapan:
    - Test membuat tarball palsu `redis-9.9.9.tar.gz` di folder sementara, berisi tiga file:
      - `redis-9.9.9/README` (644)
      - `redis-9.9.9/deps/configure` (755)
      - `redis-9.9.9/src/a.c` (644)
    - Tarball disajikan lewat `REDIS_DOWNLOAD_BASE=file://<tmp>`.
    - Setiap kasus memakai repo git sementara (`git init`, `core.filemode=false`) dengan
      `REDIS_VENDOR_DIR=<repo>/infra/redis`.
  - Kasus yang diuji:
    - `test_update_and_verify`: update dengan hash yang benar menghasilkan kode 0.
      - `source/deps/configure` ada.
      - `redis.lock` berisi `version=9.9.9`.
      - `redis.executables` tepat berisi `deps/configure`.
      - `git ls-files -s` menunjukkan `100755` untuk `deps/configure`.
      - verify mencetak `OK: 3 files match redis-9.9.9`.
    - `test_wrong_hash_keeps_tree`: update kedua dengan hash salah menghasilkan kode selain 0, dan
      `redis.lock` serta `source/` sama persis dengan sebelumnya.
    - `test_download_failure_keeps_tree`: versi yang tarball-nya tidak ada menghasilkan kode selain 0,
      dan tree tidak berubah.
    - `test_changed_byte`: satu byte diubah di `source/src/a.c`, lalu verify menghasilkan kode 1 dan
      mencetak `changed: src/a.c`.
    - `test_extra_and_missing`: file `source/x` ditambahkan dan `source/README` dihapus, lalu verify
      mencetak `extra: x` dan `missing: README`.
    - `test_mode_lost_in_index`: setelah `git update-index --chmod=-x source/deps/configure`, verify
      menghasilkan kode 1 dan mencetak `mode: deps/configure`.
  - Test mencetak `PASS <nama>` atau `FAIL <nama>` per kasus, lalu `Result: <n> passed, <m> failed`.
    Kode keluarnya selain 0 kalau ada yang gagal.

- [ ] **Step 2: Jalankan dan pastikan gagal.**
  Run: `bash scripts/vendor/redis-vendor.test.sh`
  Expected: semua kasus `FAIL` (script belum ada), kode keluar 1.

- [ ] **Step 3: Implementasi `scripts/vendor/redis-update.sh` sesuai Interfaces.**
  - Pakai `set -euo pipefail` dan folder sementara dari `mktemp -d` dengan `trap` untuk dibersihkan.
  - Hash diperiksa sebelum mengekstrak.
  - Tukar folder dengan `mv` atomik: `source.new` jadi `source`, lalu hapus yang lama.
  - Daftar executable diambil dengan `find . -type f -perm -u+x` di hasil ekstrak Linux. Jangan diambil
    dari `/mnt/c`, karena di sana semua file tampak executable.

- [ ] **Step 4: Implementasi `scripts/vendor/redis-verify.sh` sesuai Interfaces.**
  - Bandingkan daftar file (`find -type f`, `LC_ALL=C sort`) dengan kolom path di `redis.sha256sums`
    untuk menemukan `extra:` dan `missing:`.
  - Pakai `sha256sum -c --quiet` untuk menemukan `changed:`.
  - Bit executable diperiksa terhadap `redis.executables`: harus `100755` kalau tercantum, `100644`
    kalau tidak.

- [ ] **Step 5: Jalankan test dan pastikan lolos.**
  Run: `bash scripts/vendor/redis-vendor.test.sh` (di Git Bash dan di WSL)
  Expected: `Result: 6 passed, 0 failed`, kode keluar 0.

- [ ] **Step 6: Commit** (setelah pemilik repo bilang "commit").
  ```bash
  git add scripts/vendor/
  git commit -m "Script update dan verify untuk source Redis di infra/redis"
  ```

### Task 2: Import Redis 8.2.13 ke `infra/redis/`

**Files:**
- Modify: `.gitattributes` (tambah baris terakhir)
- Create: `infra/redis/source/**` (isi tarball), `infra/redis/redis.lock`, `infra/redis/redis.sha256sums`,
  `infra/redis/redis.executables`, `infra/redis/README.md`

**Interfaces:**
- Consumes: `redis-update.sh`, `redis-verify.sh` (Task 1).
- Produces: `infra/redis/` lengkap, untuk Task 3 dan 4.

- [ ] **Step 1: Tambahkan aturan `.gitattributes` *sebelum* import.**
  Tambahkan sebagai baris terakhir, dengan komentar satu baris:
  `infra/redis/source/** -text` (source Redis disimpan byte demi byte; tanpa konversi line ending).

- [ ] **Step 2: Jalankan import.**
  Run: `bash scripts/vendor/redis-update.sh 8.2.13 34b9e449ed87a2ff452ad703a52823248a2b5d14c4652d401d99a71e5f42dacf`
  Expected: kode 0, `infra/redis/redis.lock` berisi `version=8.2.13`, dan `redis.executables` berisi
  46 baris.

- [ ] **Step 3: Verifikasi.**
  - `bash scripts/vendor/redis-verify.sh` menghasilkan `OK: 1704 files match redis-8.2.13`.
  - `git ls-files -s infra/redis/source | grep -c ^100755` menghasilkan `46`.

- [ ] **Step 4: Tulis `infra/redis/README.md`.** Isinya:
  - kenapa source disimpan di sini (image bisa dibangun ulang tanpa sumber luar; image disimpan di
    Harbor);
  - lisensi Redis 8 (RSALv2 / SSPLv1 / AGPLv3, lihat `source/LICENSE.txt`) dan catatan bahwa legal
    kantor perlu tahu;
  - aturan "jangan ubah `source/` dengan tangan";
  - cara upgrade: hash diambil dari `github.com/redis/redis-hashes`, lalu `redis-update.sh <versi> <hash>`;
  - cara verifikasi.

- [ ] **Step 5: Secret scanning.**
  Run (WSL): `docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 dir /repo/infra/redis --redact --no-banner`
  Expected: `no leaks found`. Kalau ada temuan palsu: tambahkan pengecualian per file dan per aturan di
  `.gitleaks.toml` (bukan per folder), lalu laporkan.

- [ ] **Step 6: Commit** (setelah pemilik repo bilang "commit").
  ```bash
  git add .gitattributes infra/redis
  git commit -m "Source resmi Redis 8.2.13 di infra/redis (byte demi byte, dengan checksum)"
  ```

- [ ] **Step 7: Cek checkout Windows (Review Focus 3).**
  - Setelah commit di Step 6, di Git Bash Windows (`core.autocrlf=true`), clone ke folder sementara:
    `git clone -q --no-hardlinks . "$TMP/redis-crlf-check"`.
  - Di clone itu jalankan `bash scripts/vendor/redis-verify.sh`.
  - Expected: `OK: 1704 files match redis-8.2.13`, tanpa baris `changed:`.
  - Hapus clone sementara itu.

### Task 3: Dockerfile Redis dan service compose

**Files:**
- Create: `infra/docker/redis.Dockerfile`
- Modify: `infra/docker/docker-compose.yml` (service `redis`), `infra/docker/.env.example` (bagian 11)

**Interfaces:**
- Consumes: `infra/redis/*` (Task 2), `scripts/vendor/redis-verify.sh` (Task 1).
- Produces: image `thermis-redis:local` (perintah `redis-server`, dengan `redis-cli`, user `redis`
  999:1000, entrypoint `tini`).

- [ ] **Step 1: Tulis `infra/docker/redis.Dockerfile`.** Header-nya `# syntax=docker/dockerfile:1`.
  - `ARG BASE_IMAGE=alpine:3.22`.
  - **Stage `build`:**
    - `FROM ${BASE_IMAGE}`, lalu `apk add --no-cache build-base linux-headers bash`.
    - `COPY infra/redis /build/redis` dan `COPY scripts/vendor/redis-verify.sh /build/`.
    - `RUN --network=none` menjalankan, berurutan:
      - verify (`REDIS_VENDOR_DIR=/build/redis`);
      - `xargs chmod +x` dari `redis.executables`;
      - `make -C /build/redis/source -j"$(nproc)" BUILD_TLS=no`.
  - **Stage runtime:**
    - `FROM ${BASE_IMAGE}`, lalu `apk add --no-cache tini`.
    - Grup `redis` gid 1000 dan user `redis` uid 999 (system, tanpa home).
    - Salin `redis-server` dan `redis-cli` dari `/build/redis/source/src/` ke `/usr/local/bin/`.
    - `WORKDIR /data` dimiliki `redis`, `USER redis`, `ENTRYPOINT ["/sbin/tini","--"]`,
      `CMD ["redis-server"]`.

- [ ] **Step 2: Ubah service `redis` di compose.**
  - Ganti `image: redis:8.2.13-alpine` dengan:
    ```yaml
    build:
      context: ../..
      dockerfile: infra/docker/redis.Dockerfile
      args:
        <<: *build-proxy
        BASE_IMAGE: ${REDIS_BASE_IMAGE:-alpine:3.22}
    image: thermis-redis:local
    ```
  - Baris `user: redis`, `command`, `healthcheck`, `profiles`, dan hardening tidak berubah.
  - Perbarui komentar di atas service: dibangun dari `infra/redis/source`, tanpa modul.
  - Di `.env.example` bagian 11, tambahkan:
    ```
    # Base image of the Redis build (Harbor mirror, e.g. harbor.example/library/alpine:3.22).
    #REDIS_BASE_IMAGE=alpine:3.22
    ```

- [ ] **Step 3: Build.**
  Run (WSL, `infra/docker`): `docker compose --profile redis build redis`
  Expected: sukses. Log stage `build` menampilkan `OK: 1704 files match redis-8.2.13`.

- [ ] **Step 4: Periksa image (Review Focus 5).**
  - `docker run --rm thermis-redis:local redis-server --version` berisi `v=8.2.13`.
  - `docker run --rm thermis-redis:local id -u` menghasilkan `999`.
  - Jalankan container dengan `redis-server --requirepass x --maxmemory 64mb --maxmemory-policy volatile-ttl --save "" --appendonly no`:
    - `redis-cli ping` tanpa password menghasilkan `NOAUTH`;
    - `REDISCLI_AUTH=x redis-cli MODULE LIST` hanya berisi `vectorset`;
    - `CONFIG GET maxmemory-policy` menghasilkan `volatile-ttl`.

- [ ] **Step 5: Bukti keaslian dan pengaman bit executable (Review Focus 4).**
  - Di salinan sementara repo:
    - Ubah satu byte di `infra/redis/source/src/server.c`, lalu build. Expected: gagal di stage
      `build` dengan `changed: src/server.c`.
    - Di salinan lain, `chmod -x` semua file di `source/`, lalu build. Expected: sukses.

- [ ] **Step 6: Pemeriksaan konsistensi.**
  Cek `.env.example` dan compose cocok 1:1. Gunakan pemeriksa `comm` yang sama seperti selama ini;
  satu-satunya variabel baru adalah `REDIS_BASE_IMAGE`.
  Expected: `missing: [] extra: []`.

- [ ] **Step 7: Commit** (setelah pemilik repo bilang "commit").
  ```bash
  git add infra/docker/redis.Dockerfile infra/docker/docker-compose.yml infra/docker/.env.example
  git commit -m "Redis dibangun dari infra/redis/source (tanpa modul, kompilasi offline)"
  ```

### Task 4: CI, stack uji WSL, dan dokumentasi

**Files:**
- Modify: `.github/workflows/ci.yml` (job `verify`), `scripts/loadtest/wsl/setup.sh`,
  `docs/security-checklist.md`, `infra/nginx/README-STAGING.md`, `docs/architecture.md`

**Interfaces:**
- Consumes: Task 1 sampai 3.

- [ ] **Step 1: CI.**
  - Di job `verify`, setelah `actions/checkout`, tambahkan langkah `Redis source` yang menjalankan
    `bash scripts/vendor/redis-vendor.test.sh && bash scripts/vendor/redis-verify.sh`.
  - Run: actionlint (`docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest -no-color .github/workflows/ci.yml`).
    Expected: tanpa temuan.

- [ ] **Step 2: Stack uji WSL.**
  - Di `setup.sh`: `$C build api auth portal gateway redis`.
  - Di override `docker-compose.loadtest.yml` yang di-generate, service `redis` mendapat
    `build: { network: host }`.

- [ ] **Step 3: Dokumentasi.**
  - `docs/security-checklist.md`: Redis dibangun dari source resmi yang diverifikasi checksum, tanpa
    modul, user `redis`.
  - `infra/nginx/README-STAGING.md`: langkah deploy `docker compose --profile redis build redis` kalau
    Redis dipakai.
  - `docs/architecture.md`: satu kalimat di bagian store, tentang asal image Redis.

- [ ] **Step 4: Uji ujung ke ujung.**
  Run: `bash scripts/loadtest/wsl/setup.sh && bash scripts/loadtest/wsl/verify.sh` (WSL)
  Expected: `Result: 30 passed, 0 failed`. `docker inspect thermis-redis-1` menunjukkan image
  `thermis-redis:local`.

- [ ] **Step 5: Gitleaks seluruh riwayat** (perintah job `secrets` di CI).
  Expected: `no leaks found`.

- [ ] **Step 6: Commit** (setelah pemilik repo bilang "commit").
  ```bash
  git add .github/workflows/ci.yml scripts/loadtest/wsl/setup.sh docs infra/nginx/README-STAGING.md
  git commit -m "CI memverifikasi source Redis; stack uji dan dokumen memakai Redis hasil build"
  ```
