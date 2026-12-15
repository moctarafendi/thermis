# Rancangan: domain email tidak dikenal diarahkan ke provider pilihan (per aplikasi)

Status: disetujui pemilik repo · 2026-12-15

## Tujuan dan alasan

Migrasi SAML UL360 ke Thermis memakai opsi 1: Azure AD B2C tetap hidup, user eksternal (vendor dan
sebagainya) tetap memakai akun B2C mereka, dan Thermis meneruskan login mereka ke B2C lewat OIDC. Di
halaman login B2C yang dipakai UL360 sekarang, email dari domain mana pun yang bukan domain internal
masuk ke akun B2C.

Di Thermis, email dari domain yang tidak terdaftar diarahkan ke akun lokal Thermis kalau aplikasinya
mengizinkan. Kalau tidak, muncul "Invalid e-mail domain" (perilaku Duende). Dengan begitu vendor yang
memakai domain perusahaannya sendiri (misalnya `@vendorx.com`) tidak bisa login ke UL360 lewat Thermis.
Domain seperti itu tidak bisa didaftarkan satu per satu.

## Sasaran

- Setiap aplikasi bisa memilih satu provider tujuan untuk email dari domain yang tidak terdaftar,
  disebut **"provider untuk domain tidak dikenal"**. Untuk UL360 pilihannya B2C.
- Aplikasi yang tidak memakai setelan ini berperilaku persis seperti sekarang.
- Akun lokal tetap bisa dipakai di aplikasi yang punya setelan ini, lewat tautan sendiri di halaman
  login. Tidak ada yang bisa menebak dari luar apakah sebuah email adalah akun lokal.
- Sesi login (SSO) seorang user dari domain tidak dikenal, yang didapat lewat aplikasi seperti UL360,
  tidak membuka pintu ke aplikasi lain yang tidak memakai setelan ini. Pemilik repo memilih ini
  (pilihan b); lihat Desain poin 8.

## Bukan sasaran

- Setelan global untuk semua aplikasi (pemilik repo memilih per aplikasi).
- Memeriksa apakah email itu akun lokal sebelum memilih tujuan (pemilik repo memilih opsi B: tautan
  terpisah).
- Memeriksa keberadaan akun di direktori B2C (Microsoft Graph) untuk email dari domain tidak dikenal.
- Mengubah perilaku domain yang terdaftar: tetap ke provider pemiliknya.
- Mengubah perilaku domain yang terdaftar tetapi nonaktif: tetap "Invalid e-mail domain".
- Mengubah perilaku domain milik provider yang tidak ditugaskan ke aplikasi: tetap "not allowed".

## Anti-sasaran

Ini dianggap gagal walaupun fiturnya jalan:

- Aplikasi tanpa setelan ini ikut berubah perilakunya.
- Halaman login membocorkan apakah sebuah email terdaftar sebagai akun lokal.
- Provider yang dipilih sebagai tujuan bukan provider yang ditugaskan ke aplikasi, atau bertipe
  `LOCAL`.
- Admin atau akun darurat tidak bisa lagi masuk ke aplikasi yang punya akun lokal.

## Kondisi sekarang

- **Halaman login** ada dua bentuk (`apps/backend-auth/src/api/flow-kit.ts`, `renderLogin`).
  - **"Email dulu"** dipakai kalau ada provider aplikasi yang memiliki domain email
    (`usesHomeRealmDiscovery`): satu kolom email dengan tombol "Continue" dan "Forgot password?",
    lalu tombol untuk provider yang tidak punya domain.
  - **Tombol per provider**, ditambah form email dan password lokal.
- **Keputusan "email dulu"** ada di `apps/backend-auth/src/domain/home-realm.ts`
  (`decideHomeRealm`). Hasil `unknown_domain` berarti:
  - ke akun lokal (`kind: "local"`, lalu langkah password) kalau aplikasi punya provider `LOCAL`;
  - kalau tidak, error `invalidDomain`;
  - "Forgot password?" untuk akun lokal menghasilkan pesan `localReset`.
