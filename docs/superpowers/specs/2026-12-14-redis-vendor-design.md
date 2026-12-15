# Rancangan: source Redis 8.2.13 di dalam repo Thermis

Status: menunggu persetujuan · 2026-12-14

## Tujuan dan alasan

Thermis tidak boleh bergantung pada keberadaan image Redis di Docker Hub: versi yang dipin bisa hilang
atau berubah. Image disimpan di Harbor kantor. Selain itu, source Redis 8.2.13 disimpan di repo ini,
sehingga image Redis bisa dibangun ulang kapan saja tanpa bergantung pada Redis Ltd., GitHub atau
Docker Hub.

## Sasaran

- Source rilis resmi Redis 8.2.13 tersimpan di `infra/redis/source/`, identik byte demi byte dengan
  tarball resmi. Ini bisa dibuktikan offline kapan saja.
- Image Redis untuk docker-compose dibangun dari source itu, dengan perilaku runtime yang sama seperti
  sekarang (`redis:8.2.13-alpine`).
- Upgrade ke versi berikutnya cukup satu perintah dengan checksum resmi.

## Bukan sasaran

- Menambal atau mengembangkan source Redis. Isi `infra/redis/source/` tidak diubah.
- Mengecualikan source Redis dari pencarian di editor atau dari pemindaian lain. Source tetap ikut
  pencarian seperti file lain (keputusan pemilik repo).
- Modul Redis (Search, JSON, Bloom, TimeSeries); saat ini pun tidak dimuat. TLS di Redis juga tidak.
- Pipeline CI yang mem-build dan mem-push image ke Harbor. Itu menyusul untuk semua image sekaligus.
- Fork Hydra v26.2.0 (dikerjakan terpisah).

## Anti-sasaran

Ini dianggap gagal walaupun build-nya jalan:

- Isi `infra/redis/source/` berbeda diam-diam dari rilis resmi, tanpa ada yang tahu.
- Build image butuh internet selain untuk image dasar dan paket compiler Alpine.
- Container Redis kehilangan pengamanan yang sudah ada: read-only, tanpa capability, user non-root
  uid 999, tanpa persistensi.

## Batasan yang ditemukan

- **Sumber.** Tarball resmi `https://download.redis.io/releases/redis-8.2.13.tar.gz`, SHA-256
  `34b9e449ed87a2ff452ad703a52823248a2b5d14c4652d401d99a71e5f42dacf`. Hash ini dipublikasikan di
  `github.com/redis/redis-hashes` dan sudah dicocokkan. Isinya identik dengan arsip tag GitHub.
- **Ukuran.** 22 MB, 1.704 file.
- **Build offline.** Build tanpa modul berjalan offline: semua library ada di `deps/`, dan `vectorset`
  terkompilasi di inti. Hanya `BUILD_WITH_MODULES=yes` yang mengunduh dari internet (toolchain Rust).
- **Lisensi.** Redis 8 tri-lisensi RSALv2 / SSPLv1 / AGPLv3 (`LICENSE.txt` ikut disimpan). Pemakaian
  internal tanpa modifikasi umumnya aman, tetapi legal kantor perlu diberi tahu.
- **Line ending.** Laptop pengembang memakai `core.autocrlf=true`. Tanpa aturan khusus, checkout
  Windows mengubah file ke CRLF dan pemeriksaan checksum gagal.
- **Secret scanning.** Tidak ada private key di source Redis.

## Pendekatan

Ada tiga cara yang dipertimbangkan:

- **A. Snapshot rilis resmi di dalam repo (dipilih).** Paling sederhana dan bisa diaudit
  terhadap checksum resmi. Kelemahannya, patch lokal harus dipasang ulang tiap upgrade. Itu tidak
  relevan, karena tidak ada patch.
- **B. Git subtree.** Bagus kalau Redis akan ditambal sendiri, tetapi riwayat git jadi lebih rumit.
  Tidak dipilih, karena tujuannya hanya ketersediaan.
- **C. Repo fork terpisah + submodule.** Bertentangan dengan keinginan agar source ada di dalam repo
  Thermis, dan membuat clone dan CI lebih rumit.

