# Rancangan: source Hydra v26.2.0 di dalam repo Thermis

Status: disetujui pemilik repo · 2026-12-15 (path panjang: opsi 1, `core.longpaths`)

## Tujuan dan alasan

Thermis tidak boleh bergantung pada keberadaan image `oryd/hydra` di Docker Hub. Versi yang dipin bisa
hilang atau berubah (kebijakan kantor). Image disimpan di Harbor kantor. Selain itu, salinan lengkap
Hydra v26.2.0 disimpan di repo ini: source Hydra plus semua library Go yang dibutuhkan untuk
mem-build-nya. Dengan begitu image Hydra bisa dibangun ulang kapan saja, walaupun GitHub, server
library Go, atau Docker Hub tidak tersedia.

Ini pola yang sama dengan Redis 8.2.13 (`infra/redis/`, rancangan
`docs/superpowers/specs/2026-12-14-redis-vendor-design.md`). Kodenya tidak akan diubah: tujuannya
hanya punya salinan sendiri (keputusan pemilik repo).

## Sasaran

- Source tag `v26.2.0` dari `github.com/ory/hydra` tersimpan di `infra/hydra/source/`, identik byte
  demi byte dengan arsip tag. Library Go hasil `go mod vendor` ada di `infra/hydra/source/vendor/`.
  Keduanya bisa dibuktikan offline kapan saja terhadap daftar checksum di repo, dan secara online
  terhadap GitHub dan server library Go (`--upstream`).
- Image Hydra untuk docker-compose, CI, dan stack uji WSL dibangun dari salinan itu. Perilaku runtime
  sama dengan `oryd/hydra:v26.2.0` sekarang.
- Upgrade ke versi berikutnya cukup satu perintah.

## Bukan sasaran

- Menambal atau mengembangkan Hydra. Isi `infra/hydra/source/` tidak diubah tangan, dan tidak ada
  tempat untuk patch. Ini keputusan pemilik repo: "hanya untuk salinan sendiri, tidak diubah kodenya".
  Integrasi SAML UL360 juga tidak butuh perubahan Hydra, karena saml-bridge adalah client OIDC biasa.
  Kalau suatu hari Hydra harus ditambal, itu menjadi rancangan baru.
- Mengecualikan source Hydra dari pencarian di editor (sama seperti keputusan untuk Redis).
- Komponen Ory lain (Kratos, Oathkeeper, Polis), SDK `hydra-client`, dan fitur enterprise Ory.
- Pipeline CI yang mem-build dan mem-push image ke Harbor. Itu menyusul untuk semua image sekaligus.
- Menjalankan test suite Go milik Hydra di setiap build.
- Fitur "domain email tidak dikenal diarahkan ke B2C" (UL360). Itu dikerjakan terpisah setelah ini.

## Anti-sasaran

Ini dianggap gagal walaupun build-nya jalan:

- Isi `infra/hydra/source/` (termasuk `vendor/`) berbeda diam-diam dari tag resmi dan library resminya,
  tanpa ada yang tahu.
- Langkah kompilasi butuh internet. Yang boleh diunduh hanya image dasar dan paket compiler Alpine.
- Container Hydra kehilangan pengamanan yang sudah ada (`x-hardening`: read-only, tanpa capability,
  `no-new-privileges`, user non-root).
- Perilaku Hydra berbeda dari image resmi. Contohnya `DSN=memory` tidak jalan lagi karena dukungan
  SQLite hilang, atau `hydra version` tidak menunjukkan versi.

## Batasan yang ditemukan

