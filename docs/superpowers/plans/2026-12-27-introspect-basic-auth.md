# `/connect/introspect` menerima `Authorization: Basic`: rencana implementasi

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resource server bisa memanggil `/connect/introspect` gateway dengan `Authorization: Basic
base64(client_id:secret)` (client M2M Thermis) seperti ke Duende, sementara jalur Bearer tetap jalan.

**Architecture:** Gateway memverifikasi header Basic dengan meneruskannya apa adanya ke endpoint token
Hydra (`grant_type=client_credentials`). Token terbit = pemanggil sah; hasilnya masuk cache pemanggil
yang sudah ada, lalu introspection token di body berjalan seperti sekarang. Semua perubahan kode ada di
`tools/oidc-gateway`; sisanya integration test, konfigurasi, dan dokumentasi.

**Tech Stack:** Node ≥22 ESM tanpa dependensi (`tools/oidc-gateway`, test `node:test`), Vitest +
supertest (integration test API), Ory Hydra v26.2.0.

**Spec:** `docs/superpowers/specs/2026-12-27-introspect-basic-auth-design.md`

## Global Constraints

- Env gateway `INTROSPECT_BASIC_AUTH`: default aktif; hanya nilai `"false"` yang mematikan. Config:
  `introspectBasicAuth: env.INTROSPECT_BASIC_AUTH !== "false"`. docker-compose:
  `INTROSPECT_BASIC_AUTH: ${GATEWAY_INTROSPECT_BASIC_AUTH:-true}`.
- Verifikasi: `POST {UPSTREAM_URL}/oauth2/token`, header `Authorization` diteruskan **tanpa diubah**,
  body `grant_type=client_credentials`, ditambah `&scope=<INTROSPECT_REQUIRED_SCOPE>` kalau diisi.
  Lewat `limiter` upstream yang sama dan `fetchBuffered` (timeout upstream dan `x-request-id` sudah
  diurus di sana).
- Pemetaan jawaban Hydra: `200` dengan `access_token` → sah. Status `4xx`, **atau** body JSON dengan
  `error === "access_denied"` (berapa pun statusnya) → `401`. Selain itu (status lain, body bukan JSON,
  timeout, koneksi gagal) → `502`. Limiter penuh → `503` (`busy`) seperti sekarang.
- Jawaban gateway:
  - Gagal autentikasi (header rusak, Basic dimatikan, kredensial ditolak):
    `401 {"error":"invalid_client","error_description":"Client authentication failed"}` untuk jalur
    Basic. Respons tanpa header Authorization yang dikenal tetap
    `{"error":"invalid_client","error_description":"Bearer access token required"}` seperti sekarang.
  - Header `WWW-Authenticate` di setiap `401` dari gateway untuk pemanggil yang tidak terautentikasi:
    `Basic realm="introspection", Bearer realm="introspection"` saat Basic aktif;
    `Bearer realm="introspection"` saat dimatikan. (`401` "Caller token is not active" di jalur Bearer
    tetap `Bearer realm="introspection", error="invalid_token"`.)
  - Hydra gagal: `502 {"error":"server_error","error_description":"Introspection unavailable"}`.
- Cache pemanggil Basic: kunci `sha256("basic\u0000" + authorizationHeader)` (base64url), di Map
  `callerCache` yang sudah ada; masa simpan `min(callerCacheMs, expires_in * 1000)`; gagal tidak pernah
  disimpan; `callerCacheMs = 0` → selalu verifikasi. Panggilan bersamaan dengan header yang sama berbagi
  satu panggilan ke Hydra.
- Discovery: `introspection_endpoint_auth_methods_supported` = `["client_secret_basic", "bearer"]` saat
  Basic aktif, `["bearer"]` saat dimatikan.
