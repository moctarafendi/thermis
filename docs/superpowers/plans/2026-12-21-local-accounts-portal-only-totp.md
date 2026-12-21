# Akun lokal hanya untuk portal, dan MFA (TOTP) untuk akun lokal: rencana implementasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provider `LOCAL` hanya bisa dipakai untuk login ke portal admin, dan setiap login password
akun lokal diikuti kode TOTP (dengan pendaftaran, kode pemulihan, Reset MFA, dan script darurat).

**Architecture:**
- Bagian 1 (Task 1–4): aturan penugasan di `resolveReferences`, pengaman di
  `LoginPageService.loadLoginContext`, pembersihan data lama di seed, dan bagian provider di portal.
  Login app tidak berubah.
- Bagian 2 (Task 5–13): aturan TOTP murni di domain API, satu repository dan satu service baru di
  `login-support`, endpoint internal baru untuk login app, endpoint `reset-mfa` untuk portal, route
  MFA baru di login app dengan state "menunggu MFA" di cookie JWE.

**Tech Stack:** TypeScript, Express 5, Prisma 7 (PostgreSQL), Zod, Vitest, jose, Next.js/React (portal),
`qrcode-generator` (baru, login app).

**Spec:** `docs/superpowers/specs/2026-12-21-local-accounts-portal-only-totp-design.md`

## Global Constraints

**Nama dan nilai yang dipatok spec**
- Env API: `LOCAL_ACCOUNT_MFA` = `"required"` (default) | `"off"`.
- Kolom: `LocalAccount.totpSecretEnc TEXT NULL`, `totpEnabledAt TIMESTAMP(3) NULL`,
  `totpLastUsedStep INTEGER NULL`. Tabel `LocalAccountRecoveryCode` (`id`, `localAccountId` FK
  cascade, `codeHash`, `usedAt`, `createdAt`) + index `localAccountId`.
- Konteks enkripsi vault: `` `local-account-totp:${accountId}` ``.
- TOTP: SHA-1, 6 digit, periode 30 detik, secret 20 byte acak (Base32, 32 karakter), toleransi ±1
  langkah, hanya langkah `> totpLastUsedStep` yang diterima.
- Kode pemulihan: 10 buah, 16 karakter dari alfabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, ditampilkan
  `XXXX-XXXX-XXXX-XXXX`, dinormalkan (huruf besar, buang `-` dan spasi) lalu SHA-256 hex.
- `amr` saat lolos MFA: `["pwd", "otp"]` (juga untuk kode pemulihan).
- State "menunggu MFA": cookie JWE `${secure ? "__Host-" : ""}thermis_mfa`, berlaku 300 detik.
- Alasan kejadian: `mfa_invalid_code`, `mfa_locked`, `mfa_recovery_invalid`, `mfa_enrollment_required`,
  `mfa_enrollment_required_reauth` (pola `…_reauth` yang sudah ada).
- Audit: `local_account.mfa_enrolled`, `local_account.mfa_recovery_used`, `local_account.mfa_reset`.
- Izin `reset-mfa`: `identity-providers:write`.
- Pesan validasi penugasan: `` `'${name}' is the local account provider; local accounts can only sign in to the admin portal` ``.
- Aplikasi portal: `OAuthClient.hydraClientId === env.ADMIN_PORTAL_CLIENT_ID`.

**Aturan repo**
- Setiap migrasi Prisma baru punya file `apps/backend-api/prisma/manual/<yyyymmdd>_<nama>.sql`
  (idempoten, berisi `npx prisma migrate resolve --applied <migrasi>`, blok rollback);
  `test/manual-ddl.test.ts` memeriksanya.
- Teks UI dan halaman login app berbahasa Inggris. Login app: tanpa `<script>`, tanpa atribut
  `style`, tanpa handler `on…` (CSP `script-src 'none'`, `style-src 'self'`).
