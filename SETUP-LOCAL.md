# Setup lokal & uji SSO Thermis (pengganti Duende)

Panduan ini membawa kamu dari nol sampai **user kantor `xxx@ai.astra.co.id` login ke App A lewat
Thermis**, lalu masuk ke App B tanpa login ulang (SSO). Client app ada di repo
`Aybis/dummy-dashboard` (`ory-app-a`, `ory-app-b`).

Semua langkah di bawah sudah dijalankan end-to-end di Postgres 16 + Hydra v26.2.0 dengan mock IdP
sebagai pengganti Azure (lihat [Skenario 1](#skenario-1--tanpa-azure-mock-idp-5-menit)).

---

## 1. Flow: dari diagram Duende ke Thermis

![Arsitektur Thermis SSO: Azure Entra ID / B2C ↔ Thermis ↔ client app](docs/images/thermis-architecture.png)

*Versi tema gelap: [`docs/images/thermis-architecture-dark.png`](docs/images/thermis-architecture-dark.png).*

| Diagram Duende | Di Thermis |
|---|---|
| Client App (2) → *Get Token* | App A/B → `GET http://localhost:4444/oauth2/auth` (Ory Hydra) |
| *Is Register?* → **No** → Skoruba (5) | Hydra menolak client yang tidak dikenal. Pendaftaran client = **portal Thermis** (`:3000`, menu *Applications*) |
| *Is Register?* → **Yes** → Astra Login (Duende) (6) | **Login app Thermis** (`:3001`) — halaman *e-mail first* |
| DB Duende | Postgres `thermis` (konfigurasi, domain, audit) + `thermis_hydra` (client, token, sesi) |
| AI HO/SO → Azure AD (7) | Domain e-mail (mis. `ai.astra.co.id`, grup `AIHO-SO`) dipetakan ke provider **Microsoft Entra ID** |
| AFFCO → Azure ADB2C (4) | Domain afiliasi (grup `AFFCO`) dipetakan ke provider **Azure AD B2C** |
| CMS (AFFCO User Management) (3) | Tidak berubah. CMS tetap membuat user B2C lewat API; Thermis hanya membaca |

```mermaid
sequenceDiagram
    autonumber
    actor U as User (budi@ai.astra.co.id)
    participant A as App A (SPA :5174)
    participant H as Ory Hydra (:4444)
    participant L as Thermis login (:3001)
    participant API as Thermis API (:4001 internal)
    participant MS as Azure AD / B2C
    participant G as Microsoft Graph
    U->>A: klik "Login dengan Thermis"
    A->>H: /oauth2/auth?client_id&redirect_uri&code_challenge (PKCE)
    H->>L: /login?login_challenge=...
    L->>U: form e-mail (Continue / Forgot password?)
    U->>L: budi@ai.astra.co.id
    L->>API: POST /internal/v1/home-realm
    API->>G: (opsional) user ada? GET /users?$filter=mail eq '...'
    API-->>L: domain → provider Entra ID, lookup=found
    L->>MS: authorize (login_hint=budi@ai.astra.co.id)
    U->>MS: password + MFA (Microsoft yang memeriksa password)
    MS->>L: /federation/callback/{slug}?code
    L->>MS: tukar code, validasi ID token
    L->>H: accept login (subject Thermis) + consent
    H->>A: /callback?code
    A->>H: POST /oauth2/token (code + code_verifier, tanpa secret)
    H-->>A: id_token + access_token
    A->>H: GET /userinfo
```

Dua hal yang berbeda dari bayangan awal:

1. **Password kantor tidak pernah diperiksa Thermis.** Thermis hanya menentukan *ke mana* user
   dikirim (berdasarkan domain e-mail), lalu memvalidasi token dari Microsoft. Form password di
   Thermis hanya untuk akun lokal (mis. `admin@thermis.local`).
2. **App A/B tidak memakai client secret.** Keduanya SPA (kode jalan di browser), jadi didaftarkan
   sebagai *public client* + PKCE. Secret di browser bukan rahasia. Jika aplikasi butuh
   `client_id + client_secret`, aplikasinya harus punya backend dan didaftarkan bertipe **WEB**.

### Port logika `Login.OnPost` Duende

| Duende | Thermis | Lokasi |
|---|---|---|
| `IsValidEmail(Input.Username)` → "Invalid email" | `normaliseEmail` → "Enter a valid e-mail address." | `packages/shared/src/identity-providers.ts` |
| `RegisteredDomains` tidak ada / `IsActive == false` → "Invalid email domain" | Tabel `EmailDomain` (`unknown_domain` / `inactive_domain`) | menu **E-mail domains** |
| `Group == "AIHO-SO"` → Azure AD, selain itu → B2C | Tiap domain menunjuk langsung ke provider; `groupLabel` disimpan sebagai label | `EmailDomain.providerId` |
| Graph `users?$filter=mail eq '…'` (AAD) | Graph `mail eq … or userPrincipalName eq …` | `apps/backend-api/.../directory-lookup.ts` |
| Graph `identities/any(…issuerAssignedId…)` (B2C) | Sama, issuer = `{tenant}.onmicrosoft.com` | sama |
| Tombol `login` → `ExternalLogin/Challenge` + `loginHint` | Redirect ke provider dengan `login_hint` | `apps/backend-auth/src/routes/flows.ts` |
| Tombol `forgotpassword` → redirect ke policy reset, cookie `ReturnUrlResetPassword` | Redirect ke *Password reset URL* provider, cookie `thermis_pwreset` berisi login challenge; kembali lewat `/login/password-reset/return` | sama |
| *(tidak ada)* | B2C `AADB2C90118` (user klik "Forgot password?" di halaman B2C) → langsung ke reset | sama |

Kredensial Graph tidak lagi di `appsettings.json`: Thermis memakai client ID/secret provider yang
sama (terenkripsi AES-GCM di DB).

---

## 2. Prasyarat

- Node 22+, Yarn (versi apa pun, mis. `npm i -g yarn` atau `corepack enable`), Python 3 (untuk skrip E2E), PostgreSQL 14+.
  Repo ini mengunci **Yarn 4.9.2** di `.yarn/releases` (`yarnPath`), jadi `yarn` global versi 1 pun otomatis menjalankan 4.9.2.
  Jika memakai corepack dan jaringan memblokir `repo.yarnpkg.com`, set `COREPACK_NPM_REGISTRY=https://registry.npmjs.org`.
- Ory Hydra **v26.2.0** dari [releases](https://github.com/ory/hydra/releases/tag/v26.2.0), ekstrak
  binary-nya ke `.tools/hydra` di root repo ini (cek dengan `checksums.txt`).
- Windows: jalankan skrip `.sh` dari **Git Bash** atau **WSL**, atau pakai Docker Compose
  (`infra/docker`). Binary Hydra Windows bernama `hydra.exe`; sesuaikan `scripts/hydra-local.sh`.
- Windows: aktifkan path panjang **sekali per clone**, sebelum checkout. Salinan source Hydra
  (`infra/hydra/source`) punya 8 file tes yang path lengkapnya melewati batas Windows 260 karakter.
  Tanpa setelan ini git gagal menulisnya, dan `hydra-verify.sh` serta build image Hydra berhenti.
  ```bash
  git clone -c core.longpaths=true <url-repo> thermis     # clone baru
  git config core.longpaths true                          # clone yang sudah ada, lalu: git checkout -- infra/hydra
  ```

## 3. Database

Thermis memakai **dua** database: satu untuk Thermis, satu untuk Hydra.

```bash
createdb -p 5433 thermis && createdb -p 5433 thermis_hydra
```

Postgres kamu di port default 5432? Pakai `-p 5432`, dan set `PGPORT=5432` di langkah berikutnya.
Kalau Postgres butuh user/password, tambahkan `-U postgres` dan sesuaikan `DATABASE_URL` / `DSN`
menjadi `postgresql://postgres:PASSWORD@localhost:5432/...`.

## 4. Environment variable per project

Cara tercepat — generate semua file dengan secret acak yang sudah saling cocok:

```bash
PGPORT=5433 ./scripts/setup-local.sh
```

Atau salin template dan isi manual:

| Project | Template → file | Wajib diisi |
|---|---|---|
| **Hydra** | `infra/hydra/hydra.env.example` → `.env.local-hydra` | `DSN`, `SECRETS_SYSTEM`, `SECRETS_COOKIE`, `OAUTH2_TOKEN_HOOK_AUTH_CONFIG_VALUE` |
| **API** (`apps/backend-api`) | `apps/backend-api/.env.example` → `apps/backend-api/.env` | `DATABASE_URL`, `THERMIS_ENCRYPTION_KEYS`, `INTERNAL_SERVICE_TOKEN`, `TOKEN_HOOK_KEY`, `ADMIN_PORTAL_CLIENT_SECRET`, `BOOTSTRAP_ADMIN_PASSWORD` |
| **Login app** (`apps/backend-auth`) | `apps/backend-auth/.env.example` → `apps/backend-auth/.env` | `PUBLIC_URL`, `INTERNAL_SERVICE_TOKEN`, `COOKIE_SECRET` |
| **Portal** (`apps/frontend-portal`) | `apps/frontend-portal/.env.example` → `apps/frontend-portal/.env.local` | `THERMIS_API_URL` |
| **Mock IdP** (opsional) | — → `.env.local-mock-idp` | `MOCK_IDP_CLIENT_SECRET` |
| **App A** (dummy-dashboard) | `ory-app-a/.env.example` → `.env.local` | `VITE_OIDC_CLIENT_ID` (dari portal) |
| **App B** (dummy-dashboard) | `ory-app-b/.env.example` → `.env.local` | `VITE_OIDC_CLIENT_ID` (dari portal) |

Nilai yang **harus sama** antar file:

| Nilai | File 1 | File 2 |
|---|---|---|
| Service token login app ↔ API | `apps/backend-api/.env` `INTERNAL_SERVICE_TOKEN` | `apps/backend-auth/.env` `INTERNAL_SERVICE_TOKEN` |
| Kunci token hook Hydra ↔ API | `.env.local-hydra` `OAUTH2_TOKEN_HOOK_AUTH_CONFIG_VALUE` | `apps/backend-api/.env` `TOKEN_HOOK_KEY` |

### Credential Azure (padanan `appsettings.json` Duende)

Diisi di **`apps/backend-api/.env`**, lalu diterapkan dengan `yarn workspace @thermis/api seed`
(langkah 5). Boleh dikosongkan bila provider diisi lewat portal.

| Duende `appsettings.json` | `apps/backend-api/.env` |
|---|---|
| `Authentication:AAD:TenantId` | `AZURE_AD_TENANT_ID` |
| `Authentication:AAD:ClientId` | `AZURE_AD_CLIENT_ID` |
| `Authentication:AAD:ClientSecret` | `AZURE_AD_CLIENT_SECRET` |
| `ADUrl:ForgotPasswordPolicy` | `AZURE_AD_PASSWORD_RESET_URL` |
| `ADUrl:ChangePasswordPolicy` | `AZURE_AD_CHANGE_PASSWORD_URL` |
| `Authentication:ADB2C:TenantId` | `AZURE_B2C_TENANT_ID` |
| `Authentication:ADB2C:ClientId` | `AZURE_B2C_CLIENT_ID` |
| `Authentication:ADB2C:ClientSecret` | `AZURE_B2C_CLIENT_SECRET` |
| *(baru)* nama tenant B2C (`xxx` dari `xxx.onmicrosoft.com`) | `AZURE_B2C_TENANT_NAME` |
| *(baru)* user flow sign-in B2C, mis. `B2C_1_signin` | `AZURE_B2C_POLICY` |
| `ADB2CUrl:ForgotPasswordPolicy` | `AZURE_B2C_PASSWORD_RESET_URL` |
| `ADB2CUrl:ChangePasswordPolicy` | `AZURE_B2C_CHANGE_PASSWORD_URL` |
| `SecretKey` / `Salted` / `PasswordHistoryLimit` | `PASSWORD_HISTORY_API_SECRET` / `PASSWORD_HISTORY_PEPPER` / `PASSWORD_HISTORY_LIMIT` |
| Cek user via Graph (selalu aktif di Duende) | `AZURE_AD_USER_LOOKUP` / `AZURE_B2C_USER_LOOKUP` = `true` |
| `RegisteredDomains` (Group `AIHO-SO`) | `AZURE_AD_EMAIL_DOMAINS=ai.astra.co.id,…` |
| `RegisteredDomains` (Group `AFFCO`) | `AZURE_B2C_EMAIL_DOMAINS=…` |
| *(baru)* aplikasi yang boleh login lewat provider ini | `AZURE_AD_APPLICATIONS` / `AZURE_B2C_APPLICATIONS` = `*` (default, semua app kecuali portal admin), daftar client ID / nama app dipisah koma, atau `none` |

Seed menyimpan client secret **terenkripsi** di DB dengan `THERMIS_ENCRYPTION_KEYS`. Kehilangan
kunci itu = semua secret provider harus diisi ulang, jadi simpan kunci itu di password manager/vault.

## 5. Jalankan stack

```bash
yarn install
```

Hydra (migrasi + serve; port 4446 publik internal, 4445 admin):

```bash
./scripts/hydra-local.sh
```

Gateway OIDC (port 4444 = URL issuer). Klien memakai path `/connect/authorize`, `/connect/token`,
`/connect/userinfo`, `/connect/endsession`, `/connect/revocation`, `/connect/introspect`, dan
`/.well-known/openid-configuration/jwks`. Path asli Hydra (`/oauth2/auth`, dst.) tetap berfungsi:

```bash
yarn dev:gateway
```

Isi credential Azure di `apps/backend-api/.env` (tabel di langkah 4) bila sudah ada. Lalu migrasi DB
Thermis, generate Prisma client, dan seed. Seed membuat admin, client portal, serta provider
`astra-ad` / `astra-b2c` dari `.env`:

```bash
yarn workspace @thermis/api prisma migrate deploy && yarn workspace @thermis/api prisma generate && yarn workspace @thermis/api seed
```

Masing-masing di terminal sendiri:

```bash
yarn dev:api
```

```bash
yarn dev:auth
```

```bash
yarn dev:portal
```

Output seed yang diharapkan bila credential Azure diisi:

```
[seed] azure provider 'astra-ad' (ENTRA_ID) created from env
[seed]   e-mail domain ai.astra.co.id (AIHO-SO) -> astra-ad (was maya-workforce)
[seed]   'astra-ad' allowed for App A, App B, Test C (3 newly assigned)
[seed] azure provider 'astra-b2c' (AZURE_AD_B2C) created from env
[seed]   e-mail domain affco.co.id (AFFCO) -> astra-b2c
[seed]   'astra-b2c' allowed for App A, App B, Test C (3 newly assigned)
```

> **Dari mock ke Azure asli.** Provider saja tidak cukup: halaman e-mail-first memilih provider
> dari **domain e-mail**, dan aplikasi hanya boleh memakai provider yang **di-assign** ke aplikasi
> itu. Tanpa `AZURE_*_EMAIL_DOMAINS`, user `@ai.astra.co.id` mendapat "Invalid e-mail domain";
> tanpa assignment, "Accounts from this e-mail domain cannot sign in to this application". Seed
> sekarang mengurus keduanya, dan memindahkan domain yang sebelumnya menunjuk ke provider mock.

Setiap kali nilai Azure di `.env` berubah (mis. client secret diperpanjang), jalankan lagi
`yarn workspace @thermis/api seed`. Dev server tidak perlu di-restart.

Cek kesehatan: `curl localhost:4000/health/ready` → `{"status":"ok","checks":{"database":true,"hydra":true}}`.
Buka http://localhost:3000 → *Sign in with single sign-on* → `admin@thermis.local`, password =
`BOOTSTRAP_ADMIN_PASSWORD` di `apps/backend-api/.env`.

| Port | Service |
|---|---|
| 3000 | Portal admin |
| 3001 | Login & consent (halaman login user) |
| 4000 / 4001 | Management API / internal API (127.0.0.1) |
| 4444 | Gateway OIDC (URL issuer, path `/connect/*`) |
| 4445 / 4446 | Hydra admin / publik (internal) |
| 5556 | Mock IdP (opsional) |
| 5174 / 5175 | App A / App B |

### Alternatif: stack penuh di WSL (Docker, Redis sebagai cache)

Menjalankan `infra/docker` apa adanya (image produksi, hardening, Redis) di WSL2 dengan Docker Engine,
tanpa Node/Postgres/Hydra di Windows. Cocok untuk menguji integrasi dan perilaku seperti produksi;
untuk mengubah kode sehari-hari `yarn dev:*` di atas tetap lebih cepat (tidak ada hot reload di sini).
Butuh `git config core.longpaths true` (lihat Prasyarat). Dijalankan **di dalam WSL**:

```bash
cd /mnt/c/<path>/thermis
THERMIS_DEV_ADMIN_PASSWORD=<password-admin> bash scripts/dev/wsl/setup.sh   # pertama kali: build ±5–10 menit
bash scripts/dev/wsl/compose.sh logs -f        # log semua service (biarkan terminal ini terbuka)
bash scripts/dev/wsl/compose.sh ps             # status
bash scripts/dev/wsl/compose.sh stop           # berhenti (down -v menghapus juga data Postgres)
```

- `setup.sh` menyalin working tree (termasuk perubahan yang belum di-commit) ke `~/thermis-dev`,
  membuat `.env` sekali (secret acak khusus dev; hapus file itu untuk mulai dari awal), lalu build dan
  start. Jalankan ulang setelah mengubah kode: hanya image yang berubah yang di-build dan dibuat ulang.
- Portal `http://localhost:3000` (admin `admin@thermis.local`, password di akhir output `setup.sh`),
  login `:3001`, issuer `:4444`, Hydra admin `127.0.0.1:4445`. Gateway memakai cache token Redis
  (`store`), api dan auth memakai Redis untuk rate limit.
- Dari browser Windows, port WSL hanya terjangkau selama ada sesi WSL yang terbuka (pengamatan dengan
  `networkingMode=mirrored`); terminal `compose.sh logs -f` di atas cukup.
- Port sama dengan stack load test (`scripts/loadtest/wsl`): hentikan yang satu sebelum menjalankan yang lain.

---

## Skenario 1 — tanpa Azure (mock IdP, 5 menit)

Untuk memastikan seluruh rantai berjalan sebelum menyentuh Azure.

```bash
echo "MOCK_IDP_CLIENT_SECRET=$(openssl rand -hex 24)" > .env.local-mock-idp
```

```bash
(set -a; . ./.env.local-mock-idp; set +a; node tools/mock-idp/server.mjs)
```

Skrip berikut mendaftarkan provider mock (`slug mock-corp`), domain `mock-corp.test` (grup
AIHO-SO) dan `retired.test` (nonaktif), serta **Test App A / Test App B** sebagai SPA, lalu menguji
setiap cabang login. Di akhir ia mencetak `client_id` kedua app:

```bash
python3 -I scripts/e2e/home_realm.py
```

Isi `client_id` itu ke `ory-app-a/.env.local` dan `ory-app-b/.env.local`, jalankan kedua app
(`npm install && npm run dev`), lalu login dengan e-mail `alice@mock-corp.test` (mock menerima
username apa saja, mis. `alice`).

## Skenario 2 — Azure AD (user `@ai.astra.co.id`)

### 2a. Azure portal (Entra ID tenant kantor)

1. *App registrations → New registration* — nama mis. `Thermis Local`, *Single tenant*.
2. *Redirect URI* platform **Web**: `http://localhost:3001/federation/callback/astra-ad`
   (`astra-ad` = slug provider yang akan dibuat di portal; portal menampilkan URL persisnya).
3. *Certificates & secrets* → *New client secret*. Catat **Value**, Application (client) ID, Directory (tenant) ID.
4. *Token configuration* → *Add optional claim* → ID token → `email` (agar claim e-mail selalu ada).
5. Opsional, untuk cek "user ada?" seperti Duende: *API permissions* → Microsoft Graph →
   **Application permissions** → `User.Read.All` → **Grant admin consent** (perlu admin tenant).

> Boleh memakai app registration yang sama dengan `Authentication:AAD` di Duende, cukup tambahkan
> redirect URI Thermis di atas.

### 2b. Isi credential Azure

Pilih **salah satu** cara.

**Cara A — file `.env` (seperti `appsettings.json` Duende).** Isi di `apps/backend-api/.env`:

```
# Authentication:AAD
AZURE_AD_TENANT_ID=<Directory (tenant) ID>
AZURE_AD_CLIENT_ID=<Application (client) ID>
AZURE_AD_CLIENT_SECRET=<client secret value>
AZURE_AD_PASSWORD_RESET_URL=<ADUrl:ForgotPasswordPolicy>
AZURE_AD_CHANGE_PASSWORD_URL=<ADUrl:ChangePasswordPolicy>
AZURE_AD_USER_LOOKUP=true        # cek user via Graph, perlu User.Read.All
AZURE_AD_EMAIL_DOMAINS=ai.astra.co.id   # RegisteredDomains grup AIHO-SO, pisahkan dengan koma
# AZURE_AD_APPLICATIONS=*        # default: semua app user-facing (App A, App B, …)

# Authentication:ADB2C
AZURE_B2C_TENANT_ID=<tenant GUID>
AZURE_B2C_TENANT_NAME=<xxx dari xxx.onmicrosoft.com>
AZURE_B2C_POLICY=B2C_1_signin
AZURE_B2C_CLIENT_ID=<client id>
AZURE_B2C_CLIENT_SECRET=<client secret>
AZURE_B2C_PASSWORD_RESET_URL=<ADB2CUrl:ForgotPasswordPolicy>
AZURE_B2C_CHANGE_PASSWORD_URL=<ADB2CUrl:ChangePasswordPolicy>
AZURE_B2C_EMAIL_DOMAINS=<domain AFFCO, pisahkan dengan koma>
```

Lalu jalankan:

```bash
yarn workspace @thermis/api seed
```

Seed membuat provider `astra-ad` dan `astra-b2c` (atau memperbaruinya kalau sudah ada). Secret
disimpan terenkripsi di DB dan tercatat di audit log. Jalankan seed lagi setiap kali nilai di
`.env` berubah, misalnya saat client secret Azure diperpanjang.

**Cara B — portal.** Langkah di bawah. Hasilnya sama; nilai yang diisi lewat `.env` akan
menimpa perubahan di portal pada seed berikutnya.

### 2c. Portal Thermis

1. Provider `astra-ad` — **sudah ada** bila memakai Cara A (`.env` + seed); buka saja
   *Identity providers → astra-ad* → *Test*. Tanpa `.env`: **Identity providers → New → Microsoft
   Entra ID**: nama, slug `astra-ad`, tenant ID, client ID, client secret → *Discover metadata* →
   *Test* → status **Active**.
   - *Check that the account exists before redirecting*: aktifkan jika langkah 2a-5 dilakukan.
   - *Password reset URL*: nilai `ADUrl:ForgotPasswordPolicy` dari Duende, atau
     `https://passwordreset.microsoftonline.com/`.
2. **E-mail domains → Add domain**: `ai.astra.co.id` → provider `astra-ad`, group `AIHO-SO`.
   Tambahkan domain HO/SO lain dengan cara yang sama (satu baris per domain; subdomain tidak ikut).
3. **Applications → New → Single-page application** untuk App A (dan ulangi untuk App B):

| Field | App A | App B |
|---|---|---|
| Redirect URI | `http://localhost:5174/callback` | `http://localhost:5175/callback` |
| Post-logout redirect URI | `http://localhost:5174/` | `http://localhost:5175/` |
| Allowed CORS origin | `http://localhost:5174` | `http://localhost:5175` |
| Grant type | `authorization_code` | sama |
| Token endpoint auth | `none` (public client) | sama |
| Scopes | `openid profile email` | sama |
| Require PKCE | ya | ya |
| Identity providers | `astra-ad` (+ B2C jika perlu) | sama |

   Salin **client_id** ke `VITE_OIDC_CLIENT_ID` di `.env.local` masing-masing app, lalu restart `npm run dev`.

## Skenario 3 — Azure AD B2C (AFFCO)

1. Di tenant B2C: app registration (redirect URI `http://localhost:3001/federation/callback/astra-b2c`,
   client secret), dan user flow sign-in yang dipakai Duende (mis. `B2C_1_signin`).
2. Opsional cek user: Microsoft Graph **Application** `User.Read.All` + admin consent di tenant B2C.
3. Password reset: buat/ambil URL authorize user flow reset (nilai `ADB2CUrl:ForgotPasswordPolicy` di
   Duende) dengan `redirect_uri=http://localhost:3001/login/password-reset/return`, dan daftarkan
   redirect URI itu juga di app registration B2C. Thermis menambahkan `login_hint` sendiri.
4. Provider `astra-b2c`: isi `AZURE_B2C_*` di `apps/backend-api/.env` lalu jalankan seed, atau
   buat lewat portal (**Azure AD B2C**: tenant name, tenant ID, policy, client ID/secret, slug
   `astra-b2c`, password reset URL). Lalu **E-mail domains** untuk tiap domain AFFCO → `astra-b2c`,
   group `AFFCO`, dan assign provider ke App A/B.

---

## 6. Checklist uji

| # | Langkah | Hasil yang diharapkan |
|---|---|---|
| 1 | App A → *Login dengan Thermis* | Halaman Thermis "Sign in — Use your company e-mail address" |
| 2 | E-mail `budi` | "Enter a valid e-mail address." |
| 3 | E-mail domain tidak terdaftar | "Invalid e-mail domain…" (atau langkah password jika app mengizinkan akun lokal) |
| 4 | E-mail domain nonaktif | "Invalid e-mail domain…" (selalu, walau akun lokal diizinkan) |
| 5 | E-mail yang tidak ada di directory (cek user aktif) | "We could not sign you in with this e-mail address…" |
| 6 | `budi@ai.astra.co.id` → Enter | Halaman Microsoft, e-mail sudah terisi (`login_hint`) |
| 7 | Login di Microsoft | Kembali ke App A: email, nama, `sub`, "ID token terverifikasi ✓", `/userinfo` |
| 8 | *Buka App B* → *Login dengan Thermis* | Langsung masuk tanpa form (SSO), `sub` sama dengan App A |
| 9 | *Forgot password?* | Diarahkan ke halaman reset provider; setelah selesai kembali ke login yang sama |
| 10 | App B → *Logout (SSO)* → *Sign out* | Kembali ke App B, belum login; login berikutnya meminta e-mail lagi |
| 11 | Nonaktifkan App A di portal → login | "Access denied — disabled" |

Portal → *Audit logs* / *Dashboard* mencatat `LOGIN_SUCCESS`, `LOGIN_FAILURE` (dengan alasan seperti
`unknown_email_domain`, `user_not_found`, `password_reset_started`).

## 7. Troubleshooting

| Gejala | Penyebab & solusi |
|---|---|
| App: "Request to http://localhost:4444/... failed" | CORS. Isi *Allowed CORS origins* aplikasi di portal (mis. `https://app-c.example.com`). Gateway `:4444` mengizinkan origin itu otomatis (cache ±30 detik) — `hydra.yml` tidak perlu diubah per aplikasi. Origin tambahan tanpa aplikasi: env gateway `CORS_ALLOWED_ORIGINS`. |
| Login Microsoft sukses tapi e-mail kosong / "signed in as a different account" | Token Entra tidak membawa `email` → Thermis memakai `preferred_username` (UPN). Bila UPN ≠ alamat mail, tambahkan optional claim `email` (langkah 2a-4). B2C: user flow harus mengembalikan claim **Email Addresses**. |
| App: `invalid_client` saat tukar token | Aplikasi tidak didaftarkan sebagai SPA / auth method bukan `none`. |
| Hydra error `redirect_uri ... does not match` | Redirect URI di portal harus persis `http://localhost:5174/callback` (tanpa slash di akhir). |
| Login page: "This application is not registered" | `client_id` di `.env.local` salah, atau aplikasi dibuat di Hydra lain. |
| Login page: "No sign-in method is configured" | Belum ada provider *Active* yang di-assign ke aplikasi. |
| Microsoft: `AADSTS50011` (reply URL) | Redirect URI di app registration Azure ≠ callback yang ditampilkan portal (`/federation/callback/{slug}`). |
| Cek user selalu lolos meskipun user tidak ada | Graph mengembalikan 403 (izin `User.Read.All` belum di-consent) → Thermis *fail-open*. Cek log API: `directory lookup: Microsoft Graph refused the user query`. |
| Halaman login lama (tombol per provider), bukan e-mail first | Belum ada domain **aktif** yang dipetakan ke provider yang di-assign ke aplikasi. |

---

## 8. Keputusan desain & catatan kritis

- **Pemeriksaan user via Graph membuka user enumeration** (siapa pun bisa menebak e-mail mana yang
  terdaftar). Duende punya risiko yang sama. Di Thermis fitur ini **opt-in per provider**, endpoint
  `/login/identify` dibatasi 30 percobaan / 5 menit per IP, dan pesan errornya generik.
- **Fail-open** bila Graph tidak bisa dihubungi: Microsoft tetap memeriksa password, jadi cek ini
  murni kenyamanan, bukan kontrol keamanan. Ketersediaan login tidak bergantung pada Graph.
- **Cacat di kode Duende yang tidak dibawa:**
  - Cabang Azure AD tidak pernah mendeteksi user yang tidak ada: `GET /users?$filter=…` mengembalikan
    HTTP 200 dengan `{"value":[]}`, sehingga `GetStringAsync` tidak melempar exception.
  - E-mail dimasukkan mentah ke `$filter` (OData injection, mis. `x' or …`). Thermis meng-escape
    tanda kutip dan menolak e-mail yang tidak valid sebelum query.
  - `.Result` pada HTTP call (blocking) dan token Graph diminta ulang di setiap login; Thermis
    meng-cache token per kredensial sampai kedaluwarsa.
  - Cookie `ReturnUrlResetPassword` tanpa `HttpOnly`/`Secure`; Thermis memakai cookie HttpOnly,
    SameSite=Lax, 30 menit, `__Host-` di HTTPS.
- **CORS Hydra sebelumnya mati** (`cors.enabled: false`). Teruji di Hydra v26: tanpa itu Hydra tidak
  mengirim header CORS sama sekali, sehingga SPA mana pun gagal di discovery/token. Sekarang aktif
  dengan allow-list eksplisit (bukan `*`). Konsekuensinya, origin SPA dicatat di dua tempat (YAML
  Hydra + portal); allow-list global hanya bisa diubah dengan restart Hydra.
- **Logout**: *Logout (SSO)* mengakhiri sesi Thermis, tetapi token yang sudah dipegang app lain tetap
  berlaku sampai kedaluwarsa (1 jam). Langkah berikutnya bila diperlukan: front/back-channel logout
  di Hydra + handler di aplikasi.
- **Cutover dari Duende**: `sub` yang diterbitkan Thermis berbeda dari `sub` Duende. Aplikasi yang
  menyimpan relasi user berdasarkan `sub` lama perlu memetakan ulang (mis. lewat e-mail atau
  `oid` Azure).