## Desain

Semua poin di bawah adalah keputusan saya; silakan dikoreksi.

1. **Lokasi** (dipilih pemilik repo supaya rapi di bawah `infra/`; pola yang sama nanti untuk Hydra di
   `infra/hydra/source/`, terpisah dari `hydra.yml`):

   ```
   infra/redis/
   ├── README.md           alasan, lisensi, cara upgrade dan verifikasi
   ├── redis.lock          versi, URL, SHA-256 tarball resmi, tanggal
   ├── redis.sha256sums    SHA-256 per file di source/
   └── source/             isi tarball resmi apa adanya, tidak diubah tangan
   ```

   Dockerfile tetap di `infra/docker/` bersama Dockerfile lain.
2. **Line ending.** `.gitattributes` mendapat `infra/redis/source/** -text`, supaya git tidak mengubah
   apa pun di folder itu di OS mana pun.
3. **`scripts/vendor/redis-update.sh <versi> <sha256>`.** Script ini:
   - mengunduh tarball resmi;
   - menolak kalau hash-nya tidak cocok dengan yang diberikan (diambil dari `redis-hashes`);
   - mengganti `infra/redis/source/`;
   - menulis ulang `redis.lock` dan `redis.sha256sums`.

   Upgrade versi berarti menjalankan script ini lalu commit; perubahannya terlihat di diff.
4. **`scripts/vendor/redis-verify.sh`.** Pemeriksaan offline: setiap file di `infra/redis/source/` cocok
   dengan `redis.sha256sums`, tanpa file tambahan atau yang hilang. Dijalankan di CI (job `verify`).
5. **`infra/docker/redis.Dockerfile`** (multi-stage):
   - *Tahap build.* Image dasar `alpine:3.22` + `build-base linux-headers`, lalu
     `make -C infra/redis/source BUILD_TLS=no` (jemalloc bawaan, tanpa modul). Langkah ini menjalankan
     `redis-verify.sh` dulu, sehingga source yang tidak cocok membuat build gagal.
   - *Tahap runtime.* `alpine:3.22` berisi `redis-server` dan `redis-cli` saja, user `redis`
     uid 999 / gid 1000, dan `tini`.
   - *Image dasar.* Bisa diganti lewat build-arg `BASE_IMAGE`, misalnya ke mirror Harbor. Default-nya
     tetap Docker Hub sampai alamat Harbor dipakai untuk semua image.
6. **docker-compose.** Service `redis` di-build dari Dockerfile itu (`image: thermis-redis:local`),
   bukan lagi `redis:8.2.13-alpine`. Perintah, healthcheck, env, profile, dan hardening tidak berubah.
7. **Dokumentasi.**
   - `infra/redis/README.md`: alasan, lisensi (perlu diketahui legal), cara upgrade dan verifikasi.
   - Catatan deploy: `docker compose build redis`.
   - Satu baris di `docs/security-checklist.md`.
   - Script load test WSL ikut mem-build image `redis`.

## Kriteria selesai

- `redis-verify.sh` lolos. Mengubah satu byte di `infra/redis/source/` membuatnya gagal (sudah dicoba).
- Image hasil build: `redis-server --version` = 8.2.13, `MODULE LIST` hanya `vectorset`, berjalan
  sebagai uid 999.
- Build image tidak mengunduh apa pun selain image dasar dan paket `apk`.
- `verify.sh` di stack WSL: semua cek lolos, termasuk cache token dan penanda pencabutan dengan Redis
  hasil build sendiri.
- Gitleaks atas seluruh riwayat tetap bersih, tanpa pengecualian baru (atau pengecualian sempit kalau
  ternyata ada temuan palsu).

## Diserahkan ke pelaksana

- Versi `tini` dan paket Alpine yang tepat.
- Apakah build memakai `-j` sesuai jumlah CPU.
- Apakah test bawaan Redis (`make test`, butuh Tcl, ±10 menit) dijalankan sekali saat implementasi
  sebagai bukti tambahan. Ini tidak dijalankan di setiap build.
