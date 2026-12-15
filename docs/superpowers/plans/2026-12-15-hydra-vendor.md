# Hydra v26.2.0 dari source di repo: rencana implementasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Image Hydra untuk docker-compose, CI, dan stack uji WSL dibangun dari salinan Hydra v26.2.0
(source tag + library Go hasil `go mod vendor`) yang disimpan di `infra/hydra/source/`. Keaslian
salinan itu bisa dibuktikan offline, dan juga online terhadap GitHub dan server library Go.

**Architecture:**
- Logika pemeriksaan Redis dipindah ke script generik `scripts/vendor/vendor-verify.sh <nama>`.
  `redis-verify.sh` dan `hydra-verify.sh` menjadi pembungkus tipis.
- `hydra-update.sh` mengimpor arsip tag GitHub, memeriksa ID commit di header arsip, lalu menjalankan
  `go mod vendor` di container Go. Source dan library-nya dialirkan lewat tar stdin/stdout, tanpa
  bind mount.
- `infra/docker/hydra.Dockerfile` memverifikasi lalu mengompilasi tanpa jaringan. Ketiga service Hydra
  di compose memakai satu image hasil build.

**Tech Stack:** bash, coreutils, git (`git get-tar-commit-id`, `git archive` untuk tes), Docker
BuildKit, Go 1.26 (Alpine), CGO + SQLite, Alpine 3.22.

**Spec:** `docs/superpowers/specs/2026-12-15-hydra-vendor-design.md`

## Global Constraints

**Sumber dan lokasi**
- Sumber: `https://github.com/ory/hydra/archive/refs/tags/v26.2.0.tar.gz`. Folder teratas di dalam arsip
  adalah `hydra-26.2.0/`.
- Commit tag: `0b84568fffccf151dc5e6c7955fdfb738555bf4b` (tag annotated `861ec56b…`). Arsip harus
  membawa ID commit ini di header-nya.
- SHA-256 arsip saat diunduh 2026-12-15:
  `85aa8265eb6149d8bb70dd70867e27886e0d6d4d49fa9587b2bb53b3bb4a5607`. Nilai ini hanya dicatat sebagai
  informasi dan bukan syarat. GitHub tidak menjamin byte arsip tetap sama.
- `infra/hydra/source/` berisi isi arsip tanpa folder `hydra-26.2.0/`, ditambah `vendor/` hasil
  `go mod vendor`. Isinya tidak pernah diubah tangan.
- File di `infra/hydra/`:
  - `README.md`, `hydra.lock`, `hydra.sha256sums`, `hydra.executables` (baru);
  - `hydra.yml`, `hydra.env.example` (sudah ada, tidak disentuh).
- Ukuran yang diharapkan:
  - source 5.035 file, di antaranya 19 executable, tanpa symlink;
  - `vendor/` sekitar 6.185 file, tanpa executable dan tanpa symlink;
  - total sekitar 11.000 file, sekitar 128 MB.

**Git**
- `.gitattributes`, diletakkan **setelah** `*.sh text eol=lf`:
  - `infra/hydra/source/** -text eol=lf`
  - `infra/hydra/hydra.lock text eol=lf`
  - `infra/hydra/hydra.sha256sums text eol=lf`
  - `infra/hydra/hydra.executables text eol=lf`

  Bagian `eol=lf` wajib ada. `.gitattributes` bersarang di
  `vendor/github.com/pelletier/go-toml/v2/` (`* text=auto`) mengalahkan `-text`, dan tanpa `eol=lf`
  33 file di sana jadi CRLF saat checkout Windows. Sudah diuji: dengan `eol=lf` perbedaannya 0.
- `git add --force`, karena ada `.gitignore` bersarang. Bit executable dipasang lewat
  `git update-index --chmod` (`core.filemode=false`).
- Windows: `core.longpaths=true` wajib. Ada 8 file `oauth2/.snapshots/TestAuthCodeWithMockStrategy-…json`
  yang path-nya di laptop pengembang mencapai 276 karakter.
  - Pesan saat setelan belum aktif:
    `core.longpaths is off: run  git config core.longpaths true  (see infra/hydra/README.md)`.
  - Pesan ini dikeluarkan `hydra-update.sh`, `hydra-verify.sh`, dan `scripts/loadtest/wsl/setup.sh`.