- **Pencarian domain** dilakukan API di `POST /internal/v1/home-realm`
  (`login-page.service.ts` `homeRealm`). Pencarian ini tidak tergantung aplikasi.
- **Provider per aplikasi** ada di `ApplicationIdentityProvider` (`applicationId`, `providerId`,
  `isDefault`). `isDefault` hanya menentukan tombol mana yang ditonjolkan.
  - Formulir dan DTO: `identityProviders: { providerIds, defaultProviderId? }`
    (`packages/shared/src/applications.ts`, `dto.ts`).
  - Portal: `application-form.tsx` (centang provider, radio default) dan `application-detail.tsx`.
  - Riwayat konfigurasi: `application.snapshot.ts` (`identityProviders`, `defaultProvider`).
  - Penyimpanan: `prisma-application.repository.ts`.
- **Konteks login** untuk login app (`LoginContext.providers`: `id`, `slug`, `name`, `type`,
  `label`, `isDefault`, `hasEmailDomains`) dibuat API di `login-page.service.ts`.

## Pendekatan

Ada tiga cara yang dipertimbangkan:

- **A. Setelan per aplikasi + tautan akun lokal (dipilih pemilik repo).** Lihat Desain.
- **B. Setelan global untuk semua aplikasi.**
  - Lebih sedikit pekerjaan.
  - Ditolak: semua aplikasi yang memakai B2C ikut menerima email dari domain mana pun, dan jalur akun
    lokal berubah di semua aplikasi.
- **C. Memeriksa akun lokal dulu, baru ke provider tujuan.**
  - Otomatis.
  - Ditolak: keberadaan akun lokal (admin, akun darurat) bisa ditebak dari luar, dan butuh endpoint
    baru di API.

Memakai ulang `isDefault` sebagai provider tujuan juga tidak dipilih. Artinya akan berubah diam-diam
untuk aplikasi yang sudah ada.

## Desain

Semua poin di bawah adalah keputusan saya kecuali yang ditandai. Silakan dikoreksi.

1. **Data.**
   - `ApplicationIdentityProvider` mendapat kolom `isUnknownDomainFallback Boolean @default(false)`,
     sejajar dengan `isDefault`.
   - Paling banyak satu baris per aplikasi bernilai true. Dijaga oleh aturan domain dan oleh cara
     repository menulis ulang baris-baris itu, seperti `isDefault`.
   - Migrasi Prisma baru, default false, sehingga tidak ada aplikasi yang berubah.

2. **Formulir dan DTO** (`identityProviders`): field opsional baru `unknownDomainProviderId` (uuid),
   sejajar dengan `defaultProviderId`.
   - **Validasi di `packages/shared`:** harus salah satu dari `providerIds`.
   - **Validasi di aturan domain API (`application.rules.ts`):** provider itu tidak boleh bertipe
     `LOCAL`, dan tidak boleh `DISABLED`. Aturan ini sama dengan penugasan provider sekarang: `DRAFT`
     boleh dipilih. Untuk itu `CatalogReferences.providers` perlu field `type`.
   - **Provider tujuan yang belum atau tidak lagi `ACTIVE`** tidak ikut di konteks login. Dalam
     keadaan itu aplikasi berperilaku seperti tanpa setelan, sama seperti tombol provider nonaktif yang
     hilang sekarang. Keputusan saya.
   - `application.mapper.ts` (DTO ↔ formulir) ikut membawa field ini, seperti `defaultProviderId`.
   - Kalau provider itu dilepas dari aplikasi, `unknownDomainProviderId` ikut dikosongkan, seperti
     perilaku default di formulir portal.

3. **Riwayat konfigurasi dan audit.** Snapshot aplikasi mendapat `unknownDomainProvider` (id atau
   null), sehingga perubahan setelan tercatat di riwayat konfigurasi dan audit seperti
   `defaultProvider`.