- Log: baris `token introspected` mendapat `auth: "basic" | "bearer"`. Kegagalan Basic dicatat
  `level: "warn"`, `msg: "introspection caller rejected"`, dengan `caller` (client ID) dan `status`
  (status Hydra). Secret, header `Authorization`, dan body Hydra **tidak pernah** masuk log.
- Validasi bentuk header Basic memakai `extractClientId({ authorization })` dari `src/cors.mjs` (sudah
  ada; mengembalikan `{ ok, clientId }`). Header yang ditolak `extractClientId` tidak dikirim ke Hydra.
- Jalur Bearer tidak boleh berubah perilakunya; semua test Bearer yang ada tetap lolos tanpa diubah.
- Tidak ada dependensi baru.
- Commit: pesan berbahasa Indonesia; trailer `Co-Authored-By` sesuai model yang membuat commit.

## Review Focus

1. Client ID berisi karakter yang di-form-encode (mis. `intro-a%3Ab`, titik dua di dalam ID): header
   diteruskan ke Hydra persis seperti yang diterima, dan `caller` di log adalah ID yang sudah di-decode.
2. Skema huruf kecil (`authorization: basic …`): diterima seperti `Basic` (RFC 7235, case-insensitive).
3. Hydra menerbitkan token berumur pendek (`expires_in` lebih kecil dari cache pemanggil): pemanggil
   tidak diingat lebih lama dari umur token itu.
4. Lonjakan panggilan bersamaan dengan kredensial yang sama (resource server baru start): satu panggilan
   ke endpoint token, bukan satu per request.
5. Token hook menolak aplikasi nonaktif dengan status 5xx dan `error: "access_denied"`: dijawab `401`,
   bukan `502`.

Kelimanya dipatok oleh test di Task 1.

---

### Task 1: Gateway menerima dan memverifikasi `Authorization: Basic`

**Files:**
- Modify: `tools/oidc-gateway/src/introspection.mjs` (parameter baru, pemilihan jalur, verifikasi Basic)
- Modify: `tools/oidc-gateway/src/gateway.mjs:97-109` (meneruskan `tokenUrl`, `basicAuth`, dan flag ke discovery)
- Modify: `tools/oidc-gateway/src/discovery.mjs:23` (metode autentikasi introspection)
- Modify: `tools/oidc-gateway/src/main.mjs:28-31` (`introspectBasicAuth` di `configFromEnv`)
- Test: `tools/oidc-gateway/test/gateway.test.mjs`

**Interfaces:**
- Produces: `configFromEnv(env).introspectBasicAuth: boolean`; `createGateway({ ..., introspectBasicAuth })`
  (opsi config, default aktif kalau tidak `false`).
- Produces: `createIntrospectionHandler({ adminUrl, tokenUrl, basicAuth, requiredScope, callerCacheMs,
  limiter, noteRejected, log, tokenCache, onCoalesced, timeoutMs })` — `tokenUrl: string` (URL lengkap
  endpoint token Hydra), `basicAuth: boolean`.
- Produces: `createDiscoveryHandler({ upstream, ttlMs, log, timeoutMs, introspectBasicAuth })`.
- Consumes: `extractClientId` (`src/cors.mjs`), `createSingleFlight` (`src/singleflight.mjs`),
  `fetchBuffered` / `json` (`src/http.mjs`), `busyError` (`src/limiter.mjs`).

- [ ] **Step 1: Perluas Hydra palsu dan tulis test yang gagal**

Di `before()` gateway.test.mjs, Hydra publik palsu menangani `POST /oauth2/token` yang membawa header
Basic dengan client ID berawalan `intro-` (request lain tetap ke cabang echo yang sudah ada). Catat
setiap panggilan di array `tokenCalls` (`{ authorization, body }`). Decode `id:secret` (split di titik
dua pertama, ID di-`decodeURIComponent`). Perilaku:

| Client ID | Jawaban |
|---|---|
| secret ≠ `s3cr3t-Value` (ID mana pun) | `401 {"error":"invalid_client"}` |
| `intro-down` | `500`, body teks `oops` |
| `intro-hook` | `500 {"error":"access_denied","error_description":"denied by hook"}` |
| `intro-short` | `200 {"access_token":"cc","token_type":"bearer","expires_in":1}` |
| `intro-burst` | sama dengan default, dijawab setelah jeda 50 ms |
| lainnya (`intro-*`) | `200 {"access_token":"cc","token_type":"bearer","expires_in":3600}` |

Ubah gateway utama di `before()` agar `log` menyimpan entri ke array `logs`. Pakai helper `basic(id,
secret)` yang sudah ada di akhir file. Tambahkan di `describe("/connect/introspect")`:

```js
it("accepts Basic client credentials and returns the RFC 7662 response", async () => {
  const res = await post("token=live", { authorization: basic("intro-good") });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.active, true);
  assert.equal(body.sub, "user-1");
  assert.equal(tokenCalls.at(-1).body, "grant_type=client_credentials");
});

it("forwards the Basic header to Hydra unchanged and logs the decoded client id", async () => {
  const header = `Basic ${Buffer.from("intro-a%3Ab:s3cr3t-Value").toString("base64")}`;
  assert.equal((await post("token=live", { authorization: header })).status, 200);
  assert.equal(tokenCalls.at(-1).authorization, header);
  assert.ok(logs.some((l) => l.msg === "token introspected" && l.caller === "intro-a:b" && l.auth === "basic"));
});

it("accepts a lower-case basic scheme", async () => {
  const header = `basic ${Buffer.from("intro-lower:s3cr3t-Value").toString("base64")}`;
  assert.equal((await post("token=live", { authorization: header })).status, 200);
});

it("rejects a wrong secret with 401 invalid_client and both challenges", async () => {
  const res = await post("token=live", { authorization: basic("intro-good", "wrong") });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "invalid_client", error_description: "Client authentication failed" });
  assert.equal(res.headers.get("www-authenticate"), 'Basic realm="introspection", Bearer realm="introspection"');
});

it("rejects a malformed Basic header without calling Hydra", async () => {
  const before = tokenCalls.length;
  for (const authorization of ["Basic !!!", `Basic ${Buffer.from("no-colon").toString("base64")}`, "Basic"]) {
    assert.equal((await post("token=live", { authorization })).status, 401, authorization);
  }
  assert.equal(tokenCalls.length, before);
});

it("answers 502 when Hydra fails, never 401", async () => {
  const res = await post("token=live", { authorization: basic("intro-down") });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "server_error");
});

it("treats a token-hook denial as 401 even with a 5xx status", async () => {
  assert.equal((await post("token=live", { authorization: basic("intro-hook") })).status, 401);
});

it("remembers a verified caller but always re-verifies a rejected one", async () => {
  const callsFor = (id) => tokenCalls.filter((c) => c.authorization === basic(id) || c.authorization === basic(id, "wrong")).length;
  for (let i = 0; i < 3; i++) assert.equal((await post("token=live", { authorization: basic("intro-cache") })).status, 200);
  assert.equal(callsFor("intro-cache"), 1);
  for (let i = 0; i < 2; i++) await post("token=live", { authorization: basic("intro-cache", "wrong") });
  assert.equal(callsFor("intro-cache"), 3);
});

it("never remembers a caller past the token's expires_in", async () => {
  await post("token=live", { authorization: basic("intro-short") });
  await new Promise((r) => setTimeout(r, 1_100));
  await post("token=live", { authorization: basic("intro-short") });
  assert.equal(tokenCalls.filter((c) => c.authorization === basic("intro-short")).length, 2);
});

it("verifies concurrent requests with the same credentials once", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => post("token=live", { authorization: basic("intro-burst") })));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(tokenCalls.filter((c) => c.authorization === basic("intro-burst")).length, 1);
});

it("keeps the secret and the header out of the logs", async () => {
  await post("token=live", { authorization: basic("intro-logs") });
  await post("token=live", { authorization: basic("intro-logs", "wrong") });
  const text = JSON.stringify(logs);
  assert.ok(!text.includes("s3cr3t-Value"));
  assert.ok(!text.includes(Buffer.from("intro-logs:s3cr3t-Value").toString("base64")));
  assert.ok(logs.some((l) => l.msg === "introspection caller rejected" && l.caller === "intro-logs" && l.status === 401));
});
```