**Build**
- `GO_IMAGE`: default satu tag patch tertentu `golang:1.26.<n>-alpine3.22`, dipilih di Task 1. Nilai
  yang sama dipakai `hydra-update.sh` dan dicatat di `hydra.lock` sebagai `go_image=`.
- `BASE_IMAGE` default `alpine:3.22`.
- Nama variabel `.env` untuk mirror Harbor: `HYDRA_GO_IMAGE` dan `HYDRA_BASE_IMAGE` (opsional, berupa
  baris komentar).
- Kompilasi memakai `RUN --network=none`, `GOTOOLCHAIN=local`, `GOFLAGS=-mod=vendor`, `CGO_ENABLED=1`,
  `-tags sqlite,sqlite_omit_load_extension`, `-trimpath`, dan ldflags
  `-s -w -extldflags=-static -X github.com/ory/hydra/v2/driver/config.Version=v<version> -X …config.Commit=<commit> -X …config.Date=<date>T00:00:00Z`.
  Nilai `<version>`, `<commit>`, dan `<date>` dibaca dari `hydra.lock`.
- Runtime sama dengan `oryd/hydra:v26.2.0`:
  - Alpine dengan `ca-certificates`;
  - user `nonroot` uid/gid 65532 dengan home `/home/nonroot`;
  - binary di `/usr/bin/hydra`;
  - `ENTRYPOINT ["hydra"]`, `CMD ["serve","all"]`;
  - `/bin/sh` tersedia, karena dipakai `hydra-janitor`.
- Proxy untuk `go mod vendor` (proxy wajib di kantor): variabel `GOPROXY GOSUMDB GONOSUMDB GOPRIVATE
  HTTP_PROXY HTTPS_PROXY NO_PROXY` diteruskan ke container hanya kalau diset. Default-nya
  `proxy.golang.org`.

**Deploy dan repo**
- Server membangun image sendiri: `docker compose build hydra`.
- `infra/docker/.env.example` dan compose harus tetap cocok 1:1.
- Gitleaks: satu allowlist `paths = ['''^infra/hydra/source/''']` dengan
  `targetRules = ["generic-api-key", "jwt", "private-key"]` (disetujui pemilik repo). Aturan lain dan
  folder lain tidak berubah.
- `redis-verify.sh` tidak berubah dari luar: argumen, pesan, dan exit code sama. Ke-13 tes Redis tetap
  hijau di Git Bash, WSL, dan Alpine.
- Commit hanya setelah pemilik repo bilang "commit". Langkah "Commit" berarti: siapkan, tunjukkan, lalu
  tunggu.

## Review Focus

1. **Checkout Windows dengan `core.autocrlf=true`.** `.gitattributes` bersarang di `vendor/` tidak boleh
   mengubah byte. Uji di Task 2, Step 5: simulasi `checkout-index`, lalu verify lolos dan 0 perbedaan.
2. **`docker compose up -d` di server baru tanpa image `thermis-hydra:local`.**
   - `hydra-migrate` dan `hydra-janitor` tidak boleh mencoba pull dari Docker Hub.
   - Image dibangun sekali, dan ketiga service jalan.
   - Uji di Task 3, Step 6.
3. **Arsip dari `git archive` membawa entri `pax_global_header`.** BusyBox `tar` di Alpine bisa
   mendaftarkannya sebagai entri, jadi cek "semua isi di bawah `hydra-<v>/`" harus mengabaikannya. Uji di
   Task 1: tes dijalankan di Alpine (Step 6).
4. **Proxy kantor.** Setelan proxy harus sampai ke `go mod vendor`, dan variabel yang tidak diset tidak
   boleh dikirim kosong. Uji di Task 1: `test_default_vendor_passes_proxy_env`.
5. **Source rusak atau kurang di server.** Kalau satu file `vendor/` hilang, build harus berhenti di
   verify (`missing:`), tidak sampai ke `go build`, dan tidak mengunduh apa pun. Uji di Task 3, Step 4.

---

### Task 1: Verify generik, script Hydra, dan tesnya

**Files:**
- Create: `scripts/vendor/vendor-verify.sh`, `scripts/vendor/vendor-lib.sh`, `scripts/vendor/hydra-update.sh`, `scripts/vendor/hydra-verify.sh`, `scripts/vendor/hydra-vendor.test.sh`
- Modify: `scripts/vendor/redis-verify.sh` (menjadi pembungkus), `infra/docker/redis.Dockerfile` (ikut COPY `vendor-verify.sh`)
- Test: `scripts/vendor/hydra-vendor.test.sh`, `scripts/vendor/redis-vendor.test.sh` (tidak diubah)