4. **Konteks login.**
   - Setiap entri `providers` mendapat `unknownDomainFallback: boolean`.
   - Entri provider tujuan juga membawa `passwordResetUrl` (atau null), supaya login app bisa
     mengarahkan "Forgot password?". Pencarian domain di API tetap tidak tergantung aplikasi.

5. **Keputusan login** (`decideHomeRealm`, `unknown_domain`):
   - **Kalau aplikasi punya provider tujuan:**
     - "Continue" → `federate` ke provider itu dengan `login_hint` = email yang diketik.
     - "Forgot password?" → `reset` ke `passwordResetUrl` provider itu (`login_hint` ditambahkan untuk
       B2C/External ID oleh `passwordResetTarget`). Kalau URL-nya kosong, muncul pesan `noReset`.
     - Tidak ada pemeriksaan Graph.
   - **Kalau tidak punya:** persis seperti sekarang (akun lokal atau `invalidDomain`).
   - **Event login:** tidak ada jenis event baru. Seperti federasi lewat domain terdaftar, keputusan
     ini tidak mencatat event. Login yang berhasil tercatat sebagai `LOGIN_SUCCESS` dengan providernya.
     Keputusan saya: event baru atau flag di cookie federasi tidak sebanding manfaatnya.

6. **Halaman login.**
   - **Kapan layout "email dulu" dipakai: tidak berubah**, yaitu kalau ada provider aplikasi yang
     memiliki domain (`usesHomeRealmDiscovery`). Setelan ini hanya berlaku di layout itu. Keputusan saya:
     - Di layout tombol, user sudah memilih provider sendiri.
     - Aplikasi dengan satu provider non-lokal tanpa domain tetap langsung diarahkan ke provider itu.
     - UL360 punya Entra (domain internal) dan B2C (domain publik), jadi memakai layout "email dulu".
   - **Tautan "Sign in with a local account".** Kalau aplikasi punya provider tujuan **dan** provider
     `LOCAL`, layout "email dulu" menampilkan tautan ini di bawah form. Tautan membuka form akun lokal
     berisi email dan password (form yang sama dengan layout tombol), yang mengirim ke `/login/local`
     seperti sekarang.
   - Tanpa provider tujuan, tautan tidak ditampilkan, karena domain tidak dikenal sudah menuju langkah
     password lokal.
   - Teks halaman lain tidak berubah.

7. **Portal.**
   - Di bagian provider pada formulir aplikasi, di bawah pilihan default, ada pilihan
     "Unknown e-mail domains go to". Isinya "— (local accounts or error)" ditambah provider yang
     dicentang dan bukan `LOCAL`.
   - Keterangan singkatnya menjelaskan bahwa email dengan domain yang tidak terdaftar akan diarahkan ke
     provider ini.
   - Halaman detail aplikasi menampilkan setelan itu.
   - Berlaku untuk semua tipe aplikasi, termasuk SAML (UL360).