- Dependency dipin versi persis (tanpa `^`), seperti `package.json` yang ada.
- Commit: pesan berbahasa Indonesia, diakhiri `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  Commit hanya setelah pemilik repo setuju; push hanya bila diminta.
- Sebelum menyatakan selesai: `yarn typecheck`, `yarn lint:server`, `yarn workspace @thermis/portal lint`,
  `yarn format:check`, `yarn test`. Test integrasi (`RUN_INTEGRATION=1`, butuh stack) berjalan di job
  CI `integration`; lokal boleh dijalankan terhadap stack dev WSL (lihat `test/integration/harness.ts`).

## Review Focus

1. **Penyerang tahu password lalu menebak kode berulang kali** (password benar di antara tebakan):
   akun harus terkunci setelah `LOCAL_ACCOUNT_LOCKOUT_ATTEMPTS` kode salah. Test di Task 7.
2. **Kode yang sama dikirim dua kali bersamaan** (dua tab, atau replay): hanya satu yang lolos. Test
   di Task 6 (repository atomik) dan Task 7.
3. **Halaman MFA dibiarkan lebih dari 5 menit, atau cookie MFA dari login lain**: kembali ke form
   password dengan pesan "Your sign-in took too long. Enter your password again." Test di Task 10.
4. **Sesi SSO akun lokal yang dibawa ke aplikasi lain**: diminta login ulang sekali, lalu ditolak.
   Test di Task 2 (konteks login tanpa `LOCAL`) dan Task 11.
5. **Admin me-refresh halaman pendaftaran setelah memindai QR**: secret yang sama ditampilkan lagi.
   Test di Task 7 (`enroll` dua kali → secret sama) dan Task 10.

---

## Bagian 1: akun lokal hanya untuk portal

### Task 1: aturan penugasan `LOCAL` dan tanda `isAdminPortal`

**Files:**
- Modify: `apps/backend-api/src/domain/applications/application.rules.ts` (`resolveReferences`)
- Modify: `apps/backend-api/src/application/applications/application-command.service.ts` (`create`, `update`, `prepare`, `resolve`)
- Modify: `apps/backend-api/src/application/applications/application-query.service.ts` (`get`)
- Modify: `apps/backend-api/src/application/applications/application.mapper.ts` (`toApplicationDetail`)
- Modify: `apps/backend-api/src/composition-root.ts` (`createApplicationServices`)
- Modify: `packages/shared/src/dto.ts` (`ApplicationDetail`)
- Test: `apps/backend-api/test/domain/application.rules.test.ts`, `apps/backend-api/test/integration/applications.test.ts`

**Interfaces:**
- Produces: `resolveReferences(data: ApplicationData, catalog: CatalogReferences, opts: { isAdminPortal: boolean }): ResolvedReferences`
- Produces: `ApplicationCommandService` constructor param terakhir `adminPortalClientId: string`;
  `ApplicationQueryService` constructor param terakhir `adminPortalClientId: string`.
- Produces: `ApplicationDetail.isAdminPortal: boolean` (top-level).

- [ ] **Step 1: Tulis test domain yang gagal** di `application.rules.test.ts` (pakai fixture catalog yang
  sudah ada di file itu, tambah provider `{ id: "local", name: "Local Identity", type: "LOCAL", status: "ACTIVE" }`):

```ts
it("refuses the local account provider outside the admin portal", () => {
  const data = withProviders(["local"]);
  expect(() => resolveReferences(data, catalog, { isAdminPortal: false })).toThrow(
    expect.objectContaining({
      details: [
        {
          path: "identityProviders.providerIds.0",
          message: "'Local Identity' is the local account provider; local accounts can only sign in to the admin portal",
        },
      ],
    }),
  );
});
it("accepts the local account provider on the admin portal, and a portal without it", () => {
  expect(resolveReferences(withProviders(["local"]), catalog, { isAdminPortal: true }).providerIds).toEqual(["local"]);
  expect(resolveReferences(withProviders(["entra"]), catalog, { isAdminPortal: true }).providerIds).toEqual(["entra"]);
});
```

  (`withProviders` = helper lokal yang mengisi `identityProviders.providerIds`; sesuaikan bentuk
  `details` dengan cara `AppError.validation` diperiksa di test yang sudah ada.)

- [ ] **Step 2: Jalankan, pastikan gagal**
  Run: `yarn workspace @thermis/api vitest run test/domain/application.rules.test.ts`
  Expected: FAIL (argumen ketiga belum ada / tidak ada error).

- [ ] **Step 3: Implementasi.** Di loop `providerIds` `resolveReferences`, provider bertipe `LOCAL`
  dengan `!opts.isAdminPortal` menambah issue di atas. `ApplicationCommandService`:
  `create` memanggil `prepare(input, undefined, false)`; `update` menghitung
  `app.oauthClient?.hydraClientId === this.adminPortalClientId` dan meneruskannya lewat `prepare` ke
  `resolve`. `toApplicationDetail` menerima `adminPortalClientId` dan mengisi
  `isAdminPortal = oauthClient?.hydraClientId === adminPortalClientId`. Wiring dari
  `ctx.env.ADMIN_PORTAL_CLIENT_ID`. Perbarui pemanggil `resolveReferences` lain yang ditemukan
  `tsc` (test fixture).

- [ ] **Step 4: Test integrasi** di `applications.test.ts`: membuat aplikasi WEB dengan provider
  `LOCAL` → 400 dengan path `identityProviders.providerIds.0`; `GET` aplikasi portal (client
  `h.env.ADMIN_PORTAL_CLIENT_ID`) → `isAdminPortal: true`; aplikasi lain → `false`; `PUT` portal tanpa
  `LOCAL` → 200.

- [ ] **Step 5: Jalankan** `yarn workspace @thermis/api vitest run test/domain/application.rules.test.ts`
  dan `yarn typecheck`. Expected: PASS. (Integrasi: CI atau stack dev.)

- [ ] **Step 6: Commit** — `Aplikasi: provider LOCAL hanya boleh dipasang ke portal admin`

### Task 2: konteks login membuang `LOCAL` di luar portal

**Files:**
- Modify: `apps/backend-api/src/application/login-support/login-page.service.ts` (constructor, `loadLoginContext`)
- Modify: `apps/backend-api/src/composition-root.ts` (`new LoginPageService(...)`)
- Test: `apps/backend-api/test/application/login-page.service.test.ts`

**Interfaces:**
- Produces: `new LoginPageService(repository, vault, directory, allowInsecureDiscovery, log, adminPortalClientId: string)`

- [ ] **Step 1: Tulis test yang gagal** (repository palsu dengan `findLoginContext` yang mengembalikan
  provider `ENTRA_ID` dan `LOCAL`, keduanya `ACTIVE`):

```ts
it("drops the local account provider for every client except the admin portal", async () => {
  const svc = loginContextService(); // adminPortalClientId "thermis-admin-portal"
  const types = async (client: string) => ((await svc.loginContext(client)) as { providers: { type: string }[] }).providers.map((p) => p.type);
  expect(await types("other-app")).toEqual(["ENTRA_ID"]);
  expect(await types("thermis-admin-portal")).toEqual(["ENTRA_ID", "LOCAL"]);
});
```

- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/api vitest run test/application/login-page.service.test.ts`
- [ ] **Step 3: Implementasi** filter di `loadLoginContext` (setelah filter `ACTIVE`):
  `p.type !== "LOCAL" || clientId === this.adminPortalClientId`. Perbarui pemanggil constructor di
  test yang sudah ada.
- [ ] **Step 4: Jalankan lagi** — Expected: PASS.
- [ ] **Step 5: Commit** — `Login: konteks login tidak menawarkan akun lokal di luar portal`

### Task 3: seed melepas `LOCAL` dari aplikasi lain

**Files:**
- Create: `apps/backend-api/src/scripts/detach-local-provider.ts`
- Modify: `apps/backend-api/src/scripts/seed.ts` (dipanggil setelah aplikasi portal dibuat)
- Test: `apps/backend-api/test/integration/detach-local-provider.test.ts`