**Interfaces:**
- Produces:
  - `bash scripts/vendor/vendor-verify.sh <name> [--upstream]`
    - Folder dari `${<NAME>_VENDOR_DIR}` (`REDIS_VENDOR_DIR`, `HYDRA_VENDOR_DIR`), default
      `<repo>/infra/<name>`.
    - Membaca `<name>.lock`, `<name>.sha256sums`, `<name>.executables`, dan `source/`.
    - Prefix pesannya sama seperti `redis-verify.sh` sekarang: `changed: missing: extra: untracked:
      mode: upstream:`.
    - Baris ringkasan: `<name>-verify: N problem(s) in <dir>/source (<name>-<version>)`.
    - Kalau lolos: `OK: <n> files match <name>-<version>`, ditambah
      ` (checked against the official release)` untuk `--upstream`.
    - `--upstream` memanggil `<name>-update.sh` dengan argumen dari lock: redis `version sha256`,
      hydra `version commit`.
  - `vendor_require_longpaths <dir>` di `vendor-lib.sh`.
    - OS dibaca dari `${VENDOR_OS:-$(uname -s)}`.
    - Untuk `MINGW*|MSYS*|CYGWIN*`, kalau `git -C <dir> config --bool core.longpaths` bukan `true`,
      fungsi mencetak pesan `core.longpaths is off: …` dari Global Constraints ke stderr dan
      mengembalikan 1.
  - `bash scripts/vendor/hydra-update.sh <version> <commit>`
    - Env: `HYDRA_DOWNLOAD_BASE` (default `https://github.com/ory/hydra/archive/refs/tags`, URL
      `$base/v<version>.tar.gz`), `HYDRA_VENDOR_DIR`, `HYDRA_GO_IMAGE`, `HYDRA_DOCKER` (default
      `docker`), dan `HYDRA_GO_VENDOR`.
    - `HYDRA_GO_VENDOR` adalah celah tes: executable yang dipanggil dengan `<srcdir>` dan harus membuat
      `<srcdir>/vendor/`. Kalau diset, langkah Docker diganti.
    - `hydra.lock` berisi `version=`, `commit=`, `url=`, `archive_sha256=`, `go_image=`, dan `date=`
      (UTC, `YYYY-MM-DD`).
    - Kalau sukses, mencetak `hydra-update: hydra-<v> @ <commit 12 karakter> in <dir> (<n> files, <m> executable)`.
  - `bash scripts/vendor/hydra-verify.sh [--upstream]`: menjalankan `vendor_require_longpaths`, lalu
    `exec` ke `vendor-verify.sh hydra`.

- [ ] **Step 1: Pilih `GO_IMAGE`.** Ambil tag patch `golang:1.26.<n>-alpine3.22` terbaru di Docker Hub,
  lalu catat di ledger. Nilai ini menjadi default `HYDRA_GO_IMAGE` di `hydra-update.sh` dan `GO_IMAGE`
  di Task 3.