8. **Pemeriksaan domain saat SSO dan saat kembali dari provider** (pemilik repo memilih b).
   - **Masalahnya.** Vendor yang masuk ke UL360 lewat B2C mendapat sesi Hydra. Di `GET /login`, cabang
     `lr.skip` (`login.routes.ts`) hanya memeriksa bahwa provider sesi diizinkan untuk aplikasi itu.
     Callback federasi (`federation.routes.ts`) juga tidak memeriksa domain. Tanpa pemeriksaan
     tambahan, aplikasi lain yang memakai B2C tanpa setelan ini akan menerima vendor itu.
   - **Aturan.** Satu fungsi murni di `apps/backend-auth/src/domain/` menerima hasil pencarian domain
     (`api.homeRealm(email)`), daftar provider aplikasi, dan provider asal identitas. Fungsi itu
     mengizinkan identitas kalau salah satu syarat ini terpenuhi:
     - provider asal tidak memiliki domain di aplikasi ini (`hasEmailDomains` false). Provider seperti
       ini dipilih lewat tombol dan tidak pernah dibatasi domain, jadi perilakunya tidak berubah;
     - layout aplikasi bukan "email dulu";
     - domain email terdaftar ke provider asal itu dan aktif;
     - domain tidak terdaftar, dan provider asal adalah provider tujuan aplikasi.

     Selain itu identitas ditolak. Contohnya domain tidak dikenal di aplikasi tanpa setelan, atau
     domain yang terdaftar ke provider lain.
   - **Di cabang SSO (`lr.skip`).**
     - Email diambil dari profil identitas (`api.identity`).
     - Kalau ditolak: Hydra diminta mengautentikasi ulang, persis seperti
       `session_provider_not_allowed_reauth` sekarang. Alasan event: `session_domain_not_allowed_reauth`.
     - Kalau penolakan terjadi lagi saat login sudah dipaksa: `deny` dengan pesan `invalidDomain`,
       alasan `session_domain_not_allowed`.
   - **Di callback federasi.**
     - Setelah klaim tervalidasi dan sebelum `resolveIdentity`, email dari profil diperiksa dengan
       aturan yang sama.
     - Kalau ditolak: event `LOGIN_REJECTED` dengan alasan `email_domain_not_allowed`, lalu `deny` dengan
       pesan `invalidDomain`. Ini menutup jalan pintas lewat URL `/login/federate?provider=<b2c>` yang
       diketik langsung.
   - **Identitas tanpa email.** Domain tidak bisa diperiksa, jadi identitas diizinkan seperti sekarang,
       dan peringatan ditulis ke log. Keputusan saya: menolak di sini bisa memutus SSO yang sekarang
       berjalan.
   - **Biaya.** Satu panggilan `homeRealm` ke API internal per SSO atau callback, hanya untuk provider
     yang memiliki domain.

9. **Dokumentasi.** `docs/architecture.md`, bagian login dan home-realm, mendapat satu paragraf
   tentang setelan ini dan tautan akun lokal.

## Kriteria selesai

- **Tes unit `decideHomeRealm`:** semua cabang lama tetap, ditambah:
  - domain tidak dikenal + provider tujuan → federate (`login_hint` = email);
  - "Forgot password?" → reset ke URL provider tujuan, atau `noReset` kalau URL kosong;
  - aplikasi tanpa provider tujuan → perilaku lama, baik dengan maupun tanpa `LOCAL`.
- **Tes validasi:**
  - provider tujuan yang tidak ditugaskan ditolak;
  - provider tujuan bertipe `LOCAL` ditolak;
  - provider tujuan yang nonaktif ditolak;
  - provider tujuan yang dilepas ikut dikosongkan.
- **Tes API (integrasi):** setelan tersimpan, terbaca kembali, muncul di konteks login dan di riwayat
  konfigurasi.
- **Tes halaman login:**
  - tautan akun lokal muncul hanya kalau ada provider tujuan dan `LOCAL`;
  - layout tombol dan pengalihan langsung (satu provider) tidak berubah oleh setelan ini.
- **Tes portal:** pilihan muncul, hanya berisi provider yang dicentang dan bukan `LOCAL`, dan ikut
  dikosongkan saat provider dilepas.
- **Tes fungsi aturan domain** (poin 8): setiap syarat izin dan tolak di atas, termasuk identitas tanpa
  email.
- **Tes route:** cabang SSO dengan domain tidak dikenal di aplikasi tanpa setelan → autentikasi ulang,
  lalu `deny` kalau sudah dipaksa. Aplikasi dengan setelan → diterima. Callback dengan domain tidak
  dikenal di aplikasi tanpa setelan → `LOGIN_REJECTED` + `deny`.
- **Regresi:** semua tes API, auth, portal, dan gateway tetap hijau. Stack WSL `verify.sh` tetap lolos.

## Diserahkan ke pelaksana

- Nama route atau parameter untuk form akun lokal di layout "email dulu", misalnya
  `/login?login_challenge=…&local=1`.
- Teks persis label dan keterangan di portal.
- Apakah `passwordResetUrl` dikirim di semua entri provider atau hanya di provider tujuan.