Lalu test yang memakai instance gateway sendiri (buat di dalam test lewat `createGateway` + `listen`,
tutup di akhir test), dengan `upstreamUrl`/`adminUrl` yang sama. `scoped` dan `off` di bawah adalah base
URL instance itu, dan `postTo(baseUrl, body, headers)` sama dengan helper `post` yang ada tetapi ke
`${baseUrl}/connect/introspect`:

```js
it("sends INTROSPECT_REQUIRED_SCOPE with the client_credentials request", async () => {
  // gateway dengan introspectRequiredScope: "introspect"; Hydra admin palsu menjawab token "live" aktif
  assert.equal((await postTo(scoped, "token=live", { authorization: basic("intro-scoped") })).status, 200);
  assert.equal(tokenCalls.at(-1).body, "grant_type=client_credentials&scope=introspect");
});

it("rejects Basic when INTROSPECT_BASIC_AUTH is off and says so in discovery", async () => {
  // gateway dengan introspectBasicAuth: false
  const before = tokenCalls.length;
  const res = await postTo(off, "token=live", { authorization: basic("intro-good") });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="introspection"');
  assert.equal(tokenCalls.length, before);
  const doc = await (await fetch(`${off}/.well-known/openid-configuration`)).json();
  assert.deepEqual(doc.introspection_endpoint_auth_methods_supported, ["bearer"]);
});
```

Di test `"rewrites the discovery document"` yang sudah ada, tambahkan:

```js
assert.deepEqual(doc.introspection_endpoint_auth_methods_supported, ["client_secret_basic", "bearer"]);
```

- [ ] **Step 2: Jalankan test, pastikan gagal**

Run: `node --test tools/oidc-gateway/test/gateway.test.mjs`
Expected: FAIL — test Basic baru mendapat `401 "Bearer access token required"`, dan discovery masih
`["bearer"]`. Test lama tetap lolos.

- [ ] **Step 3: Implementasi**

- `main.mjs` `configFromEnv`: `introspectBasicAuth: env.INTROSPECT_BASIC_AUTH !== "false"`.
- `discovery.mjs`: `createDiscoveryHandler` menerima `introspectBasicAuth` (default `true`) dan mengisi
  daftar metode sesuai Global Constraints.
- `gateway.mjs`: teruskan `tokenUrl: new URL("/oauth2/token", upstream).href` dan
  `basicAuth: config.introspectBasicAuth !== false` ke `createIntrospectionHandler`, serta
  `introspectBasicAuth` ke `createDiscoveryHandler`.
- `introspection.mjs`:
  - Pemilihan jalur di awal handler: `^Bearer\s+(\S+)$` (i) → jalur sekarang; `^basic\b` (i) dan
    `basicAuth` → jalur Basic; selain itu → `401` sesuai Global Constraints.
  - `verifyBasic(authorization, clientId) → Promise<{ active: boolean, client_id?: string, exp?: number,
    status?: number }>`: acquire `limiter` (penuh → `noteRejected("introspect")` + `busyError()`),
    `fetchBuffered(tokenUrl, { method: "POST", headers: { authorization, "content-type":
    "application/x-www-form-urlencoded", accept: "application/json" }, body }, timeoutMs)`, petakan
    jawaban sesuai Global Constraints (lempar error untuk kasus `502`). `exp` dalam detik epoch dari
    `expires_in`, supaya aturan "tidak lewat exp" yang sudah dipakai `introspectCaller` berlaku sama.
  - Cache dan single-flight: kunci sesuai Global Constraints, hanya hasil `active: true` yang disimpan,
    single-flight dengan kunci yang sama.
  - Setelah pemanggil sah, lanjut ke `introspectToken(...)` yang sudah ada; tambahkan `auth` ke log
    `token introspected`; log `warn` untuk kegagalan Basic.