- [ ] **Step 2: Tulis `hydra-vendor.test.sh` (merah).**
  - Strukturnya sama dengan `redis-vendor.test.sh`: setiap kasus berjalan di repo git sementara
    (`core.filemode=false`, `core.autocrlf=false`), mencetak `PASS`/`FAIL` per kasus, lalu
    `Result: n passed, m failed`.
  - Rilis palsu dibuat dari repo git sementara dengan tag `v9.9.9`. Isinya `README` (644), `scripts/run.sh`
    (755), `main.go`, `go.mod`, dan `oryx/.gitignore` yang mengabaikan `gen.go` (yang ikut di-commit
    dengan `-f`).
  - Arsip dibuat dengan `git archive --format=tar.gz --prefix=hydra-9.9.9/ v9.9.9` lalu disajikan lewat
    `file://` (`cygpath -m` di Git Bash).
  - `HYDRA_GO_VENDOR` palsu menulis `vendor/modules.txt` dan `vendor/example.com/lib/lib.go`.

  Kasus dan assertion-nya:

  | Kasus | Yang diharapkan |
  |---|---|
  | `test_update_and_verify` | Exit 0. Lock berisi `version=9.9.9` dan `commit=<sha tag>`. `hydra.executables` = `scripts/run.sh`. Sums memakai format kanonik `"<64 hex>  <path>"` dan memuat `vendor/example.com/lib/lib.go` serta `oryx/gen.go`. Mode `scripts/run.sh` di index `100755`. Verify mencetak `OK: 8 files match hydra-9.9.9`. |
  | `test_wrong_commit_keeps_tree` | Commit lain ditolak (exit ≠ 0, stderr memuat `commit mismatch`). Tree dan lock lama tidak berubah. |
  | `test_archive_without_commit_id` | Arsip `tar czf` biasa (tanpa header commit) ditolak dengan `no commit id`. |
  | `test_download_failure_keeps_tree` | URL 404 → exit ≠ 0, tree lama utuh. |
  | `test_vendor_failure_keeps_tree` | `HYDRA_GO_VENDOR` exit 1 → exit ≠ 0, tree lama utuh. |
  | `test_changed_byte_in_vendor` | Satu byte `vendor/example.com/lib/lib.go` diubah → verify exit 1 dengan `changed: vendor/example.com/lib/lib.go`. |
  | `test_extra_in_vendor` | Ada file tambahan di `vendor/` → `extra: vendor/…`. |
  | `test_upstream_detects_coordinated_edit` | File dan sums sama-sama diubah → `--upstream` mencetak `upstream: README`. |
  | `test_longpaths_required_on_windows` | Dengan `VENDOR_OS=MINGW64_NT-10.0` dan `core.longpaths` belum diset, `hydra-verify.sh` exit 1 dan stderr memuat `git config core.longpaths true`. Setelah `git config core.longpaths true`, lolos. Dengan `VENDOR_OS=Linux`, lolos tanpa setelan itu. |
  | `test_default_vendor_passes_proxy_env` | Tanpa `HYDRA_GO_VENDOR`, dengan shim `docker` di PATH. Shim mencatat argumennya, membaca tar dari stdin, lalu mengeluarkan tar berisi `vendor/x.go`. Dengan `GOPROXY=https://goproxy.example` diset dan `HTTP_PROXY` tidak diset, argumen memuat `-e GOPROXY`, `-i`, dan `$HYDRA_GO_IMAGE`, tetapi tidak memuat `-e HTTP_PROXY`. `vendor/x.go` sampai di source. |

- [ ] **Step 3: Jalankan tes, pastikan merah.**
  Run: `bash scripts/vendor/hydra-vendor.test.sh`
  Expected: semua FAIL karena script belum ada, dan baris terakhir `Result: 0 passed, 10 failed`.

- [ ] **Step 4: Implementasi.**
  - **Pindahkan logika `redis-verify.sh`** ke `vendor-verify.sh <name>`. Variabel berganti sesuai
    `<name>`, pesan sama persis. `redis-verify.sh` menjadi `exec bash "$here/vendor-verify.sh" redis "$@"`.
    `redis.Dockerfile` ikut menyalin `vendor-verify.sh`.
  - **Bentuk `hydra-update.sh`** mengikuti `redis-update.sh`: tmp → cek → tulis → swap → stage → verify.
    Bedanya:
    - ID commit dibaca dengan `gzip -dc arsip | git get-tar-commit-id`, lalu dibandingkan dengan
      `<commit>`.
    - Cek layout mengabaikan entri `pax_global_header`.
    - Langkah vendor default:

      ```bash
      tar -C "$src" -cf - . | $HYDRA_DOCKER run --rm -i --network host <-e VAR untuk setiap variabel proxy yang diset> \
        -e GOTOOLCHAIN=local -e GOFLAGS=-modcacherw "$go_image" \
        sh -c 'mkdir /src && tar -x -C /src && cd /src && go mod vendor >&2 && tar -cf - vendor' \
        | tar -x -C "$src"
      ```

      `--network host` dipakai karena di WSL dengan VPN, jaringan bridge macet (MTU). Tidak ada bind
      mount, jadi tidak ada masalah `/tmp` milik dockerd maupun kepemilikan file.
    - `vendor_require_longpaths` dijalankan di awal `hydra-update.sh` dan `hydra-verify.sh`.

- [ ] **Step 5: Jalankan tes, pastikan hijau.**
  Run: `bash scripts/vendor/hydra-vendor.test.sh && bash scripts/vendor/redis-vendor.test.sh`
  Expected: `Result: 10 passed, 0 failed`, lalu `Result: 13 passed, 0 failed`.
  Jalankan di Git Bash dan juga di WSL.