- **Sumber dan bukti keaslian.**
  - Ory tidak menerbitkan source tarball dengan checksum resmi. `checksums.txt` di rilis hanya
    mencakup binary.
  - Sumber yang dipakai adalah arsip tag GitHub `https://github.com/ory/hydra/archive/refs/tags/v26.2.0.tar.gz`.
  - Tag `v26.2.0` (annotated, objek `861ec56b…`) menunjuk ke commit
    `0b84568fffccf151dc5e6c7955fdfb738555bf4b`.
  - Arsip GitHub membawa ID commit yang sama di header-nya (`git get-tar-commit-id`), jadi ID commit itu
    menjadi bukti keaslian. SHA-256 arsip saat diunduh 2026-12-15 adalah
    `85aa8265eb6149d8bb70dd70867e27886e0d6d4d49fa9587b2bb53b3bb4a5607`.
  - GitHub tidak menjamin byte arsip tetap sama selamanya (kompresinya pernah berubah). Karena itu
    perbandingan dengan sumber asli memakai **isi** arsip, bukan hash arsipnya.
- **Library Go.**
  - `go.mod` (`go 1.26`, tanpa baris `toolchain`) memakai `replace` ke folder di dalam source sendiri:
    `./oryx` (= `github.com/ory/x`) dan `./internal/httpclient`. `fosite` juga ada di dalam source.
  - Library lainnya (241 baris `require`) diunduh dari `proxy.golang.org` dan dicocokkan dengan `go.sum`.
  - `go mod vendor` (golang:1.26-alpine) menghasilkan 90 MB, 6.185 file, tanpa symlink dan tanpa
    file executable.
  - `go build` tidak memeriksa isi `vendor/` terhadap `go.sum`. Karena itu checksum per file buatan
    kita sendiri yang menjaga `vendor/`.
- **Ukuran.**
  - Source: 31 MB, 5.035 file, 19 executable, tanpa symlink, 8 `.gitignore` bersarang.
  - Source plus `vendor/`: sekitar 128 MB, sekitar 11.000 file.
  - File terbesar `vendor/github.com/mattn/go-sqlite3/sqlite3-binding.c` (9,3 MB). Masih di bawah
    batas GitHub (50 MB peringatan, 100 MB ditolak).
- **Image resmi yang ditiru** (`oryd/hydra:v26.2.0`, `.docker/Dockerfile-alpine`):
  - Berbasis Alpine dengan `ca-certificates`, user `nonroot` uid/gid 65532.
  - `ENTRYPOINT ["hydra"]`, `CMD ["serve","all"]`.
  - Binary dibangun dengan CGO dan tag `sqlite,sqlite_omit_load_extension`. Dukungan SQLite dipakai di
    sini oleh `DSN=memory` di `scripts/loadtest/wsl/verify.sh`.
  - Versi masuk lewat ldflags ke `github.com/ory/hydra/v2/driver/config.{Version,Commit,Date}`
    (`.goreleaser.yml`).
  - `hydra-janitor` memakai `/bin/sh`, jadi image harus punya shell.
- **Pemakaian sekarang.** `oryd/hydra:v26.2.0` dipakai di:
  - service compose `hydra-migrate`, `hydra`, `hydra-janitor`;
  - job CI `integration` (step "Start Hydra");
  - `scripts/loadtest/wsl/verify.sh`.