**Interfaces:**
- Produces: `detachLocalProvider(db: PrismaClient, adminPortalClientId: string): Promise<{ name: string; clientId: string | null; remainingProviders: number }[]>`
  — menghapus baris `ApplicationIdentityProvider` dengan provider bertipe `LOCAL` milik aplikasi yang
  client-nya bukan portal (termasuk aplikasi tanpa client), mengembalikan aplikasi yang terdampak.

- [ ] **Step 1: Tulis test integrasi yang gagal:** buat aplikasi A (provider `LOCAL` + Entra) dan B
  (hanya `LOCAL`) langsung lewat Prisma; panggil fungsi →
  `expect(result).toEqual(expect.arrayContaining([{ name: A, clientId: <A>, remainingProviders: 1 }, { name: B, clientId: <B>, remainingProviders: 0 }]))`;
  portal tetap punya `LOCAL`; panggilan kedua → `[]`.
- [ ] **Step 2: Jalankan, pastikan gagal** — `RUN_INTEGRATION=1 yarn workspace @thermis/api vitest run test/integration/detach-local-provider.test.ts` (stack dev) atau tandai untuk CI.
- [ ] **Step 3: Implementasi** fungsi dan panggilannya di seed. Log per aplikasi:
  `` `local accounts detached from '${name}' (${clientId ?? "no client"})` ``; bila `remainingProviders === 0`
  tambahkan `` ` — it has no sign-in method left` ``. Pakai fungsi `log` yang sudah ada di seed.
- [ ] **Step 4: Jalankan lagi** — Expected: PASS. `yarn typecheck` PASS.
- [ ] **Step 5: Commit** — `Seed: lepas akun lokal dari aplikasi selain portal`

### Task 4: portal — `LOCAL` hanya di aplikasi portal, plus dokumentasi Bagian 1

**Files:**
- Modify: `apps/frontend-portal/src/components/applications/form/providers-section.tsx`
- Modify: `apps/frontend-portal/src/components/applications/application-detail.tsx` (baris `<ProvidersSection form={form} />`)
- Test: `apps/frontend-portal/src/components/applications/identity-providers-section.test.tsx`
- Modify: `docs/api.md`, `docs/architecture.md`, `infra/nginx/README-STAGING.md`

**Interfaces:**
- Consumes: `ApplicationDetail.isAdminPortal` (Task 1).
- Produces: `ProvidersSection({ form, isAdminPortal = false }: { form: AppForm; isAdminPortal?: boolean })`

- [ ] **Step 1: Tulis test yang gagal** di `identity-providers-section.test.tsx`:

```tsx
it("hides local accounts outside the admin portal and explains why", () => {
  renderSection({ providerIds: [] }); // isAdminPortal default false
  expect(screen.queryByLabelText(/Local accounts/)).toBeNull();
  expect(screen.getByText("Local accounts sign in to the admin portal only.")).toBeTruthy();
});
it("offers local accounts on the admin portal", () => {
  renderSection({ providerIds: [] }, { isAdminPortal: true });
  expect(screen.getByLabelText(/Local accounts/)).toBeTruthy();
});
```

  (`renderSection` = helper yang memperluas `withForm` di file itu untuk meneruskan prop.)
- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/portal vitest run src/components/applications/identity-providers-section.test.tsx`
- [ ] **Step 3: Implementasi:** `available` membuang `type === "LOCAL"` bila `!isAdminPortal`, lalu
  tampilkan keterangan di atas dengan gaya `text-sm text-muted-foreground`. Detail meneruskan
  `isAdminPortal={app.isAdminPortal}`; wizard tidak berubah (default false).
- [ ] **Step 4: Jalankan lagi + lint** — `yarn workspace @thermis/portal vitest run …` dan `yarn workspace @thermis/portal lint`. Expected: PASS.
- [ ] **Step 5: Dokumentasi:** `docs/api.md` (`isAdminPortal`, aturan penugasan `LOCAL`);
  `docs/architecture.md` (akun lokal hanya untuk portal: aturan, pengaman konteks login, seed,
  catatan bahwa ini menggantikan sebagian rancangan unknown-domain-fallback);
  `infra/nginx/README-STAGING.md` (query pengecekan dari spec, Desain Bagian 1 poin 7).
- [ ] **Step 6: Commit** — `Portal: pilihan akun lokal hanya di aplikasi portal; dokumentasi`

---

## Bagian 2: MFA (TOTP) untuk akun lokal

### Task 5: aturan TOTP dan kode pemulihan (domain)

**Files:**
- Create: `apps/backend-api/src/domain/login/totp.ts`
- Test: `apps/backend-api/test/domain/totp.test.ts`

**Interfaces:**
- Produces:
  - `newTotpSecret(): string` — Base32 (RFC 4648, tanpa padding) dari 20 byte acak.
  - `totpStep(now: Date): number` — `Math.floor(now.getTime() / 30_000)`.
  - `totpCode(secret: string, step: number): string` — 6 digit, HOTP SHA-1 (RFC 4226 dynamic truncation).
  - `matchTotp(secret: string, code: string, now: Date, lastUsedStep: number | null): number | null` —
    langkah yang cocok di `[step-1, step+1]` dan `> lastUsedStep`, atau null; spasi di `code`
    diabaikan; perbandingan `timingSafeEqual`.
  - `otpauthUri(secret: string, email: string, issuer = "Thermis"): string`
  - `newRecoveryCodes(count = 10): string[]`, `normaliseRecoveryCode(input: string): string`,
    `hashRecoveryCode(code: string): string` (SHA-256 hex dari kode yang dinormalkan).

- [ ] **Step 1: Tulis test yang gagal** (vektor RFC 6238, secret ASCII `12345678901234567890` =
  Base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`, 6 digit terakhir):