- [ ] **Step 6: Jalankan tes di Alpine (BusyBox).**
  Run: `docker run --rm -v "$PWD/scripts/vendor:/t:ro" alpine:3.22 sh -c "apk add -q --no-cache bash git tar gzip curl && bash /t/hydra-vendor.test.sh && bash /t/redis-vendor.test.sh"`
  (Di WSL, pakai path `/mnt/c/…`.)
  Expected: kedua `Result:` dengan 0 failed.

- [ ] **Step 7: Commit** (setelah pemilik repo bilang "commit").
  `git add scripts/vendor infra/docker/redis.Dockerfile` lalu commit dengan pesan
  "Verify vendor generik; script update dan verify untuk source Hydra".

### Task 2: Impor Hydra 26.2.0 ke `infra/hydra/`

**Files:**
- Modify: `.gitattributes`, `.gitleaks.toml`
- Create: `infra/hydra/source/**`, `infra/hydra/hydra.lock`, `infra/hydra/hydra.sha256sums`, `infra/hydra/hydra.executables`, `infra/hydra/README.md`

**Interfaces:**
- Consumes: `hydra-update.sh 26.2.0 0b84568fffccf151dc5e6c7955fdfb738555bf4b` dan `hydra-verify.sh` dari Task 1.
- Produces: `infra/hydra/hydra.lock` dengan `version=26.2.0`, `commit=0b84568f…`, `go_image=`, dan
  `date=`. Nilai-nilai ini dibaca Dockerfile di Task 3.

- [ ] **Step 1: Siapkan laptop dan atribut.**
  - Jalankan `git config core.longpaths true` di repo ini.
  - Tambahkan empat baris `.gitattributes` dari Global Constraints.
  - Tambahkan allowlist gitleaks. Keterangannya menyebut ini satu-satunya pengecualian folder penuh
    beserta alasannya (source pihak ketiga, isinya dijaga `hydra-verify.sh`).

- [ ] **Step 2: Impor.**
  Run: `bash scripts/vendor/hydra-update.sh 26.2.0 0b84568fffccf151dc5e6c7955fdfb738555bf4b`
  - Butuh Docker, jadi jalankan dari WSL. Kalau dijalankan dari Git Bash, pakai
    `HYDRA_DOCKER="wsl -e docker"`. Pilihannya dicatat di ledger.
  - Setelan proxy kantor diset di environment kalau diperlukan.

  Expected: `hydra-update: hydra-26.2.0 @ 0b84568fffcc in …/infra/hydra (≈11000 files, 19 executable)`.

- [ ] **Step 3: Verify offline dan online.**
  Run: `bash scripts/vendor/hydra-verify.sh && bash scripts/vendor/hydra-verify.sh --upstream`
  Expected:
  - `OK: <n> files match hydra-26.2.0`;
  - `OK: <n> files match hydra-26.2.0 (checked against the official release)`.

- [ ] **Step 4: Periksa index.**
  - `git ls-files -s infra/hydra/source | awk '$1=="100755"' | wc -l` menghasilkan `19`.
  - Jumlah file ter-index sama dengan jumlah baris `hydra.sha256sums`.
  - Folder `oauth2/.snapshots/` ter-index dengan 22 file.

- [ ] **Step 5: Simulasikan checkout Windows** (Review Focus 1).
  - Jalankan `git -c core.autocrlf=true -c core.longpaths=true checkout-index -a -f --prefix=<tmp>/` untuk
    `infra/hydra`.
  - Lalu jalankan `HYDRA_VENDOR_DIR=<tmp>/infra/hydra bash scripts/vendor/hydra-verify.sh` di luar git.

  Expected: `OK: <n> files match hydra-26.2.0`, dan `tr -cd '\r'` pada
  `vendor/github.com/pelletier/go-toml/v2/decode.go` menghasilkan `0`.

- [ ] **Step 6: Gitleaks** dengan config baru, dari WSL:
  `docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 dir /repo --config /repo/.gitleaks.toml --redact --no-banner`
  Expected: `no leaks found`. Setelah commit, scan `git` seperti di CI juga harus bersih.

- [ ] **Step 7: `infra/hydra/README.md`** (bahasa Inggris, seperti `infra/redis/README.md`). Isinya:
  - alasan dan aturan "jangan diubah tangan";
  - lisensi Apache 2.0;
  - `core.longpaths` untuk Windows, termasuk `git clone -c core.longpaths=true`;
  - cara verify dan `--upstream`;
  - langkah upgrade: cari commit tag di GitHub, jalankan update dengan proxy kalau perlu, verify, lalu
    commit;
  - catatan bahwa `.gitattributes` bersarang di `vendor/` membutuhkan `eol=lf`.