- [ ] **Step 4: Jalankan test, pastikan lolos**

Run: `node --test tools/oidc-gateway/test/gateway.test.mjs`, lalu `yarn workspace @thermis/oidc-gateway test`
Expected: PASS semua, termasuk test Bearer lama tanpa perubahan.

- [ ] **Step 5: Format dan commit**

Run: `npx prettier --check tools/oidc-gateway` → bersih.

```bash
git add tools/oidc-gateway
git commit -m "Gateway: /connect/introspect menerima Authorization: Basic (client M2M), diverifikasi lewat client_credentials ke Hydra"
```

---

### Task 2: Integration test dengan Hydra sungguhan dan token hook

**Files:**
- Create: `apps/backend-api/test/integration/introspect-basic.test.ts`

**Interfaces:**
- Consumes: Task 1 (gateway di `ISSUER`, default `http://localhost:4444`, berjalan dengan setelan bawaan:
  Basic aktif, tanpa scope wajib). `createHarness`, `integrationEnabled` dari `./harness.js`; pola setup
  seperti `security.test.ts` (`admin.post("/api/applications", …)`, `admin.del(...)` di `afterAll`).

- [ ] **Step 1: Tulis test**

`const ISSUER = process.env.IT_OIDC_ISSUER ?? "http://localhost:4444";` (sama dengan `internal.test.ts`).
Di `beforeAll`, daftarkan dua aplikasi M2M: `general.type: "M2M"`, `oauth: { tokenEndpointAuthMethod:
"client_secret_basic", grantTypes: ["client_credentials"], scopes: ["customer.read"] }`. Aplikasi B
langsung dinonaktifkan (`POST /api/applications/${id}/disable`, `{ reason: "integration test" }`), lalu
tunggu 5 500 ms (TTL cache status token hook, seperti `applications.test.ts`). Helper:

```ts
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
const introspect = (authorization: string, token: string) =>
  fetch(`${ISSUER}/connect/introspect`, {
    method: "POST",
    headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });
```

Token yang diperiksa: access token `client_credentials` milik aplikasi A, diambil dari
`h.env.HYDRA_PUBLIC_URL` `/oauth2/token` dengan header Basic yang sama.

```ts
it("answers active:true for a valid token when the caller authenticates with Basic", async () => {
  const res = await introspect(basic(a.clientId, a.secret), tokenOfA);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.active).toBe(true);
  expect(body.client_id).toBe(a.clientId);
});

it("refuses a wrong secret with 401 invalid_client", async () => {
  const res = await introspect(basic(a.clientId, "wrong-secret"), tokenOfA);
  expect(res.status).toBe(401);
  expect((await res.json()).error).toBe("invalid_client");
});

it("refuses a disabled application with 401, not 502", async () => {
  expect((await introspect(basic(b.clientId, b.secret), tokenOfA)).status).toBe(401);
});
```

- [ ] **Step 2: Jalankan terhadap stack sungguhan**

Run (stack integration lokal yang dipakai repo ini — PostgreSQL, Hydra, gateway dari branch ini, API
dengan token hook — atau CI): `RUN_INTEGRATION=1 yarn workspace @thermis/api vitest run test/integration/introspect-basic.test.ts`
Expected: PASS 3/3. Kalau test aplikasi nonaktif mendapat `502`, catat status dan body yang dikirim
Hydra untuk penolakan token hook, sesuaikan pemetaan di `introspection.mjs` (tetap tanpa membocorkan
pesan Hydra), tambahkan test unit yang mematok bentuk itu di Task 1 test file, lalu ulangi.