```ts
const S = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
it.each([
  [59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"],
])("RFC 6238 vector at T=%i", (t, code) => expect(totpCode(S, totpStep(new Date(t * 1000)))).toBe(code));

it("accepts one step of clock drift and never an old or replayed step", () => {
  const now = new Date(1111111111 * 1000); // step 37037037
  expect(matchTotp(S, "081804", now, null)).toBe(37037036);
  expect(matchTotp(S, "050 471", now, null)).toBe(37037037);
  expect(matchTotp(S, "050471", now, 37037037)).toBeNull();
  expect(matchTotp(S, "000000", now, null)).toBeNull();
});
it("builds the otpauth URI", () =>
  expect(otpauthUri(S, "a@b.c")).toBe(`otpauth://totp/Thermis:a%40b.c?secret=${S}&issuer=Thermis&algorithm=SHA1&digits=6&period=30`));
it("makes 10 distinct formatted recovery codes and hashes them case- and dash-insensitively", () => {
  const codes = newRecoveryCodes();
  expect(codes).toHaveLength(10);
  expect(new Set(codes).size).toBe(10);
  for (const c of codes) expect(c).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}(-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}){3}$/);
  expect(hashRecoveryCode(codes[0]!.toLowerCase().replaceAll("-", " "))).toBe(hashRecoveryCode(codes[0]!));
});
it("makes 32-character Base32 secrets", () => expect(newTotpSecret()).toMatch(/^[A-Z2-7]{32}$/));
```

- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/api vitest run test/domain/totp.test.ts`
- [ ] **Step 3: Implementasi** dengan `node:crypto` saja (`createHmac("sha1")`, `randomBytes`,
  `randomInt` untuk karakter kode pemulihan, `timingSafeEqual`, `createHash("sha256")`). Base32
  encode/decode ditulis di file ini.
- [ ] **Step 4: Jalankan lagi** — Expected: PASS.
- [ ] **Step 5: Commit** — `Domain: aturan TOTP (RFC 6238) dan kode pemulihan`

### Task 6: skema, migrasi, DDL manual, dan repository MFA

**Files:**
- Modify: `apps/backend-api/prisma/schema.prisma` (`LocalAccount`, model baru `LocalAccountRecoveryCode`)
- Create: `apps/backend-api/prisma/migrations/20261222090000_local_account_totp/migration.sql`
- Create: `apps/backend-api/prisma/manual/20261222_local_account_totp.sql`
- Modify: `apps/backend-api/src/application/login-support/ports.ts` (`LocalAccountRow`, port baru)
- Create: `apps/backend-api/src/infrastructure/persistence/prisma-local-mfa.repository.ts`
- Modify: `apps/backend-api/src/infrastructure/persistence/prisma-login-support.repository.ts` (pilih `totpEnabledAt`; `findFederatedIdentity` juga mengembalikan `upstreamSubject`)
- Test: `apps/backend-api/test/manual-ddl.test.ts` (sudah ada, harus lolos), `apps/backend-api/test/integration/local-mfa.repository.test.ts`

**Interfaces:**
- Produces di `ports.ts`:

```ts
export interface LocalAccountRow { /* field lama */ totpEnabledAt: Date | null }
export interface LocalMfaState {
  id: string; email: string; status: string; failedAttempts: number; lockedUntil: Date | null;
  totpSecretEnc: string | null; totpEnabledAt: Date | null; totpLastUsedStep: number | null;
}
export interface LocalMfaRepository {
  findMfaState(accountId: string): Promise<LocalMfaState | null>;
  setPendingTotpSecret(accountId: string, secretEnc: string): Promise<void>;
  /** Atomic: stores `step` only when totpLastUsedStep is NULL or lower; false when another request won. */
  claimTotpStep(accountId: string, step: number): Promise<boolean>;
  /** One transaction: totpEnabledAt, totpLastUsedStep, old codes deleted, new hashes inserted, failedAttempts 0, lockedUntil NULL. */
  enableTotp(accountId: string, at: Date, step: number, recoveryCodeHashes: string[]): Promise<void>;
  /** Atomic: marks an unused code used. */
  useRecoveryCode(accountId: string, codeHash: string, at: Date): Promise<{ used: boolean; remaining: number }>;
  /** Clears the three columns and deletes the codes; null when the account does not exist. */
  resetTotp(accountId: string): Promise<{ email: string } | null>;
  findLocalAccountIdByEmail(email: string): Promise<string | null>;
  /** FederatedIdentity.id of the account under the LOCAL provider, or null before its first sign-in. */
  findLocalSubject(accountId: string): Promise<string | null>;
  /** Revokes the portal sessions of the administrator whose subject this is; returns how many. */
  revokeAdminSessions(subject: string, at: Date): Promise<number>;
  setSignInState(accountId: string, state: { failedAttempts: number; lockedUntil: Date | null }): Promise<void>;
  audit(actor: Actor, entry: AuditEntry): Promise<void>;
}
```

  `findFederatedIdentity` menambah `upstreamSubject: string` di hasilnya.

- [ ] **Step 1:** Ubah `schema.prisma`, jalankan `yarn workspace @thermis/api prisma migrate diff`
  (atau `prisma migrate dev --create-only` terhadap DB dev) untuk menghasilkan `migration.sql`; isinya
  harus setara dengan SQL di spec (Desain, Bagian 2, Data).
- [ ] **Step 2:** Tulis file DDL manual meniru `prisma/manual/20261208_federation_transaction_use.sql`
  (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, constraint FK di dalam `CREATE TABLE`,
  `CREATE INDEX IF NOT EXISTS`, `npx prisma migrate resolve --applied 20261222090000_local_account_totp`,
  rollback `DROP TABLE` + `ALTER TABLE … DROP COLUMN`).
- [ ] **Step 3: Jalankan** `yarn workspace @thermis/api prisma generate` lalu
  `yarn workspace @thermis/api vitest run test/manual-ddl.test.ts`. Expected: PASS.
