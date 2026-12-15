# Domain email tidak dikenal ke provider pilihan (per aplikasi): rencana implementasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Setiap aplikasi bisa memilih satu provider tujuan untuk email dari domain yang tidak terdaftar
(UL360 → B2C). Akun lokal tetap bisa dipakai lewat tautan sendiri, dan sesi SSO dari user domain tidak
dikenal tidak membuka aplikasi lain yang tidak memakai setelan ini.

**Architecture:**
- Satu kolom boolean di `ApplicationIdentityProvider` (sejajar dengan `isDefault`), dibawa sebagai
  `unknownDomainProviderId` lewat DTO, aturan domain, snapshot, dan repository API.
- Konteks login memberi tanda `unknownDomainFallback` di setiap provider.
- Di login app, keputusan murni di `home-realm.ts` (`decideHomeRealm` dan `sessionDomainAllowed`) dipakai
  oleh `/login/identify`, cabang SSO `GET /login`, dan callback federasi.

**Tech Stack:** TypeScript, Express 5, Prisma 7 (PostgreSQL), Zod, Vitest, Next.js/React (portal).

**Spec:** `docs/superpowers/specs/2026-12-15-unknown-domain-fallback-design.md`

## Global Constraints

**Nama**
- Kolom Prisma: `ApplicationIdentityProvider.isUnknownDomainFallback Boolean @default(false)`.
  Migrasi: `apps/backend-api/prisma/migrations/20261215120000_unknown_domain_fallback/`.
- Field formulir dan DTO: `identityProviders.unknownDomainProviderId?: string` (uuid), sejajar dengan
  `defaultProviderId`.