- [ ] **Step 8: Commit** (setelah "commit").
  `git add .gitattributes .gitleaks.toml infra/hydra` lalu `git commit` **tanpa** path, supaya mode index
  tidak hilang. Sebelumnya pastikan staging hanya berisi file Task 2.
  Pesan: "Source Hydra v26.2.0 + vendor Go di infra/hydra (identik dengan tag, dengan checksum)".

### Task 3: Dockerfile Hydra dan service compose

**Files:**
- Create: `infra/docker/hydra.Dockerfile`
- Modify: `infra/docker/docker-compose.yml` (service `hydra-migrate`, `hydra`, `hydra-janitor`), `infra/docker/.env.example`

**Interfaces:**
- Consumes: `hydra.lock` (`version`, `commit`, `date`), dan `vendor-verify.sh` + `hydra-verify.sh` + `vendor-lib.sh`.
- Produces:
  - Image `thermis-hydra:local` (compose) dari `docker build -f infra/docker/hydra.Dockerfile .` dengan
    build-arg `GO_IMAGE` dan `BASE_IMAGE`.
  - Variabel `.env`: `HYDRA_GO_IMAGE`, `HYDRA_BASE_IMAGE`.

- [ ] **Step 1: Tulis `scratchpad/hydra-image-check.sh` (merah).** Script ini diberi nama image sebagai
  argumen, lalu memeriksa:
  - `docker run --rm <img> version` memuat `v26.2.0` dan `0b84568f`;
  - `docker run --rm --entrypoint id <img> -u` menghasilkan `65532`;
  - `--entrypoint /bin/sh <img> -c 'echo ok'` menghasilkan `ok`;
  - `DSN=memory serve all` (dengan `URLS_SELF_ISSUER`, `SECRETS_SYSTEM`) membuat `/health/ready` di admin
    port menjawab 200 dalam 30 detik;
  - `migrate sql up -e --yes` berhasil terhadap `postgres:17.6-alpine` sementara.

  Script mencetak `PASS`/`FAIL` dan `Result:`.
  Run: `bash hydra-image-check.sh thermis-hydra:local` (di WSL).
  Expected: gagal karena image belum ada.

- [ ] **Step 2: Implementasi Dockerfile** sesuai Global Constraints "Build".
  - Tahap build `FROM ${GO_IMAGE}` + `apk add --no-cache build-base bash`.
  - Salin `infra/hydra` dan ketiga script vendor.
  - Satu `RUN --network=none`: verify, lalu `go build` dengan nilai dari `hydra.lock`.
  - Tahap runtime `FROM ${BASE_IMAGE}`.
  - Header komentar menjelaskan build dan opsi Harbor, seperti `redis.Dockerfile`.

- [ ] **Step 3: Build, lalu jalankan image check.**
  Run (WSL, salinan repo): `docker build --network=host -f infra/docker/hydra.Dockerfile -t thermis-hydra:local .`
  Lalu `bash hydra-image-check.sh thermis-hydra:local`.
  Expected:
  - log build memuat `OK: <n> files match hydra-26.2.0`;
  - image check `Result: 5 passed, 0 failed`.
  - Catat lama build (wall clock) dan memori puncak proses `go build` (cara ukurnya dicatat di ledger),
    untuk README dan catatan deploy.

- [ ] **Step 4: Bukti build berhenti kalau source rusak** (Review Focus 5).
  - Di salinan sementara, ubah satu byte `oauth2/handler.go`. Build harus gagal dengan
    `changed: oauth2/handler.go`.
  - Hapus `vendor/modules.txt`. Build harus gagal dengan `missing: vendor/modules.txt`, sebelum
    `go build` berjalan.

  Expected: dua-duanya gagal di langkah verify dan tidak ada image yang dihasilkan.