- [ ] **Step 4: Tulis test integrasi repository yang gagal** (`local-mfa.repository.test.ts`):
  - `claimTotpStep` dua kali paralel dengan langkah yang sama → tepat satu `true`
    (`Promise.all`); langkah lebih kecil sesudahnya → `false`;
  - `useRecoveryCode` paralel untuk kode yang sama → tepat satu `used: true`, `remaining` turun satu;
  - `enableTotp` mengganti kode lama dan mengosongkan `failedAttempts`;
  - `resetTotp` mengosongkan kolom dan menghapus kode;
  - `revokeAdminSessions` hanya mengisi `revokedAt` sesi administrator dengan subject itu.
- [ ] **Step 5: Implementasi** `PrismaLocalMfaRepository`. `claimTotpStep` dan `useRecoveryCode`
  memakai `updateMany` dengan kondisi (`OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: step } }]`
  / `usedAt: null`) dan memeriksa `count === 1`. `audit` meniru `PrismaLocalAccountRepository.audit`.
- [ ] **Step 6: Jalankan** test integrasi (stack dev atau CI) dan `yarn typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** — `Database: kolom TOTP akun lokal dan kode pemulihan (dengan DDL manual)`

### Task 7: `LocalMfaService` dan perubahan `verifyLocal`

**Files:**
- Create: `apps/backend-api/src/application/login-support/local-mfa.service.ts`
- Modify: `apps/backend-api/src/application/login-support/sign-in.service.ts` (`verifyLocal`, `profile`, constructor)
- Modify: `apps/backend-api/src/config/env.ts` (`LOCAL_ACCOUNT_MFA`)
- Test: `apps/backend-api/test/application/local-mfa.service.test.ts`, `apps/backend-api/test/env.test.ts`

**Interfaces:**
- Consumes: Task 5 (domain TOTP), Task 6 (`LocalMfaRepository`).
- Produces:

```ts
export type MfaMode = "required" | "off";
export type MfaStage = "none" | "enroll" | "verify";
export type MfaCodeResult = { ok: true } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" };
export class LocalMfaService {
  constructor(
    repository: LocalMfaRepository,
    vault: { encrypt(p: string, c: string): string; decrypt(e: string, c: string): string },
    hydra: { revokeLoginSessions(p: { subject: string }): Promise<void> },
    lockout: LockoutPolicy,
    mode: MfaMode,
    now?: () => Date,
  );
  stageFor(account: { totpEnabledAt: Date | null }): MfaStage;
  enroll(accountId: string): Promise<{ secret: string; otpauthUri: string }>;           // 404 unknown/disabled, 409 enabled
  confirm(accountId: string, code: string): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "invalid_code" | "locked" }>;
  verify(accountId: string, code: string): Promise<MfaCodeResult>;
  recover(accountId: string, code: string): Promise<({ ok: true; remaining: number }) | Exclude<MfaCodeResult, { ok: true }>>;
  reset(accountId: string, actor: Actor): Promise<void>;                                 // 404 unknown
  resetByEmail(email: string, actor: Actor): Promise<void>;                              // script
  identityStatus(accountId: string): Promise<{ mfaRequired: boolean; mfaEnrolled: boolean }>;
}
```

  `SignInService` constructor mendapat param ke-4 `mfa: Pick<LocalMfaService, "stageFor" | "identityStatus">`.
  `LocalVerifyResult` sukses mendapat `mfa: MfaStage`; `failedAttempts` hanya direset bila
  `mfa === "none"`. `profile()` untuk identitas `LOCAL` menambah
  `mfaRequired` dan `mfaEnrolled` (dari `identityStatus(upstreamSubject)`).

- [ ] **Step 1: Tulis test unit yang gagal** (repository palsu in-memory, vault palsu `enc:${c}:${p}`,
  hydra palsu yang mencatat subject, `now` tetap, lockout `{ maxFailedSignIns: 5, lockMinutes: 15 }`):
  - `enroll` dua kali → secret sama; setelah aktif → `AppError` 409;
  - `confirm` kode salah → `{ ok: false, reason: "invalid_code" }` dan `failedAttempts` +1; kode benar →
    10 kode, `enableTotp` dipanggil, `revokeLoginSessions({ subject })` dipanggil bila subject ada;
  - `verify` dengan kode yang sama dua kali → kedua kalinya `invalid_code`;
  - **5 kode salah → `locked`, dan kode benar sesudahnya tetap `locked`** (Review Focus 1);
  - `recover` benar → `{ ok: true, remaining: 9 }`, kode yang sama lagi → `invalid_code`;
  - `reset` → `resetTotp`, `revokeLoginSessions`, `revokeAdminSessions`, audit
    `local_account.mfa_reset`;
  - mode `off`: `stageFor` → `"none"`.
- [ ] **Step 2: Tulis test `verifyLocal` yang gagal** (fake repository yang sudah dipakai test sign-in,
  atau baru di file yang sama): mode `required` + password benar → `failedAttempts` **tidak** direset
  dan `mfa` = `"enroll"` / `"verify"` sesuai `totpEnabledAt`; mode `off` → direset dan `mfa: "none"`.
  Tambah test env: `LOCAL_ACCOUNT_MFA` default `"required"`, `"off"` diterima, nilai lain ditolak.
- [ ] **Step 3: Jalankan, pastikan gagal** — `yarn workspace @thermis/api vitest run test/application/local-mfa.service.test.ts test/env.test.ts`
- [ ] **Step 4: Implementasi.** Urutan cek kode di `confirm`/`verify`/`recover`: akun tidak ada atau
  `DISABLED` → `invalid_code` (tidak membocorkan); terkunci (`lockedUntil > now`) → `locked`; belum
  terdaftar → `not_enrolled` (verify/recover) ; kode cocok (`matchTotp` + `claimTotpStep`, atau
  `useRecoveryCode`) → `setSignInState(0, null)`; tidak cocok → `afterFailedSignIn` lalu
  `setSignInState`, alasan `locked` bila baru terkunci. Audit `local_account.mfa_enrolled` (confirm) dan
  `local_account.mfa_recovery_used` (recover) dengan `SYSTEM_ACTOR`. Secret dan kode tidak pernah
  masuk log.
- [ ] **Step 5: Jalankan lagi** — Expected: PASS.
- [ ] **Step 6: Commit** — `API: layanan MFA akun lokal; password benar tidak lagi mengosongkan hitungan gagal saat MFA wajib`

### Task 8: endpoint internal untuk login app

**Files:**
- Modify: `apps/backend-api/src/api/controllers/internal.controller.ts`
- Modify: `apps/backend-api/src/composition-root.ts` (`InternalServices.localMfa`, wiring `LocalMfaService` dengan `ctx.hydra`, `ctx.vault`, `ctx.env.LOCAL_ACCOUNT_MFA`)
- Test: `apps/backend-api/test/integration/internal.test.ts`

**Interfaces:**
- Consumes: Task 7.
- Produces (semua `svc`-protected, body `accountId: z.string().uuid()`, `code: z.string().max(32)`):
  `POST /internal/v1/local/mfa/enroll` → `{ secret, otpauthUri }`;
  `POST /internal/v1/local/mfa/confirm` → hasil `confirm`;
  `POST /internal/v1/local/mfa/verify` → hasil `verify`;
  `POST /internal/v1/local/mfa/recover` → hasil `recover`;
  `POST /internal/v1/local/verify` → `mfa` di hasil sukses;
  `GET /internal/v1/identities/:subject` → `mfaRequired`, `mfaEnrolled` untuk `LOCAL`.
  Semua jawaban endpoint MFA memakai header `cache-control: no-store`.

- [ ] **Step 1: Perbarui test integrasi yang gagal** di `internal.test.ts`: test `local/verify` yang ada
  sekarang mengharapkan `mfa: "enroll"`; tambah alur: `enroll` → hitung kode dengan `totpCode` dari
  domain → `confirm` → 10 kode; `verify` dengan kode yang sama → `invalid_code`; `recover` dengan
  salah satu kode → `remaining: 9`; `identities/<subject lokal>` → `mfaEnrolled: true`; tanpa bearer → 401.
  Catatan: test penguncian password yang sudah ada (5× salah) harus tetap lolos.
- [ ] **Step 2: Implementasi** route dan wiring.
- [ ] **Step 3: Jalankan** test integrasi (stack dev atau CI) dan `yarn typecheck`. Expected: PASS.
- [ ] **Step 4: Commit** — `API internal: endpoint pendaftaran dan verifikasi MFA akun lokal`

### Task 9: `reset-mfa` di API manajemen dan script darurat

**Files:**
- Modify: `apps/backend-api/src/api/controllers/administrators.controller.ts`
- Modify: `apps/backend-api/src/application/administrators/local-account.service.ts` (`toLocalAccountRow` → `mfa`)
- Modify: `apps/backend-api/src/domain/administrators/administrator.ts` (`LocalAccount.totpEnabledAt`)
- Modify: `apps/backend-api/src/infrastructure/persistence/prisma-local-account.repository.ts`
- Modify: `packages/shared/src/dto.ts` (`LocalAccountDto.mfa: "ACTIVE" | "NOT_ENROLLED"`)
- Modify: `apps/backend-api/src/composition-root.ts` (`createAdministratorServices` mendapat `localMfa`; satu `LocalMfaService` dipakai bersama dengan Task 8)
- Create: `apps/backend-api/src/scripts/reset-local-mfa.ts`
- Modify: `apps/backend-api/package.json` (script `reset-local-mfa`), `apps/backend-api/tsup.config.ts` (entry)
- Test: `apps/backend-api/test/integration/admins.test.ts`

**Interfaces:**
- Consumes: `LocalMfaService.reset`, `resetByEmail` (Task 7).
- Produces: `POST /administrators/local-accounts/:id/reset-mfa` (`identity-providers:write`) → `{ ok: true }`.
  Script: `node dist/scripts/reset-local-mfa.js <email>` di container api (dev: `yarn workspace @thermis/api reset-local-mfa <email>`).

- [ ] **Step 1: Test integrasi yang gagal** di `admins.test.ts`: daftar akun lokal menampilkan
  `mfa: "NOT_ENROLLED"`; setelah `enableTotp` langsung lewat Prisma → `"ACTIVE"`; `reset-mfa` oleh
  admin tanpa `identity-providers:write` → 403; oleh Super Admin → 200, kolom kosong, audit
  `local_account.mfa_reset`; id tidak dikenal → 404.
- [ ] **Step 2: Implementasi** route, DTO, mapper, dan script. Script: baca email dari `argv[2]`, keluar
  kode 1 dengan pesan bila kosong atau akun tidak ada, memakai `createAppContext`/pola `reconcile.ts`,
  memanggil `resetByEmail(email, SYSTEM_ACTOR)`, mencetak `` `MFA reset for ${email}` ``.
- [ ] **Step 3: Jalankan** test integrasi, `yarn typecheck`, dan `yarn workspace @thermis/api build`
  (memastikan `dist/scripts/reset-local-mfa.js` dibuat). Expected: PASS.
- [ ] **Step 4: Commit** — `API: Reset MFA akun lokal dan script darurat`

### Task 10: login app — langkah MFA setelah password

**Files:**
- Modify: `apps/backend-auth/src/application/ports.ts` (`ManagementApi`)
- Modify: `apps/backend-auth/src/infrastructure/internal-api.ts`
- Modify: `apps/backend-auth/src/api/cookies.ts` (`MfaPendingStore`)
- Modify: `apps/backend-auth/src/api/flow-kit.ts` (`mfaStore`, `acceptLocal`)
- Modify: `apps/backend-auth/src/api/routes/login.routes.ts` (`POST /login/local`)
- Create: `apps/backend-auth/src/api/routes/mfa.routes.ts`
- Modify: `apps/backend-auth/src/app.ts` (mount `mfaRoutes(deps, kit)` setelah `loginRoutes`)
- Modify: `apps/backend-auth/package.json` + `yarn.lock` (`qrcode-generator`, versi persis terbaru dari `yarn npm info qrcode-generator version`)
- Test: `apps/backend-auth/test/mfa.test.ts` (baru; salin harness Hydra/API palsu dari `test/flows.test.ts`), `apps/backend-auth/test/flows.test.ts` (fake API: tambah method baru)

**Interfaces:**
- Consumes: endpoint Task 8.
- Produces:

```ts
// ports.ts — ManagementApi
verifyLocal(...): Promise<{ ok: boolean; reason?: string; account?: {...}; providerId?: string | null; mfa?: "none" | "enroll" | "verify" }>;
mfaEnroll(accountId: string): Promise<{ secret: string; otpauthUri: string }>;
mfaConfirm(accountId: string, code: string): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "invalid_code" | "locked" }>;
mfaVerify(accountId: string, code: string): Promise<{ ok: true } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>;
mfaRecover(accountId: string, code: string): Promise<{ ok: true; remaining: number } | { ok: false; reason: "invalid_code" | "locked" | "not_enrolled" }>;
identity(subject): Promise<{ providerId; providerType; profile; mfaRequired?: boolean; mfaEnrolled?: boolean } | null>;

