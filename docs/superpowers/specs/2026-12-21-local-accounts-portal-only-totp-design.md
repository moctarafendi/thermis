# Rancangan: akun lokal hanya untuk portal, dan MFA (TOTP) untuk akun lokal

Status: disetujui pemilik repo · 2026-12-21

## Tujuan dan alasan

Admin portal login lewat Hydra dan login app dengan dua cara: lewat IdP luar (Entra dan sebagainya)
atau dengan akun lokal Thermis (email + password). Admin yang login lewat IdP luar sudah terlindungi
MFA di IdP masing-masing. Akun lokal hanya dilindungi password, padahal akun lokal dipakai untuk
admin bootstrap dan akses darurat, yaitu akun dengan hak tertinggi.

Pemilik repo memutuskan dua hal:

1. **Akun lokal hanya dipakai untuk login ke portal admin.** Aplikasi lain tidak boleh menerima akun
   lokal.
2. **Semua akun lokal wajib MFA dengan TOTP** (kode 6 digit dari aplikasi autentikator, RFC 6238).

Keputusan 1 membuat keputusan 2 sederhana. Karena akun lokal hanya bisa masuk ke portal, "MFA untuk
semua akun lokal" sama dengan "MFA untuk login portal dengan akun lokal". Tidak perlu memeriksa
apakah sebuah akun lokal milik admin.

Keputusan 1 menggantikan sebagian rancangan `2026-12-15-unknown-domain-fallback-design.md`. Sasaran
"akun lokal tetap bisa dipakai di aplikasi yang punya setelan ini" dan anti-sasaran "admin atau akun
darurat tidak bisa lagi masuk ke aplikasi yang punya akun lokal" kini hanya berlaku untuk portal.

## Sasaran

- Provider `LOCAL` hanya bisa dipasang ke aplikasi portal admin (client ID `ADMIN_PORTAL_CLIENT_ID`,
  default `thermis-admin-portal`). Semua jalan masuk akun lokal di aplikasi lain tertutup:
  - form login lokal;
  - email dengan domain tidak terdaftar yang diarahkan ke akun lokal;
  - tautan "Sign in with a local account";
  - sesi SSO yang dibuat dengan akun lokal.
- Setiap login dengan password akun lokal diikuti kode TOTP. Akun yang belum mendaftar wajib
  mendaftar dulu di login berikutnya, sebelum login diterima.
- Sesi SSO yang dibuat tanpa TOTP tidak bisa dipakai untuk masuk ke portal setelah fitur aktif.
- Admin yang kehilangan HP bisa masuk dengan kode pemulihan, atau dibantu admin lain dengan
  "Reset MFA" di portal. Super Admin terakhir bisa dipulihkan dengan script di server.

## Bukan sasaran

- MFA untuk akun dari IdP luar. Itu urusan IdP masing-masing.
- Portal mewajibkan `amr` tertentu di ID token (step-up). Tidak dibutuhkan karena semua sesi akun
  lokal sudah lewat TOTP.
- Metode MFA lain (WebAuthn/passkey, SMS, email OTP).
- Admin mendaftar atau mengganti TOTP sendiri dari portal. Pendaftaran hanya terjadi di login app
  saat login; penggantian lewat "Reset MFA".
- Fitur "ganti password sendiri" untuk akun lokal (belum ada, tetap tidak ada).
- Migrasi Prisma untuk enum `AuthEventType`. Kejadian MFA dicatat dengan tipe yang sudah ada.

## Anti-sasaran

Ini dianggap gagal walaupun fiturnya jalan:

- Ada jalan masuk ke aplikasi selain portal dengan akun lokal, termasuk lewat sesi SSO.
- Ada jalan masuk ke portal dengan akun lokal tanpa TOTP saat `LOCAL_ACCOUNT_MFA=required`.
- Penyerang yang tahu password bisa menebak kode TOTP tanpa batas (misalnya karena password yang
  benar mengosongkan hitungan gagal).