- [ ] **Step 5: Compose dan `.env.example`.**
  - `hydra` mendapat `build` (`context: ../..`, `dockerfile: infra/docker/hydra.Dockerfile`, `args`
    dengan `<<: *build-proxy`, `GO_IMAGE: ${HYDRA_GO_IMAGE:-<default>}`,
    `BASE_IMAGE: ${HYDRA_BASE_IMAGE:-alpine:3.22}`) dan `image: thermis-hydra:local`.
  - `hydra-migrate` dan `hydra-janitor` memakai `image: thermis-hydra:local` dan `pull_policy: never`.
  - Perintah, env, volume, healthcheck, dan hardening tidak berubah.
  - `.env.example` mendapat `#HYDRA_GO_IMAGE=` dan `#HYDRA_BASE_IMAGE=` beserta keterangannya.
  - Cek kecocokan 1:1 (regex `^#?\s*([A-Z][A-Z0-9_]+)=`): `missing: [] extra: []`.

- [ ] **Step 6: Server baru tanpa image** (Review Focus 2).
  - Di stack WSL, jalankan `docker image rm thermis-hydra:local`, lalu
    `docker compose --profile redis up -d` (atau yang setara di `setup.sh`).
  - Expected: Hydra di-build sekali, tidak ada pull `thermis-hydra`, dan `hydra-migrate` selesai dengan
    exit 0. `hydra` menjadi healthy dan `hydra-janitor` berjalan.

- [ ] **Step 7: Commit** (setelah "commit").
  `git add infra/docker/hydra.Dockerfile infra/docker/docker-compose.yml infra/docker/.env.example`.
  Pesan: "Hydra dibangun dari infra/hydra/source (kompilasi offline, setara image resmi)".

### Task 4: CI, stack uji WSL, dan dokumentasi

**Files:**
- Modify: `.github/workflows/ci.yml`, `scripts/loadtest/wsl/setup.sh`, `scripts/loadtest/wsl/verify.sh`, `docs/architecture.md`, `docs/security-checklist.md`, `infra/nginx/README-STAGING.md`, `SETUP-LOCAL.md`

**Interfaces:**
- Consumes: semua yang di atas. Image CI bernama `thermis-hydra:ci`.

- [ ] **Step 1: CI.**
  - Job `verify` mendapat step "Hydra source": `hydra-vendor.test.sh`, `hydra-verify.sh --upstream`, dan
    tes Hydra di Alpine (seperti step Redis).
  - Job `integration`: sebelum "Start Hydra", jalankan
    `docker build -f infra/docker/hydra.Dockerfile -t thermis-hydra:ci .`, lalu `oryd/hydra:v26.2.0`
    diganti `thermis-hydra:ci`.
  - Cek: `actionlint` bersih, dan `grep -rn 'oryd/hydra' .github scripts infra docs` tidak menemukan
    pemakaian image lagi.

- [ ] **Step 2: Stack WSL.**
  - `setup.sh`:
    - menjalankan `vendor_require_longpaths`, atau cek yang setara terhadap repo Windows sumber salinan,
      sebelum menyalin;
    - menambahkan `hydra` ke daftar build;
    - override `hydra: build: { network: host }`;
    - loop penghapus CR melewati `infra/hydra/source/*`.
  - `verify.sh` memakai `thermis-hydra:local` untuk `hydra-nodev`.

- [ ] **Step 3: Uji ujung ke ujung.**
  - Hapus image `thermis-hydra:local` lama.
  - Run (WSL): `setup.sh`, lalu `verify.sh`.
  - Expected: `Result: 30 passed, 0 failed` (atau jumlah cek saat itu, semuanya lolos), dengan Hydra hasil
    build sendiri.

- [ ] **Step 4: Dokumentasi.**
  - `docs/architecture.md` dan `docs/security-checklist.md`: Hydra dibangun dari
    `infra/hydra/source`, dan gitleaks punya pengecualian untuk folder itu.
  - `infra/nginx/README-STAGING.md`: langkah deploy `docker compose build hydra` sebelum `up -d`, lama
    build dan kebutuhan RAM dari Task 3, serta `HYDRA_GO_IMAGE`/`HYDRA_BASE_IMAGE` untuk Harbor.
  - `SETUP-LOCAL.md`: `git config core.longpaths true` (atau clone dengan `-c core.longpaths=true`).

- [ ] **Step 5: Pemeriksaan akhir.**
  - `yarn lint:server` exit 0.
  - Tes API, auth, dan gateway tidak terpengaruh. Jalankan sekali dan catat hasilnya.
  - Gitleaks `git` atas seluruh riwayat (setelah commit) bersih.

- [ ] **Step 6: Commit** (setelah "commit").
  Pesan: "CI dan stack uji membangun Hydra dari source; dokumen deploy dan setup Windows".