- **Line ending.** Laptop pengembang memakai `core.autocrlf=true`. Butuh aturan `-text` seperti Redis.
- **Path panjang di Windows.**
  - Path terpanjang di source adalah 210 karakter: 8 snapshot tes di `oauth2/.snapshots/`. `vendor/`
    aman.
  - Ditambah lokasi repo di laptop pengembang (`C:\Users\…\ory\infra\hydra\source\`, 66 karakter),
    path kedelapan file itu mencapai 271–276 karakter, di atas batas Windows 260.
  - Tanpa `core.longpaths=true`, `git checkout` gagal ("Filename too long"). Akibatnya verify
    melaporkan file hilang, dan salinan WSL ikut tidak lengkap.
  - File-file itu tidak boleh dihapus, karena isi source harus identik dengan tag. Memindahkan folder
    juga tidak membantu, kecuali root repo dibuat 30 karakter atau kurang.
  - Di laptop ini `core.longpaths` belum diset.
- **Secret scanning.**
  - Gitleaks (konfigurasi repo) menemukan **1.003 temuan** di source Hydra, semuanya data uji:
    - 621 `generic-api-key` dan 356 `jwt`, hampir semuanya snapshot tes di `internal/`;
    - 12 `private-key` di `test/`, `cmd/`, `oryx/`, `fosite/`, `cypress/`.
  - `vendor/` bersih.
  - Tanpa pengecualian, job CI `secrets` akan gagal.
- **Lint dan tes repo.** `lint:server` hanya membaca `apps/ packages/ tools/ scripts/`. Workspace Yarn
  hanya `apps/* packages/* tools/*`. File JS/TS di source Hydra tidak ikut terbaca, jadi tidak perlu
  dikecualikan.
- **Lisensi.** Apache 2.0 (`LICENSE` ikut disimpan). Tidak ada keberatan untuk pemakaian internal.

## Pendekatan

Ada tiga cara yang dipertimbangkan:

- **A. Source dan library Go disimpan di repo, build offline (dipilih pemilik repo).**
  - Satu-satunya cara yang memenuhi tujuan "salinan sendiri, tidak bergantung pihak luar", dan polanya
    sama dengan Redis.
  - Biayanya: repo bertambah sekitar 128 MB dan sekitar 11.000 file, dan diff upgrade besar.
- **B. Hanya source di repo, library diunduh saat build.**
  - Repo hanya bertambah 31 MB, dan keaslian library tetap dijamin `go.sum`.
  - Tidak dipilih, karena build tetap butuh `proxy.golang.org`.
- **C. Image resmi disalin ke Harbor, tanpa source.**
  - Paling murah.
  - Tidak dipilih, karena Hydra tidak bisa dibangun ulang kalau image itu hilang.

## Desain

Semua poin di bawah adalah keputusan saya, kecuali yang ditandai sebagai keputusan pemilik repo.
Silakan dikoreksi.

1. **Lokasi.** Di bawah `infra/hydra/`, berdampingan dengan `hydra.yml` dan `hydra.env.example` yang
   sudah ada:

   ```
   infra/hydra/
   ├── README.md            alasan, lisensi, cara upgrade dan verifikasi
   ├── hydra.yml            (sudah ada, tidak berubah)
   ├── hydra.env.example    (sudah ada, tidak berubah)
   ├── hydra.lock           versi, commit tag, URL arsip, SHA-256 arsip saat impor, image Go untuk vendor, tanggal
   ├── hydra.sha256sums     SHA-256 per file di source/ (termasuk vendor/), format kanonik seperti Redis
   ├── hydra.executables    file executable menurut listing arsip tag
   └── source/              isi arsip tag apa adanya + vendor/ hasil `go mod vendor`
   ```

2. **Git.**
   - `.gitattributes` mendapat `infra/hydra/source/** -text`.
   - File `hydra.lock`, `hydra.sha256sums`, dan `hydra.executables` disebut **per nama** dengan
     `text eol=lf`. Pola `hydra.*` tidak dipakai, supaya `hydra.yml` dan `hydra.env.example` tidak ikut.
   - Source di-stage dengan `git add --force`, karena ada `.gitignore` bersarang.
   - **Path panjang** (keputusan saya):
     - Setiap clone di Windows wajib `git config core.longpaths true`. Git for Windows lalu menangani
       path di atas 260 karakter tanpa perlu mengubah registry Windows.
     - `hydra-update.sh`, `hydra-verify.sh`, dan `scripts/loadtest/wsl/setup.sh` memeriksa dulu: di
       Windows, kalau setelan itu belum aktif, script berhenti dengan pesan yang menyebut perintah
       perbaikannya.
     - Langkah ini dicatat di `infra/hydra/README.md` dan `SETUP-LOCAL.md`.
     - Server Linux dan CI tidak terdampak.
   - Bit executable diatur di index menurut `hydra.executables`, sama seperti Redis.

3. **`scripts/vendor/hydra-update.sh <versi> <commit>`.** Script ini:
   - mengunduh arsip tag;
   - menolak arsip kalau ID commit di header-nya bukan `<commit>`. Nilai `<commit>` diambil pemelihara
     dari tag di GitHub;
   - memastikan semua isinya ada di bawah `hydra-<versi>/`, lalu mengekstraknya;
   - menjalankan `go mod vendor` di container Go yang dipin. Langkah ini butuh Docker dan internet, dan
     setiap modul diverifikasi terhadap `go.sum` oleh Go sendiri;
   - meneruskan setelan proxy ke container itu: `GOPROXY`, `GOSUMDB`, `GONOSUMDB`, `GOPRIVATE`,
     `HTTP_PROXY`, `HTTPS_PROXY`, dan `NO_PROXY`. Kantor mewajibkan proxy untuk mengunduh library Go
     (jawaban pemilik repo), dan alamatnya diisi oleh yang menjalankan script. Default-nya
     `proxy.golang.org`, misalnya di CI GitHub. Keaslian library tetap dijamin `go.sum`, jadi proxy
     apa pun tidak bisa menyelipkan isi lain tanpa ketahuan;
   - menulis `hydra.lock`, `hydra.sha256sums`, dan `hydra.executables`;
   - mengganti `infra/hydra/source/`, men-stage ke git, mengatur bit executable;
   - menutup dengan `hydra-verify.sh`.

   Kalau langkah mana pun gagal, folder lama dibiarkan.

4. **`scripts/vendor/hydra-verify.sh [--upstream]`.**
   - Pemeriksaan offline sama seperti `redis-verify.sh`: tidak ada file tambahan atau hilang, tidak ada
     entri yang bukan file biasa, isi cocok dengan checksum, jumlah file yang di-hash lengkap, semua file
     ter-index di git, dan mode di index sesuai `hydra.executables`.
   - `--upstream` mengimpor ulang versi dan commit dari `hydra.lock` ke folder sementara lewat
     `hydra-update.sh`, lalu membandingkan daftar checksum dan daftar executable.
   - Logika pemeriksaan bersama dengan Redis diambil dari satu tempat (lihat "Diserahkan ke
     pelaksana"), dan tes Redis yang sudah ada harus tetap hijau.

5. **`infra/docker/hydra.Dockerfile`** (multi-stage):
   - *Tahap build.*
     - Image Go `GO_IMAGE` (default `golang:1.26-alpine`, dipin ke versi patch tertentu) ditambah
       compiler C untuk CGO dan `bash` untuk verify.
     - `hydra-verify.sh` dijalankan dengan `--network=none`, lalu `go build` juga dengan
       `--network=none`.
     - Flag build: `GOTOOLCHAIN=local`, `-mod=vendor`, CGO aktif, tag `sqlite,sqlite_omit_load_extension`,
       binary statis, `-trimpath`.
     - ldflags mengisi `Version=v26.2.0`, `Commit=<commit>`, dan `Date` (dari `hydra.lock`, supaya build
       bisa diulang).
   - *Tahap runtime.* Image dasar `BASE_IMAGE` (default `alpine:3.22`, sama dengan Redis) berisi
     `ca-certificates` dan binary `/usr/bin/hydra`. User `nonroot` uid/gid 65532,
     `ENTRYPOINT ["hydra"]`, `CMD ["serve","all"]`, sama dengan image resmi.
   - *Image dasar.* `GO_IMAGE` dan `BASE_IMAGE` bisa diarahkan ke mirror Harbor lewat build-arg, dan
     masuk ke `.env.example` (opsional, seperti `REDIS_BASE_IMAGE`).

6. **docker-compose dan deploy** (pemilik repo memilih: untuk sementara image dibangun di server).
   - Di staging dan prod, image dibangun langsung di server: `docker compose build hydra`, sebelum
     `up -d`. Push ke Harbor dari tempat lain bisa menyusul tanpa mengubah Dockerfile.
   - Server perlu mengambil `GO_IMAGE` dan `BASE_IMAGE` (dari Docker Hub atau mirror Harbor lewat
     `.env`) serta paket `apk`. Proxy build dari compose (`x-build-proxy`) diteruskan seperti untuk
     Redis. Kompilasi sendiri berjalan dengan `--network=none`, jadi tidak butuh proxy Go.
   - Lama build dan pemakaian memori puncak diukur di stack WSL, lalu ditulis di README dan catatan
     deploy, supaya bisa dibandingkan dengan RAM server.
   - `hydra-migrate`, `hydra`, dan `hydra-janitor` memakai satu image hasil build, `thermis-hydra:local`.
   - Satu kali `docker compose build` cukup untuk ketiganya.
   - Perintah, env, volume, healthcheck, depends_on, dan hardening tidak berubah.

7. **CI.**
   - Job `verify` menjalankan tes script Hydra dan `hydra-verify.sh --upstream`.
   - Job `integration` mem-build image dari `hydra.Dockerfile` dan memakainya untuk "Start Hydra",
     menggantikan `oryd/hydra:v26.2.0`.

8. **Gitleaks** (disetujui pemilik repo 2026-12-15).
   - `.gitleaks.toml` mendapat satu pengecualian dengan path `^infra/hydra/source/`, terbatas pada
     aturan `generic-api-key`, `jwt`, dan `private-key`.
   - Keterangannya menyebut ini satu-satunya pengecualian folder penuh, dan alasannya: source pihak
     ketiga yang isinya dijaga checksum. Larangan umum di kepala file tetap berlaku untuk folder lain.
   - Aturan gitleaks lain tetap berlaku di folder itu, dan perubahan isi apa pun tertangkap
     `hydra-verify.sh`.

9. **Stack uji WSL.**
   - `scripts/loadtest/wsl/setup.sh` ikut mem-build image Hydra (dengan `network: host`, seperti Redis).
   - Loop penghapus CR melewati `infra/hydra/source/*`.
   - `verify.sh` memakai `thermis-hydra:local`, bukan `oryd/hydra`.

10. **Dokumentasi.**
    - `infra/hydra/README.md`.
    - Langkah deploy: `docker compose build hydra`.
    - Baris di `docs/security-checklist.md` dan `docs/architecture.md`.
    - `infra/nginx/README-STAGING.md` disesuaikan, seperti untuk Redis.

## Kriteria selesai

- **Verify:**
  - `hydra-verify.sh` lolos.
  - Mengubah satu byte di `source/` (termasuk di `vendor/`) membuatnya gagal, dan build image berhenti.
  - `--upstream` lolos terhadap GitHub dan server library Go.
- **Image hasil build:**
  - `hydra version` menunjukkan `v26.2.0` dan commit `0b84568f…`.
  - Berjalan sebagai uid 65532 dan punya `/bin/sh`.
  - `DSN=memory hydra serve all` jalan.
  - `migrate sql up` di Postgres jalan.
- **Ukuran build:** lama build dan memori puncak tercatat di README.
- **Build offline:** kompilasi berjalan dengan `--network=none`. Yang diunduh hanya image dasar dan
  paket `apk`.
- **Stack dan tes:**
  - Stack WSL: `verify.sh` semua lolos dengan Hydra hasil build sendiri.
  - Tes integrasi API (job `integration`) lolos dengan image hasil build.
  - Tes script vendor (Redis dan Hydra) hijau di Git Bash, WSL, dan Alpine.
- **Gitleaks** atas seluruh riwayat bersih dengan pengecualian dari poin 8.

## Diserahkan ke pelaksana

- **Cara berbagi logika verify dengan Redis:** library shell bersama, atau satu script generik yang
  dipanggil `redis-verify.sh` dan `hydra-verify.sh`. Syaratnya, perilaku dan pesan `redis-verify.sh`
  tidak berubah, dan Dockerfile Redis tetap jalan.
- **Versi patch** `golang:1.26-alpine` dan `alpine:3.22` yang dipin, serta paket compiler yang tepat.
- **Detail compose** agar tiga service memakai satu image tanpa build tiga kali, misalnya build di satu
  service dan `pull_policy` di yang lain.
- **Format tanggal** di ldflags `Date`.
- **Opsional, sekali saat implementasi:** menjalankan sebagian test Go Hydra sebagai bukti tambahan.