// cookies.ts
export interface MfaPending {
  challenge: string; accountId: string; email: string; displayName: string; providerId: string;
  remember: boolean; stage: "enroll" | "verify" | "codes_shown";
}
export class MfaPendingStore {
  constructor(secretB64: string, secure: boolean, ttlSeconds?: number /* 300 */);
  save(res: Response, p: MfaPending): Promise<void>;
  read(req: Request): Promise<MfaPending | null>; // null when absent, expired or undecryptable
  clear(res: Response): void;
}

// flow-kit.ts
acceptLocal(res: Response, challenge: string, account: { id: string; email: string; displayName: string },
  providerId: string, remember: boolean, amr: string[], clientId: string | null): Promise<void>;
// = resolveIdentity + profile lokal + acceptLogin (kode yang sekarang ada di POST /login/local)
```

  Route di `mfa.routes.ts` (semua memakai `?login_challenge=` / field `login_challenge`, CSRF di POST,
  `loginGate`, dan cookie MFA yang `challenge`-nya sama): `GET /login/mfa`, `POST /login/mfa/enroll`,
  `POST /login/mfa/verify`, `GET /login/mfa/recovery`, `POST /login/mfa/recovery`,
  `POST /login/mfa/continue`. POST dibatasi `rateLimit({ ...limitStore(deps, "login-mfa"), windowMs: env.LOCAL_LOGIN_RATE_LIMIT_WINDOW_SECONDS * 1000, limit: env.LOCAL_LOGIN_RATE_LIMIT_MAX })`.

  Teks yang dipatok:
  - kode salah: `"That code is not valid. Try again."`;
  - terkunci: pesan terkunci yang sudah ada di `POST /login/local`;
  - cookie tidak ada/kedaluwarsa/lain: halaman login dengan `"Your sign-in took too long. Enter your password again."`;
  - judul: `"Set up two-step verification"`, `"Two-step verification"`, `"Save your recovery codes"`;
  - tombol: `"Activate"`, `"Continue"`, `"I have saved these codes"`; tautan `"Use a recovery code"`;
  - sisa kode ≤ 3: `` `You have ${n} recovery codes left. Ask an administrator to reset two-step verification to get new ones.` ``

- [ ] **Step 1: Tulis test yang gagal** di `mfa.test.ts`:
  - `POST /login/local` dengan `mfa: "verify"` → 303 ke `/login/mfa?login_challenge=…`, cookie
    `thermis_mfa` di-set, **tidak** ada `acceptLogin`;
  - `mfa: "none"` → perilaku lama (amr `["pwd"]`) — test lama di `flows.test.ts` tetap lolos;
  - `GET /login/mfa` tahap enroll → memanggil `mfaEnroll("acc-1")`, HTML berisi
    `src="data:image/svg+xml;base64,` dan secret dalam kelompok 4 karakter; dipanggil lagi → secret
    sama (dari API palsu yang mengembalikan nilai sama);
  - `POST /login/mfa/enroll` kode salah → 401 dengan `"That code is not valid. Try again."`; kode benar →
    200 berisi 10 kode, lalu `POST /login/mfa/continue` → `acceptLogin` dengan `amr: ["pwd", "otp"]`,
    `remember` sesuai, cookie MFA dihapus;
  - `POST /login/mfa/verify` benar → `acceptLogin` amr `["pwd","otp"]`; `locked` → pesan terkunci;
  - `POST /login/mfa/recovery` benar dengan `remaining: 2` → halaman peringatan lalu continue;
  - tanpa cookie MFA, atau cookie dengan `challenge` lain → halaman login dengan pesan "took too long"
    (Review Focus 3);
  - POST tanpa CSRF → 403;
  - setiap halaman MFA tidak cocok `/<script|\sstyle=|\son[a-z]+=/i`.
- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/auth vitest run test/mfa.test.ts`
- [ ] **Step 3: Implementasi.** QR: `qrcode(0, "M")`, `addData(otpauthUri)`, `make()`,
  `createSvgTag({ cellSize: 4, margin: 2 })`, lalu base64 ke `<img alt="QR code" src="data:image/svg+xml;base64,…">`.
  Input kode: `inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9 ]*"`.
  Event: `LOGIN_FAILURE` dengan alasan dari Global Constraints. Halaman memakai `page()`/`html` yang ada.
- [ ] **Step 4: Jalankan** `yarn workspace @thermis/auth vitest run` (semua test auth) dan `yarn typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** — `Login app: langkah MFA (pendaftaran, kode, kode pemulihan) setelah password akun lokal`

### Task 11: login app — sesi SSO akun lokal yang belum mendaftar

**Files:**
- Modify: `apps/backend-auth/src/api/routes/login.routes.ts` (cabang `lr.skip`)
- Test: `apps/backend-auth/test/flows.test.ts` (describe `GET /login`)

**Interfaces:**
- Consumes: `identity()` dengan `mfaRequired`/`mfaEnrolled` (Task 10).

- [ ] **Step 1: Tulis test yang gagal**, meniru test "asks Hydra to re-authenticate once when the
  session's provider is not allowed, then denies": `state.identity = { providerId: "id-local",
  providerType: "LOCAL", profile: {...}, mfaRequired: true, mfaEnrolled: false }`, `skip: true` →
  303 ke URL re-auth dan event `LOGIN_REJECTED` alasan `mfa_enrollment_required_reauth`; dengan
  `prompt=login` di `request_url` → ditolak di Hydra dengan alasan `mfa_enrollment_required` dan pesan
  `"Two-step verification must be set up. Sign in again with your password."`; `mfaEnrolled: true` →
  diterima seperti biasa.
- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/auth vitest run test/flows.test.ts`
- [ ] **Step 3: Implementasi** setelah pemeriksaan domain di cabang skip, dengan pola
  `reauthenticationUrl` yang sama.