- Snapshot riwayat konfigurasi: `unknownDomainProvider: string | null`.
- Entri provider di konteks login: tambahan `unknownDomainFallback: boolean` dan
  `passwordResetUrl: string | null`, di **semua** entri (keputusan saya, dari "Diserahkan ke
  pelaksana" di spec).

**Pesan validasi (bahasa Inggris, seperti pesan lain)**
- Shared, di path `identityProviders.unknownDomainProviderId`:
  `Unknown-domain provider must be one of the assigned providers`.
- API rules, di path yang sama:
  - `'<name>' is the local account provider; unknown e-mail domains cannot go to it`;
  - `'<name>' is disabled`.

**Alasan event dan penolakan**
- SSO ditolak: `session_domain_not_allowed_reauth`, lalu `session_domain_not_allowed` (`deny`).
- Callback ditolak: `email_domain_not_allowed` (`deny`; `gate.deny` sudah mencatat event-nya, jadi jangan
  dicatat dua kali).

**Pesan ke user**
- Penolakan karena domain memakai `MESSAGES.invalidDomain`.
- Tautan akun lokal berteks `Sign in with a local account` dan mengarah ke
  `/login?login_challenge=<c>&local=1`.

**Perilaku dan aturan repo**
- Aplikasi tanpa setelan ini berperilaku persis seperti sekarang. Tes yang ada tetap lolos tanpa
  mengubah apa yang diuji. Kalau ada fixture yang perlu jawaban `homeRealm` agar SSO tetap diterima,
  boleh diberi jawaban itu.
- Kapan layout "email dulu" dipakai tidak berubah (`usesHomeRealmDiscovery`).
- Commit hanya setelah pemilik repo bilang "commit". Langkah "Commit" berarti: siapkan, tunjukkan,
  lalu tunggu.

## Review Focus

1. **Provider tujuan dilepas dari aplikasi lewat API**, tanpa formulir portal. Server harus menolak
   (shared validation), bukan diam-diam menyimpan tujuan yang tidak ditugaskan. Uji di Task 1:
   `rejects an unknown-domain provider that is not assigned`.
2. **Dua tujuan dalam satu aplikasi** (data lama atau tulisan paralel). Repository menulis ulang
   baris-baris itu sehingga paling banyak satu bernilai true. Uji di Task 1, integrasi: dua kali simpan
   dengan tujuan berbeda, lalu hanya satu baris bernilai true.
3. **Email dari domain terdaftar tetapi nonaktif saat SSO.** Harus ditolak walaupun aplikasi punya
   provider tujuan. Uji di Task 3: kasus `inactive_domain` di `sessionDomainAllowed`.
4. **Huruf besar atau spasi di email profil** (`Budi@VendorX.com `). Pencarian domain harus memakai
   email yang dinormalisasi oleh `homeRealm`, sehingga hasilnya sama dengan email huruf kecil. Uji di
   Task 3: route SSO dengan email berhuruf besar → diterima di aplikasi dengan provider tujuan.
5. **Halaman `?local=1` di aplikasi tanpa provider `LOCAL`.** Tidak boleh menampilkan form password.
   Halaman biasa ditampilkan. Uji di Task 2.

---

### Task 1: Data, validasi, API, dan konteks login

**Files:**
- Modify: `apps/backend-api/prisma/schema.prisma` (model `ApplicationIdentityProvider`)
- Create: `apps/backend-api/prisma/migrations/20261215120000_unknown_domain_fallback/migration.sql`
- Modify: `packages/shared/src/applications.ts` (skema `identityProviders` dan pengecekan di sekitar baris 310), `packages/shared/src/dto.ts` (`identityProviders` di detail aplikasi)
- Modify: `apps/backend-api/src/domain/applications/application.ts` (`CatalogReferences.providers` + `type`), `application.rules.ts` (`resolveReferences`), `application.snapshot.ts`
- Modify: `apps/backend-api/src/application/applications/application.mapper.ts`, `apps/backend-api/src/infrastructure/persistence/prisma-application.repository.ts` (tulis baris + `isUnknownDomainFallback`; muat `type` untuk katalog)
- Modify: `apps/backend-api/src/infrastructure/persistence/prisma-login-support.repository.ts` (`findLoginContext`: `isUnknownDomainFallback`, `passwordResetUrl`), `apps/backend-api/src/application/login-support/login-page.service.ts` (`loadLoginContext`)
- Test: `packages/shared/test/applications.test.ts`, `apps/backend-api/test/domain/application.rules.test.ts`, `apps/backend-api/test/integration/applications.test.ts`, `apps/backend-api/test/integration/internal.test.ts`

**Interfaces:**
- Produces:
  - `identityProviders.unknownDomainProviderId?: string` di formulir dan DTO detail;
  - snapshot `unknownDomainProvider`;
  - di respons `GET /internal/v1/login-context?client_id=…`, setiap entri `providers[]` membawa
    `unknownDomainFallback: boolean` dan `passwordResetUrl: string | null`.

- [ ] **Step 1: Tulis tes (merah).**
  - **`packages/shared/test/applications.test.ts`:**
    - `rejects an unknown-domain provider that is not assigned`: issue di
      `identityProviders.unknownDomainProviderId` dengan pesan dari Global Constraints.
    - `accepts an unknown-domain provider among the assigned ones`.
  - **`apps/backend-api/test/domain/application.rules.test.ts`:**
    - `refuses the local provider as unknown-domain provider`;
    - `refuses a disabled unknown-domain provider`;
    - `accepts a DRAFT unknown-domain provider`.

    Katalog di tes ini sekarang membawa `type`.
  - **`apps/backend-api/test/integration/applications.test.ts`:**
    - `stores and returns the unknown-domain provider`: buat aplikasi dengan dua provider dan tujuan B;
      detail mengembalikan `unknownDomainProviderId === B`; riwayat konfigurasi memuat
      `unknownDomainProvider`.
    - `keeps at most one unknown-domain provider`: perbarui ke tujuan A; tepat satu baris
      `isUnknownDomainFallback = true` di DB.
  - **`apps/backend-api/test/integration/internal.test.ts`:**
    - `login context marks the unknown-domain provider`: entri provider tujuan berisi
      `unknownDomainFallback: true` dan `passwordResetUrl` dari provider; entri lain
      `unknownDomainFallback: false`.

- [ ] **Step 2: Jalankan, pastikan merah.**
  - Run: `yarn workspace @thermis/shared test` dan `yarn workspace @thermis/api test`.
  - Untuk tes integrasi: `RUN_INTEGRATION=1` dengan Postgres dan Hydra di Docker, seperti job CI
    `integration`. Caranya dicatat di ledger.
  - Expected: tes baru FAIL (field tidak dikenal atau tidak tersimpan), tes lama hijau.

- [ ] **Step 3: Implementasi.**
  - **Migrasi:** `ALTER TABLE "ApplicationIdentityProvider" ADD COLUMN "isUnknownDomainFallback" BOOLEAN NOT NULL DEFAULT false;`.
    Nama tabel dan kolom harus sesuai pemetaan Prisma yang ada; cek dengan `prisma migrate diff`.
  - **Repository:** menulis `isUnknownDomainFallback: providerId === data.identityProviders.unknownDomainProviderId`
    di tempat yang sama dengan `isDefault` (baris sekitar 164).
  - **Mapper dan detail:** mengembalikan id provider yang bertanda, kalau ada.
  - **Konteks login:** `loadLoginContext` menambahkan kedua field dari Interfaces.

- [ ] **Step 4: Jalankan lagi.** Command sama seperti Step 2. Expected: semua hijau, termasuk `yarn typecheck`.

- [ ] **Step 5: Commit** (setelah "commit").
  Pesan: "Aplikasi bisa memilih provider untuk domain email tidak dikenal (data, validasi, konteks login)".

### Task 2: Keputusan "email dulu" dan tautan akun lokal (login app)

**Files:**
- Modify: `apps/backend-auth/src/application/ports.ts` (tipe entri `providers`: `unknownDomainFallback: boolean`, `passwordResetUrl: string | null`)
- Modify: `apps/backend-auth/src/domain/home-realm.ts` (`decideHomeRealm`)
- Modify: `apps/backend-auth/src/api/flow-kit.ts` (`renderLogin`: tautan dan mode `local`), `apps/backend-auth/src/api/routes/login.routes.ts` (`GET /login` membaca `local=1`)
- Test: `apps/backend-auth/test/home-realm.test.ts`, `apps/backend-auth/test/flows.test.ts`

**Interfaces:**
- Consumes: entri `providers` dari Task 1.
- Produces: `decideHomeRealm(hr, providers, action, typedEmail)` dengan signature yang sama.
  Untuk `unknown_domain` + provider `p` dengan `p.unknownDomainFallback`:
  - `login` → `{ kind: "federate", slug: p.slug, loginHint: typedEmail.trim().toLowerCase(), providerId: p.id }`;
  - `forgot` → `{ kind: "reset", url: passwordResetTarget(p.passwordResetUrl, p.type, email), providerId: p.id }`,
    atau `{ kind: "error", message: MESSAGES.noReset, reason: "password_reset_not_configured" }` kalau
    URL-nya null.

- [ ] **Step 1: Tulis tes (merah).**
  - Fixture provider di `home-realm.test.ts` mendapat `unknownDomainFallback: false` dan
    `passwordResetUrl: null`. Tambahkan `B2C_FALLBACK = { ...B2C, unknownDomainFallback: true, passwordResetUrl: "https://b2c.test/reset" }`.
  - Kasus:
    - `unregistered domain goes to the unknown-domain provider with login_hint`: hasil
      `federate`/`astra-b2c`/`budi@vendorx.com`. Juga dengan `LOCAL` di daftar: tetap `federate`, bukan
      `local`.
    - `forgot password for an unregistered domain goes to the unknown-domain provider's reset page`:
      URL memuat `login_hint=budi%40vendorx.com`. Kalau `passwordResetUrl` null → `noReset`.
    - `without an unknown-domain provider an unregistered domain behaves as before`: kasus lama, dengan
      dan tanpa `LOCAL`.
    - `an inactive domain is refused even with an unknown-domain provider`.
  - Di `flows.test.ts`:
    - `shows the local-account link when the app has an unknown-domain provider and local accounts`:
      HTML memuat `Sign in with a local account` dan `local=1`.
    - `no local-account link without an unknown-domain provider`.
    - `local=1 renders the e-mail and password form`: `action="/login/local"`, kolom `email` dan
      `password`.
    - `local=1 without a local provider shows the normal page` (Review Focus 5).
    - `identify with an unregistered domain redirects to the unknown-domain provider`: 303 ke
      `/login/federate?...provider=<slug>` dengan `login_hint`. Ikuti bentuk tes identify yang sudah ada
      (baris sekitar 274).

- [ ] **Step 2: Jalankan, pastikan merah.**
  Run: `yarn workspace @thermis/auth test`.
  Expected: tes baru FAIL, tes lama hijau.

- [ ] **Step 3: Implementasi.**
  - `decideHomeRealm`: cabang `unknown_domain` lebih dulu mencari provider dengan
    `unknownDomainFallback`.
  - `renderLogin(res, req, challenge, ctx, { ...opts, local?: boolean })`:
    - Di layout "email dulu", tampilkan tautan di bawah form kalau ada `LOCAL` dan provider bertanda.
    - Dengan `local: true` dan ada `LOCAL`, tampilkan form email+password yang sama dengan layout tombol,
      dengan tautan kembali ke halaman email.
  - `GET /login`: `local=1` diteruskan ke `renderLogin` hanya di jalur yang sekarang memanggilnya
    (setelah skip dan auto-redirect).

- [ ] **Step 4: Jalankan lagi.** Command sama. Expected: semua hijau.

- [ ] **Step 5: Commit** (setelah "commit").
  Pesan: "Login: domain tidak dikenal ke provider pilihan aplikasi; tautan akun lokal".

### Task 3: Pemeriksaan domain saat SSO dan callback federasi

**Files:**
- Modify: `apps/backend-auth/src/domain/home-realm.ts` (fungsi baru), `apps/backend-auth/src/api/routes/login.routes.ts` (cabang `lr.skip`), `apps/backend-auth/src/api/routes/federation.routes.ts` (setelah `mapProfile`, sebelum cek `expectedEmail`)
- Test: `apps/backend-auth/test/home-realm.test.ts`, `apps/backend-auth/test/flows.test.ts`

**Interfaces:**
- Consumes: `api.homeRealm(email)` (sudah ada), entri `providers` dari Task 1.
- Produces: `sessionDomainAllowed(hr: HomeRealmResult | null, providers: Providers, identityProviderId: string): boolean`
  di `home-realm.ts`. `hr` bernilai null kalau identitas tidak punya email. Hasilnya true kalau salah
  satu berlaku:
  - provider identitas tidak ada di `providers`, atau `hasEmailDomains` false (cek provider-allowed
    tetap tugas kode yang sudah ada);
  - `!usesHomeRealmDiscovery(providers)`;
  - `hr === null`, atau `hr.result === "invalid_email"`;
  - `hr.result === "ok"` dan `hr.provider.id === identityProviderId`;
  - `hr.result === "unknown_domain"` dan provider identitas bertanda `unknownDomainFallback`.

  Selain itu false, termasuk `inactive_domain`.

- [ ] **Step 1: Tulis tes (merah).**
  - Di `home-realm.test.ts`, `describe("sessionDomainAllowed")` dengan satu `it` per baris aturan di
    atas, ditambah:
    - `refuses an unregistered domain at a provider that is not the unknown-domain provider`;
    - `refuses a domain registered to another provider`;
    - `refuses an inactive domain` (Review Focus 3).
  - Di `flows.test.ts`:
    - `denies an SSO session from an unregistered domain at an app without an unknown-domain provider`:
      - `state.identity` = provider `id-b2c` (fixture `hasEmailDomains: true`), email
        `budi@vendorx.com`;
      - `state.homeRealm = { result: "unknown_domain" }`;
      - percobaan pertama: 303 dengan `prompt=login` dan event `LOGIN_REJECTED` alasan
        `session_domain_not_allowed_reauth`;
      - dengan `prompt=login` di `request_url`: 403 berisi `MESSAGES.invalidDomain`.
    - `accepts that SSO session at an app whose unknown-domain provider is the session's provider`,
      termasuk email berhuruf besar (Review Focus 4). `homeRealm` dipanggil dengan email profil, dan
      normalisasi tetap di API.
    - `does not look up the domain for a provider without e-mail domains`: `named("homeRealm")` kosong.
    - `refuses a federation callback whose e-mail domain is not allowed`: pakai mock `oidc` yang sudah
      ada (baris sekitar 327) untuk callback sukses dengan email `budi@vendorx.com` di aplikasi tanpa
      provider tujuan → `deny` dengan alasan `email_domain_not_allowed`, dan `acceptLogin` tidak
      dipanggil.
  - Tes SSO lama ("reuses the SSO session when its provider is allowed") tetap lolos. Kalau provider
    fixture-nya memiliki domain, beri `state.homeRealm` jawaban `ok` untuk provider itu (Global
    Constraints).

- [ ] **Step 2: Jalankan, pastikan merah.**
  Run: `yarn workspace @thermis/auth test`. Expected: tes baru FAIL.

- [ ] **Step 3: Implementasi.**
  - **Cabang `lr.skip`:** setelah cek provider-allowed, kalau provider identitas `hasEmailDomains` dan
    layout "email dulu":
    - `hr = email ? await api.homeRealm(email) : null`;
    - kalau `!sessionDomainAllowed(...)`: alur autentikasi ulang yang sama seperti
      `session_provider_not_allowed_reauth`, dengan alasan dan pesan dari Global Constraints.
    - Kalau tidak ada email: `logger.warn` dengan `providerId` dan `subject`, lalu lanjut (spec poin 8).
  - **Callback:** pemeriksaan sama, setelah `mapProfile`. Kalau ditolak:
    `deny(res, tx.challenge, clientId, "email_domain_not_allowed", MESSAGES.invalidDomain, gate.ctx.application)`.

- [ ] **Step 4: Jalankan lagi.** Run: `yarn workspace @thermis/auth test`. Expected: semua hijau.

- [ ] **Step 5: Commit** (setelah "commit").
  Pesan: "Login: sesi SSO dan callback dari domain yang tidak diizinkan aplikasi ditolak".

### Task 4: Portal dan dokumentasi

**Files:**
- Modify: `apps/frontend-portal/src/components/applications/application-form.tsx` (bagian provider, sekitar baris 424–460), `application-detail.tsx` (baris sekitar 75 dan tampilan detail)
- Create: `apps/frontend-portal/src/components/applications/identity-providers-section.test.tsx`
- Modify: `docs/architecture.md` (bagian login / home-realm)

**Interfaces:**
- Consumes: `identityProviders.unknownDomainProviderId` dari Task 1.

- [ ] **Step 1: Tulis tes portal (merah).** Gaya tesnya sama dengan `saml-section.test.tsx`.
  - `offers only checked, non-local providers as unknown-domain provider`: opsi pertama
    `— (local accounts or error)`.
  - `clears the unknown-domain provider when its provider is unchecked`.
  - `submits unknownDomainProviderId`.

- [ ] **Step 2: Jalankan, pastikan merah.**
  Run: `yarn workspace @thermis/portal test`. Expected: FAIL.

- [ ] **Step 3: Implementasi.**
  - Formulir: select berlabel `Unknown e-mail domains go to`, dengan keterangan
    `E-mail addresses whose domain is not registered are sent to this provider.`
  - Melepas centang provider ikut mengosongkan pilihan ini, sama seperti default.
  - Halaman detail menampilkan nama provider tujuan atau `—`.
  - `docs/architecture.md`: satu paragraf tentang setelan ini, tautan akun lokal, dan pemeriksaan SSO
    dan callback.

- [ ] **Step 4: Pemeriksaan akhir.**
  - Run: `yarn typecheck`, `yarn lint:server`, `yarn workspace @thermis/portal lint`, `yarn test`.
  - Tes integrasi API seperti Task 1, Step 2.
  - Stack WSL: `setup.sh`, lalu `verify.sh`.

  Expected: semua hijau, dan `verify.sh` menghasilkan `Result: 30 passed, 0 failed`.

- [ ] **Step 5: Commit** (setelah "commit").
  Pesan: "Portal: pilihan provider untuk domain email tidak dikenal; dokumen arsitektur".