- Kode TOTP atau kode pemulihan yang sama bisa dipakai dua kali.
- Secret TOTP atau kode pemulihan tersimpan atau tercatat di log dalam bentuk asli.
- Login dengan IdP luar berubah perilakunya.
- CSP login app harus dilonggarkan (sekarang `script-src 'none'`, `style-src 'self'`).

## Kondisi sekarang

- **Penugasan provider.** Tabel `ApplicationIdentityProvider` menghubungkan aplikasi dan provider.
  Validasi saat menyimpan aplikasi ada di `resolveReferences`
  (`apps/backend-api/src/domain/applications/application.rules.ts`). Aturannya: provider harus
  ada dan tidak `DISABLED`, dan provider untuk domain tidak dikenal tidak boleh `LOCAL`. Tidak ada
  batasan aplikasi mana yang boleh memakai `LOCAL`.
- **Seed** (`apps/backend-api/src/scripts/seed.ts`) membuat provider `local` (deskripsi "Built-in
  accounts for bootstrap and break-glass access"), akun lokal bootstrap
  (`BOOTSTRAP_ADMIN_EMAIL`), dan aplikasi portal dengan provider `local`. Seed dijalankan oleh
  service `api-migrate` di setiap `docker compose up` (kecuali `THERMIS_AUTO_SEED=false`).
- **Konteks login.** `LoginPageService.loginContext(clientId)`
  (`apps/backend-api/src/application/login-support/login-page.service.ts`) mengirim daftar provider
  aplikasi ke login app (cache 5 detik). Semua jalur akun lokal di login app bergantung pada adanya
  provider `LOCAL` di daftar itu:
  - `POST /login/local` (`apps/backend-auth/src/api/routes/login.routes.ts`);
  - keputusan "email dulu" untuk domain tidak dikenal (`apps/backend-auth/src/domain/home-realm.ts`);
  - tautan akun lokal di `renderLogin` (`apps/backend-auth/src/api/flow-kit.ts`);
  - pemakaian ulang sesi SSO (`lr.skip` di `GET /login`). Kalau provider sesi tidak dipasang di
    aplikasi, login app meminta Hydra login ulang (`reauthenticationUrl`, `prompt=login`) sekali.
    Kalau sudah dipaksa sekali, login ditolak.
- **Verifikasi password.** `SignInService.verifyLocal`
  (`apps/backend-api/src/application/login-support/sign-in.service.ts`), dipanggil login app lewat
  `POST /internal/v1/local/verify`. Password salah menambah `failedAttempts`. Setelah
  `LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS` (default 5) kali, akun dikunci selama
  `LOCAL_ACCOUNT_LOCKOUT_MINUTES`. **Password benar mengosongkan `failedAttempts`.**
- **Subject Hydra akun lokal.** Login app memanggil `resolveIdentity` dengan provider `local` dan
  `upstreamSubject = id akun lokal`. Subject-nya adalah `FederatedIdentity.id`. Login diterima dengan
  `amr: ["pwd"]`.
- **Portal mengenali admin** dari subject (`Administrator.subject`). Undangan diklaim lewat email
  terverifikasi (`apps/backend-api/src/application/auth/admin-sign-in.service.ts`).
- **Pengelolaan akun lokal di portal.** Menu Administrators, tab "Local accounts"
  (`apps/frontend-portal/src/components/admin/administrators-view.tsx`): daftar, buat, reset
  password, aktifkan atau nonaktifkan. Endpoint `/administrators/local-accounts…`, izin
  `identity-providers:read` / `identity-providers:write`. Setiap aksi tercatat di audit log
  (`local_account.created`, `local_account.password_reset`, dan seterusnya).
- **Alat yang sudah ada dan bisa dipakai ulang:**
  - vault AES-GCM di API (`apps/backend-api/src/security/vault.ts`, `encrypt(plaintext, context)`);
  - pencabutan sesi Hydra per subject (`HydraAdmin.revokeLoginSessions({ subject })`);
  - cookie terenkripsi JWE di login app (`TransactionStore` di `apps/backend-auth/src/api/cookies.ts`);
  - rate limit bersama di Redis (`limitStore`).
- **Aturan DBA** (`apps/backend-api/test/manual-ddl.test.ts`): setiap migrasi Prisma setelah setup
  awal harus punya file DDL manual di `apps/backend-api/prisma/manual/`.

## Pendekatan

### Membatasi akun lokal ke portal

- **A. Aturan penugasan + pengaman saat login (dipilih).** API menolak pemasangan `LOCAL` ke
  aplikasi selain portal, dan `loginContext` membuang `LOCAL` untuk client selain portal apa pun
  isi database. Penugasan tetap terlihat di halaman Applications, dan portal tetap bisa melepas
  `LOCAL` dari dirinya sendiri (misalnya production yang ingin admin hanya lewat Entra).
- **B. `LOCAL` otomatis aktif untuk portal dan tidak lewat tabel penugasan.** Ditolak: portal tidak
  bisa lagi mematikan akun lokal hanya untuk dirinya, dan perilakunya tersembunyi dari halaman
  Applications.
- **C. Hanya menyembunyikan pilihan di UI portal.** Ditolak: API dan data lama tetap mengizinkan.

### Kapan kode TOTP diminta

- **A. Di setiap login password akun lokal (dipilih).** Semua sesi SSO akun lokal otomatis sudah
  lewat TOTP. Dengan akun lokal yang hanya untuk portal, ini berarti setiap login portal dengan
  akun lokal.
- **B. Hanya saat login ke portal, dengan step-up di portal.** Ditolak: butuh pengecekan `amr` di
  portal dan bergantung pada perilaku Hydra saat sesi dipakai ulang. Lebih rumit tanpa manfaat
  tambahan, karena akun lokal sudah hanya untuk portal.

### Siapa yang wajib TOTP

- **Semua akun lokal aktif (dipilih pemilik repo).** Pilihan sebelumnya, "hanya akun lokal yang
  cocok dengan Administrator", tidak diperlukan lagi.

## Desain

### Bagian 1: akun lokal hanya untuk portal

1. **Mengenali aplikasi portal.** Aplikasi portal adalah aplikasi yang `OAuthClient.hydraClientId`-nya
   sama dengan `ADMIN_PORTAL_CLIENT_ID` dari env API.
2. **Aturan saat menyimpan aplikasi.** `resolveReferences` menerima informasi apakah aplikasi yang
   disimpan adalah portal. Untuk aplikasi baru (create) selalu bukan portal; aplikasi portal dibuat
   oleh seed. Kalau `providerIds` berisi provider bertipe `LOCAL` dan aplikasinya bukan portal,
   validasi gagal dengan path `identityProviders.providerIds.<i>` dan pesan
   `'<nama provider>' is the local account provider; local accounts can only sign in to the admin portal`.
   Melepas `LOCAL` dari portal tetap boleh.
3. **Pengaman saat login.** `LoginPageService` menerima `ADMIN_PORTAL_CLIENT_ID`. Di
   `loadLoginContext`, provider bertipe `LOCAL` dibuang dari `providers` kalau `clientId` bukan
   portal. Tidak ada perubahan di login app untuk bagian ini. Jalur yang terdampak:
   - form lokal: `POST /login/local` menolak dengan pesan yang sudah ada ("Local accounts are not
     allowed for this application.");
   - "email dulu" dengan domain tidak dikenal: menjadi `invalidDomain` (atau provider fallback,
     kalau aplikasi punya);
   - tautan akun lokal tidak muncul;
   - sesi SSO akun lokal di aplikasi lain: provider sesi tidak dipasang, jadi login app meminta
     login ulang sekali dengan pilihan login aplikasi itu (mekanisme yang sudah ada).
4. **Data aplikasi untuk portal.** DTO detail aplikasi mendapat field `isAdminPortal: boolean`.
5. **Portal.** Di bagian "Identity providers" (`identity-providers-section.tsx`, dipakai di wizard
   pembuatan dan di halaman detail), provider bertipe `LOCAL` hanya ditampilkan kalau
   `isAdminPortal` bernilai true. Di aplikasi lain muncul satu baris keterangan: "Local accounts
   sign in to the admin portal only." Daftar aplikasi (kolom provider) tidak berubah.
6. **Data lama.** Seed melepas `LOCAL` dari semua aplikasi selain portal (hapus baris
   `ApplicationIdentityProvider` yang bersangkutan). Langkah ini idempoten: kalau tidak ada yang
   dilepas, tidak ada log. Untuk setiap aplikasi yang terdampak, seed menulis satu baris log dengan
   nama dan client ID aplikasinya. Kalau aplikasi itu jadi tidak punya provider sama sekali, seed
   menulis peringatan bahwa aplikasi itu tidak bisa dipakai login sampai diberi provider lain.
   Kalau `LOCAL` adalah provider default aplikasi itu, aplikasi itu jadi tanpa default; login page
   sudah menangani keadaan tanpa default. Pengaman di poin 3 tetap menutup jalan masuk walaupun
   seed dimatikan (`THERMIS_AUTO_SEED=false`); hanya tampilan di portal yang akan menolak
   penyimpanan aplikasi tersebut sampai `LOCAL` dilepas manual.
7. **Query pengecekan sebelum deploy** (dicantumkan di dokumentasi). Ganti `thermis-admin-portal`
   kalau `ADMIN_PORTAL_CLIENT_ID` di lingkungan itu berbeda:

   ```sql
   SELECT a.name, oc."hydraClientId"
   FROM "ApplicationIdentityProvider" aip
   JOIN "IdentityProvider" ip ON ip.id = aip."providerId" AND ip.type = 'LOCAL'
   JOIN "Application" a ON a.id = aip."applicationId"
   LEFT JOIN "OAuthClient" oc ON oc."applicationId" = a.id
   WHERE oc."hydraClientId" IS DISTINCT FROM 'thermis-admin-portal';
   ```

### Bagian 2: MFA (TOTP) untuk akun lokal

#### Data

Satu migrasi Prisma, `…_local_account_totp`, ditambah file DDL manual
`prisma/manual/<tanggal>_local_account_totp.sql`. File manual itu idempoten (`ADD COLUMN IF NOT
EXISTS`, `CREATE TABLE IF NOT EXISTS`), berisi perintah `prisma migrate resolve --applied …`, dan
blok rollback, mengikuti contoh file manual yang ada.

```sql
ALTER TABLE "LocalAccount"
  ADD COLUMN "totpSecretEnc"    TEXT,          -- secret Base32, dienkripsi vault
  ADD COLUMN "totpEnabledAt"    TIMESTAMP(3),  -- NULL = belum aktif
  ADD COLUMN "totpLastUsedStep" INTEGER;       -- langkah 30 detik terakhir yang diterima

CREATE TABLE "LocalAccountRecoveryCode" (
  "id"             UUID NOT NULL,
  "localAccountId" UUID NOT NULL,
  "codeHash"       TEXT NOT NULL,              -- SHA-256 (hex) dari kode yang dinormalkan
  "usedAt"         TIMESTAMP(3),
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LocalAccountRecoveryCode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LocalAccountRecoveryCode_localAccountId_fkey"
    FOREIGN KEY ("localAccountId") REFERENCES "LocalAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "LocalAccountRecoveryCode_localAccountId_idx" ON "LocalAccountRecoveryCode"("localAccountId");
```

Arti kolom:

| `totpSecretEnc` | `totpEnabledAt` | Status |
|---|---|---|
| NULL | NULL | Belum mendaftar |
| terisi | NULL | Sedang mendaftar: secret sudah dibuat, menunggu kode pertama |
| terisi | terisi | Aktif |

- Semua kolom boleh NULL tanpa default, jadi baris lama tidak berubah dan tidak perlu backfill.
- Secret dienkripsi dengan konteks `local-account-totp:<id akun>`, sehingga ciphertext tidak bisa
  dipindah ke akun lain.
- Kode pemulihan: 16 karakter acak dari alfabet Base32 tanpa karakter yang mirip, ditampilkan
  sebagai `XXXX-XXXX-XXXX-XXXX` (sekitar 80 bit). Sebelum di-hash, kode dinormalkan: huruf besar,
  tanda `-` dan spasi dibuang. SHA-256 cukup karena kodenya acak dan panjang.
- Tidak ada kolom baru untuk hitungan kode salah: memakai `failedAttempts` dan `lockedUntil`.

#### Aturan TOTP (domain, tanpa I/O)

File baru `apps/backend-api/src/domain/login/totp.ts`:

- Parameter RFC 6238 standar yang didukung semua aplikasi autentikator: SHA-1, 6 digit, langkah 30
  detik, secret 20 byte acak.
- Kode diterima untuk langkah sekarang ±1 (toleransi jam ±30 detik).
- Kode hanya diterima kalau langkahnya lebih besar dari `totpLastUsedStep`. Penyimpanan langkah
  dilakukan atomik (`UPDATE … WHERE totpLastUsedStep IS NULL OR totpLastUsedStep < $step`), sehingga
  dua permintaan bersamaan dengan kode yang sama tidak bisa sama-sama lolos.
- Perbandingan kode memakai `timingSafeEqual`.
- URI `otpauth://totp/Thermis:<email>?secret=…&issuer=Thermis&algorithm=SHA1&digits=6&period=30`.
  Label issuer mengikuti nama produk; pembangun boleh membuatnya dari env bila sudah ada nama
  tampilan di config.
- Pembuatan dan normalisasi kode pemulihan.

#### Aturan percobaan gagal

- Kalau `LOCAL_ACCOUNT_MFA=required`, password yang benar **tidak** lagi mengosongkan
  `failedAttempts`. Hitungan baru dikosongkan setelah kode TOTP atau kode pemulihan diterima.
  Tanpa aturan ini, penyerang yang tahu password bisa menebak kode tanpa batas (benar-salah-salah-
  benar…).
- Kode TOTP atau kode pemulihan yang salah menambah `failedAttempts` dan memakai aturan penguncian
  yang sama dengan password (`afterFailedSignIn`).
- Akun yang terkunci menolak verifikasi kode dengan alasan `locked`, sama seperti password.
- Rate limit per IP untuk langkah kode memakai batas login lokal yang sudah ada
  (`LOCAL_LOGIN_RATE_LIMIT_*`), dengan key store terpisah (`login-mfa`).

#### Env

- API: `LOCAL_ACCOUNT_MFA` = `required` (default) atau `off`.
  - `off` mematikan TOTP sepenuhnya: tidak ada pendaftaran, kode tidak diminta walaupun akun sudah
    mendaftar, perilaku `failedAttempts` kembali seperti sekarang. Ini saklar darurat.
  - Diteruskan di `infra/docker/docker-compose.yml` (service `api`) dan dijelaskan di
    `.env.example`.
- Login app tidak punya env baru. Ia mengikuti jawaban API.

#### API internal (dipanggil login app, bearer `INTERNAL_SERVICE_TOKEN`)

| Endpoint | Perubahan |
|---|---|
| `POST /internal/v1/local/verify` | Jawaban sukses mendapat `mfa: "none" \| "enroll" \| "verify"`. `none` hanya kalau `LOCAL_ACCOUNT_MFA=off` |
| `POST /internal/v1/local/mfa/enroll` | Baru. `{ accountId }` → `{ secret, otpauthUri }`. Membuat secret kalau belum ada; kalau sudah ada secret yang belum aktif, secret itu dipakai lagi, sehingga me-refresh halaman tidak mengubah QR. Ditolak (409) kalau TOTP sudah aktif |
| `POST /internal/v1/local/mfa/confirm` | Baru. `{ accountId, code }` → `{ ok: true, recoveryCodes: string[10] }` atau `{ ok: false, reason: "invalid_code" \| "locked" }`. Saat sukses: `totpEnabledAt` diisi, langkah disimpan, 10 kode pemulihan baru dibuat (yang lama dihapus), `failedAttempts` dikosongkan, dan **semua sesi login Hydra milik subject akun itu dicabut**, sebelum login diterima |
| `POST /internal/v1/local/mfa/verify` | Baru. `{ accountId, code }` → `{ ok: true }` atau `{ ok: false, reason: "invalid_code" \| "locked" \| "not_enrolled" }` |
| `POST /internal/v1/local/mfa/recover` | Baru. `{ accountId, code }` (kode pemulihan) → `{ ok: true, remaining: number }` atau `{ ok: false, reason: "invalid_code" \| "locked" \| "not_enrolled" }`. Kode ditandai `usedAt` secara atomik |
| `GET /internal/v1/identities/{subject}` | Untuk identitas bertipe `LOCAL`, jawaban mendapat `mfaEnrolled: boolean` dan `mfaRequired: boolean` |

Subject akun lokal untuk pencabutan sesi adalah `FederatedIdentity.id` dengan provider `local` dan
`upstreamSubject = id akun`. Kalau identitasnya belum ada (login pertama kali), tidak ada yang
dicabut.

#### API manajemen (portal)

- `POST /administrators/local-accounts/{id}/reset-mfa`, izin `identity-providers:write` (sama
  dengan reset password). Efeknya:
  - ketiga kolom TOTP dikosongkan dan kode pemulihan dihapus;
  - sesi login Hydra milik subject akun itu dicabut;
  - sesi portal (`AdminSession`) milik Administrator yang terhubung ke subject itu dicabut;
  - audit `local_account.mfa_reset`.
- `LocalAccountDto` mendapat `mfa: "ACTIVE" | "NOT_ENROLLED"`.

#### Login app

Pencatatan kejadian memakai tipe yang sudah ada: `LOGIN_FAILURE` dengan alasan `mfa_invalid_code`,
`mfa_locked`, `mfa_recovery_invalid`; `LOGIN_SUCCESS` seperti sekarang. Pendaftaran tercatat di audit
log API (`local_account.mfa_enrolled`) dan pemakaian kode pemulihan di
`local_account.mfa_recovery_used`.

**Alur `POST /login/local` (berubah):**

1. Password diverifikasi seperti sekarang.
2. `mfa: "none"`: persis seperti sekarang.
3. `mfa: "enroll"` atau `"verify"`: login **belum** diterima. Login app menyimpan state
   "menunggu MFA" di cookie JWE (pola `TransactionStore`), berlaku 5 menit, berisi `challenge`,
   `accountId`, `remember`, tahap (`enroll` / `verify` / `codes_shown`). Lalu browser diarahkan ke
   `GET /login/mfa?login_challenge=…`.

**Route baru (`apps/backend-auth/src/api/routes/mfa.routes.ts`):**

| Route | Isi |
|---|---|
| `GET /login/mfa` | Tahap `enroll`: memanggil `/mfa/enroll`, menampilkan QR, secret dalam kelompok 4 karakter, dan form kode. Tahap `verify`: form kode 6 digit dan tautan "Use a recovery code" |
| `POST /login/mfa/enroll` | Kode benar → memanggil `/mfa/confirm`, tahap menjadi `codes_shown`, lalu menampilkan 10 kode pemulihan sekali saja beserta tombol "I have saved these codes". Kode salah → form yang sama dengan pesan error |
| `POST /login/mfa/verify` | Kode benar → login diterima. Kode salah → form dengan pesan error |
| `GET/POST /login/mfa/recovery` | Form kode pemulihan. Benar → login diterima. Kalau sisa kode ≤ 3, tampilkan peringatan singkat sebelum melanjutkan |
| `POST /login/mfa/continue` | Hanya dari tahap `codes_shown`: login diterima |

- **"Login diterima"**: `resolveIdentity`, lalu `acceptLogin` dengan `amr: ["pwd", "otp"]` (juga untuk
  kode pemulihan), lalu cookie MFA dihapus.
- Setiap POST memeriksa CSRF seperti route lain, memeriksa cookie MFA (ada, belum kedaluwarsa,
  `challenge` sama), dan menjalankan `loginGate` lagi. Cookie kedaluwarsa atau tidak cocok →
  kembali ke halaman login dengan pesan "Your sign-in took too long. Enter your password again."
- **QR** digambar di server dengan `qrcode-generator` (dependency baru di login app, tanpa
  dependency turunan) dan dikirim sebagai `<img src="data:image/svg+xml;base64,…">`. Ini sesuai
  `img-src 'self' https: data:` yang sudah ada, tanpa JavaScript dan tanpa style inline.
- Form kode: `inputmode="numeric"`, `autocomplete="one-time-code"`, `maxlength=6`, spasi
  diabaikan.

**Sesi SSO (`GET /login`, cabang `lr.skip`):**

Setelah pengecekan provider yang sudah ada, kalau identitas sesi bertipe `LOCAL` dan
`mfaRequired && !mfaEnrolled`, login app memaksa login ulang dengan `reauthenticationUrl`. Kalau
login ulang sudah pernah dipaksa, login ditolak dengan alasan `mfa_enrollment_required`. Login
ulang membawa admin ke form password, lalu ke pendaftaran.

Sesi lama dari akun yang sudah mendaftar tidak perlu dicek, karena semua sesi itu dicabut saat
pendaftaran selesai (`/mfa/confirm`).

#### Portal

- Tab "Local accounts": kolom **MFA** ("Active" / "Not enrolled") dan aksi **Reset MFA** di menu
  baris, di samping "Reset password", dengan dialog konfirmasi: "The account must set up an
  authenticator app at its next sign-in. Its current sessions are signed out." Hanya tampil untuk
  pemegang `identity-providers:write` dan hanya kalau MFA berstatus Active.
- Dialog "New local account": keterangan "The account must set up an authenticator app at its first
  sign-in."
- Mutasi `useResetLocalAccountMfa` di `apps/frontend-portal/src/lib/mutations/administrators.ts`.

#### Script darurat

`apps/backend-api/src/scripts/reset-local-mfa.ts <email>`: melakukan hal yang sama dengan
`reset-mfa` (termasuk pencabutan sesi) dan mencatat audit dengan actor sistem. Ini untuk Super Admin
terakhir yang terkunci. Didaftarkan sebagai script `reset-local-mfa` di
`apps/backend-api/package.json`, seperti `reconcile`. Pembangun memastikan script ini bisa dijalankan
di dalam container api production (image runtime mungkin tidak membawa `tsx`), lalu menuliskan
perintah persisnya di dokumentasi.

## Risiko yang diketahui dan diterima

- **Pendaftaran pertama dipercaya begitu saja.** Siapa pun yang pertama kali login dengan password
  akun yang belum mendaftar akan mendaftarkan HP-nya. Mitigasi: akun dibuat admin dengan password
  sementara yang dikirim lewat jalur terpisah, dan akun langsung dipakai. Dicatat di
  `docs/security-checklist.md`.
- **Pindah dari `off` ke `required`** tidak mencabut sesi yang dibuat selama `off`. Sesi itu berakhir
  sendiri dalam `REMEMBER_LOGIN_SECONDS` (default 8 jam). Dokumentasi menyarankan mencabut sesi
  akun lokal lewat halaman Security bila perlu.
- **Kode pemulihan bootstrap admin** harus disimpan tim di tempat aman (misalnya password vault).
  Dicatat di dokumentasi deploy.

## Pengujian

- **Domain TOTP:** vektor uji RFC 6238 (SHA-1), toleransi ±1 langkah, penolakan langkah lama,
  format URI, normalisasi kode pemulihan.
- **API, unit (`local-mfa.service`):**
  - enroll membuat secret lalu memakainya lagi;
  - confirm dengan kode benar mengaktifkan, membuat 10 kode, dan mencabut sesi;
  - kode salah menambah `failedAttempts` lalu mengunci;
  - password benar tidak mengosongkan hitungan saat `required`;
  - kode yang sama ditolak kedua kalinya;
  - kode pemulihan hanya sekali pakai;
  - `off` mengembalikan `mfa: "none"`.
- **API, integrasi:**
  - endpoint internal baru dan perubahan `local/verify` / `identities`;
  - `reset-mfa` beserta izin, audit, dan pencabutan sesi;
  - validasi penugasan `LOCAL` (aplikasi biasa ditolak, portal boleh, melepas dari portal boleh);
  - `loginContext` membuang `LOCAL` untuk client selain portal;
  - `manual-ddl.test.ts` lolos dengan file DDL baru.
- **Seed:** `LOCAL` dilepas dari aplikasi lain, portal tetap punya `LOCAL`, dijalankan dua kali
  tetap sama.
- **Login app:**
  - `mfa: none` tetap langsung diterima;
  - alur enroll (QR, kode salah, kode benar, kode pemulihan tampil, continue) dan alur verify;
  - recovery;
  - cookie kedaluwarsa atau `challenge` lain ditolak;
  - CSRF;
  - `amr` yang dikirim ke Hydra;
  - SSO `skip` dengan akun lokal yang belum mendaftar memaksa login ulang, lalu ditolak pada
    percobaan kedua;
  - halaman MFA tidak berisi `<script>`, atribut `style`, atau handler `on…`, sehingga tetap jalan di
    bawah CSP yang ada (test baru; `views.test.ts` sekarang hanya memeriksa escaping).
- **Portal:** bagian provider tidak menampilkan `LOCAL` di aplikasi biasa tetapi menampilkannya di
  portal; kolom MFA dan aksi Reset MFA beserta mutasinya.

## Dokumentasi

- `docs/api.md`: endpoint internal baru, `reset-mfa`, `isAdminPortal`, `mfa` di `LocalAccountDto`.
- `docs/architecture.md`: akun lokal hanya untuk portal, alur MFA, saklar `LOCAL_ACCOUNT_MFA`.
- `docs/database.md`: kolom dan tabel baru.
- `docs/security-checklist.md`: MFA akun lokal ✅, risiko pendaftaran pertama, penyimpanan kode
  pemulihan.
- `.env.example`: `LOCAL_ACCOUNT_MFA`.
- Dokumentasi staging (`infra/nginx/README-STAGING.md`): query pengecekan sebelum deploy, urutan
  DDL manual, cara menjalankan script darurat.

## Urutan pengerjaan dan rollout

1. **Bagian 1** dikerjakan dan di-commit lebih dulu. Ukurannya kecil dan bisa di-deploy sendiri.
2. **Bagian 2** dikerjakan setelahnya.
3. Saat deploy ke staging/production:
   - jalankan query pengecekan;
   - deploy Bagian 1;
   - DBA menjalankan DDL manual Bagian 2;
   - deploy Bagian 2;
   - admin bootstrap login, mendaftar TOTP, dan menyimpan kode pemulihan.

## Diserahkan ke pembangun

- Pembagian kode di dalam login app: satu file route baru atau sebagian ke `flow-kit.ts`, selama
  `login.routes.ts` tidak membengkak.
- Teks persis di halaman MFA (bahasa Inggris, mengikuti halaman login yang ada) dan susunan
  tampilannya, mengikuti `layout` di `apps/backend-auth/src/api/views.ts`.
- Nama port, repository, dan method di API, mengikuti pola `login-support` dan `administrators`.
- Apakah seed juga menulis audit log saat melepas `LOCAL`, kalau seed sudah punya cara menulis
  audit. Kalau tidak, cukup log.
- Nama timestamp migrasi dan file DDL manual.