- [ ] **Step 4: Jalankan lagi** — Expected: PASS.
- [ ] **Step 5: Commit** — `Login app: sesi SSO akun lokal tanpa MFA diminta login ulang`

### Task 12: portal — status MFA dan Reset MFA

**Files:**
- Modify: `apps/frontend-portal/src/components/admin/administrators-view.tsx` (`LocalAccountsTab`, dialog "New local account")
- Modify: `apps/frontend-portal/src/lib/mutations/administrators.ts` (`useResetLocalAccountMfa`)
- Test: `apps/frontend-portal/src/lib/mutations/mutations.test.tsx`

**Interfaces:**
- Consumes: `LocalAccountDto.mfa`, `POST /administrators/local-accounts/:id/reset-mfa` (Task 9).
- Produces: `useResetLocalAccountMfa(): UseMutationResult<…, …, string /* account id */>` — meniru
  hook reset password yang ada (invalidate query akun lokal, toast sukses
  `"Two-step verification reset"`).

- [ ] **Step 1: Tulis test yang gagal** di `mutations.test.tsx` (meniru test mutasi akun lokal yang ada):
  `useResetLocalAccountMfa().mutate("acc-1")` memanggil `POST /api/administrators/local-accounts/acc-1/reset-mfa`.
- [ ] **Step 2: Jalankan, pastikan gagal** — `yarn workspace @thermis/portal vitest run src/lib/mutations/mutations.test.tsx`
- [ ] **Step 3: Implementasi** hook; di tabel: kolom **MFA** (`Active` / `Not enrolled`), aksi
  **Reset MFA** di menu baris hanya bila `mfa === "ACTIVE"` dan pengguna punya
  `identity-providers:write` (cara cek izin sama dengan aksi reset password), dialog konfirmasi berisi
  `"The account must set up an authenticator app at its next sign-in. Its current sessions are signed out."`;
  dialog "New local account" berisi keterangan `"The account must set up an authenticator app at its first sign-in."`.
- [ ] **Step 4: Jalankan** test portal dan `yarn workspace @thermis/portal lint`. Expected: PASS.
- [ ] **Step 5: Commit** — `Portal: status MFA dan Reset MFA untuk akun lokal`

### Task 13: konfigurasi, dokumentasi, dan verifikasi menyeluruh

**Files:**
- Modify: `infra/docker/docker-compose.yml` (service `api`: `LOCAL_ACCOUNT_MFA: ${LOCAL_ACCOUNT_MFA:-required}`)
- Modify: `.env.example` (dan `infra/nginx/staging.env.example` bila daftar env api ada di sana)
- Modify: `docs/api.md`, `docs/architecture.md`, `docs/database.md`, `docs/security-checklist.md`, `infra/nginx/README-STAGING.md`

- [ ] **Step 1: Konfigurasi** env di compose dan contoh env, dengan komentar: `off` mematikan TOTP
  sepenuhnya (saklar darurat).
- [ ] **Step 2: Dokumentasi** sesuai spec bagian "Dokumentasi": endpoint internal dan `reset-mfa`,
  `LocalAccountDto.mfa`; alur MFA dan saklar di arsitektur; kolom/tabel di database; checklist keamanan
  (MFA akun lokal ✅, risiko pendaftaran pertama, simpan kode pemulihan bootstrap di password vault tim,
  pindah `off`→`required` tidak mencabut sesi); README-STAGING: urutan rollout (query → Bagian 1 →
  DDL manual → Bagian 2 → admin bootstrap mendaftar) dan perintah script darurat
  `docker compose exec api node dist/scripts/reset-local-mfa.js <email>`.
- [ ] **Step 3: Verifikasi menyeluruh** — jalankan `yarn typecheck`, `yarn lint:server`,
  `yarn workspace @thermis/portal lint`, `yarn format:check`, `yarn test`, `yarn build`.
  Expected: semuanya lolos; catat setiap kegagalan apa adanya.
- [ ] **Step 4: Uji di stack dev WSL** (bangun ulang api, auth, portal; DDL lewat migrasi otomatis dev):
  login portal dengan akun bootstrap → halaman pendaftaran → hitung kode dari secret yang tampil
  (`node -e` dengan `totpCode`) → kode pemulihan tampil → masuk portal; logout lalu login lagi → form kode;
  aplikasi lain yang punya Entra tidak lagi menawarkan akun lokal; Reset MFA dari portal → login
  berikutnya kembali ke pendaftaran.
- [ ] **Step 5: Commit** — `Konfigurasi dan dokumentasi MFA akun lokal`