- [ ] **Step 3: Jalankan seluruh integration suite**

Run: `RUN_INTEGRATION=1 yarn workspace @thermis/api vitest run test/integration`
Expected: PASS semua (baseline saat ini 128, ditambah 3).

- [ ] **Step 4: Commit**

```bash
git add apps/backend-api/test/integration/introspect-basic.test.ts
git commit -m "Integration test: introspect dengan Basic terhadap Hydra dan token hook"
```

---

### Task 3: Konfigurasi dan dokumentasi

**Files:**
- Modify: `infra/docker/docker-compose.yml` (env service `gateway`, dekat `INTROSPECT_REQUIRED_SCOPE`)
- Modify: `infra/docker/.env.example` (bagian 10, gateway)
- Modify: `docs/architecture.md:111` (paragraf `/connect/introspect`)
- Modify: `docs/security-checklist.md` (tabel "Protocol security" atau "Management API")
- Modify: `docs/postman/thermis-oidc.postman_collection.json` (folder "3. Token management")

**Interfaces:**
- Consumes: env `INTROSPECT_BASIC_AUTH` dan perilaku dari Task 1.

- [ ] **Step 1: Konfigurasi**

- Compose: `INTROSPECT_BASIC_AUTH: ${GATEWAY_INTROSPECT_BASIC_AUTH:-true}`, dengan komentar satu baris.
  Ubah komentar `INTROSPECT_REQUIRED_SCOPE` menjadi berlaku untuk kedua cara ("callers (Bearer token or
  Basic client) must also hold this scope").
- `.env.example`: `GATEWAY_INTROSPECT_BASIC_AUTH=true` dengan penjelasan: Basic = client M2M Thermis
  (grant `client_credentials`, `client_secret_basic`), diverifikasi lewat Hydra, diingat
  `GATEWAY_INTROSPECT_CALLER_CACHE_SECONDS`, secret yang di-rotate/aplikasi yang dinonaktifkan masih
  diterima sampai cache habis. Perbarui juga penjelasan `GATEWAY_INTROSPECT_REQUIRED_SCOPE`.

- [ ] **Step 2: Dokumentasi**

- `architecture.md`: ganti kalimat "Client-secret Basic authentication is not supported…" dengan kedua
  cara, cara verifikasi (client_credentials ke Hydra), cache pemanggil, syarat client, pemetaan
  `401`/`502`, dan bahwa penyaringan per API resource tidak dilakukan.
- `security-checklist.md`: satu baris kontrol "Introspection requires an authenticated caller (Bearer
  access token or Basic M2M client verified by Hydra); caller secrets never logged or stored",
  status ✅, lokasi `tools/oidc-gateway/src/introspection.mjs` + test gateway + integration test.
- Postman: request baru "Introspect with Basic (/connect/introspect)" di folder "3. Token management",
  `auth.type: "basic"` dengan variabel `{{introspect_client_id}}` / `{{introspect_client_secret}}`
  (tambahkan ke `variable` koleksi, nilai kosong), body `token={{token_to_introspect}}`, test Postman
  yang memeriksa status 200 dan field `active`. Deskripsi request yang Bearer menyebut bahwa Basic juga
  didukung.

- [ ] **Step 3: Verifikasi**

Run: `yarn format:check` → bersih. `node -e "JSON.parse(require('fs').readFileSync('docs/postman/thermis-oidc.postman_collection.json','utf8'))"` → tanpa error.
Kalau Docker tersedia: `docker compose -f infra/docker/docker-compose.yml config -q` (dengan `.env` yang
valid) → tanpa error.

- [ ] **Step 4: Commit**

```bash
git add infra/docker/docker-compose.yml infra/docker/.env.example docs/architecture.md docs/security-checklist.md docs/postman/thermis-oidc.postman_collection.json
git commit -m "Konfigurasi dan dokumentasi: introspect dengan Basic"
```
