# Rancangan: `/connect/introspect` menerima `Authorization: Basic`

Status: disetujui pemilik repo · 2026-12-27

## Tujuan dan alasan

Resource server yang sekarang memanggil introspection Duende mengirim kredensialnya sebagai
`Authorization: Basic base64(id:secret)` dan token yang diperiksa di body (`token=...`). Bentuk ini
adalah bentuk standar RFC 7662 (autentikasi client menurut RFC 6749 §2.3.1) dan bawaan library .NET
(`IdentityModel`, `AddOAuth2Introspection`).

Gateway OIDC Thermis (`tools/oidc-gateway`) saat ini hanya menerima `Authorization: Bearer <access
token>` dan menolak Basic dengan `401 invalid_client`. Akibatnya resource server Duende harus diubah
kodenya sebelum bisa pindah ke Thermis.

Pemilik repo memilih **opsi 1**: resource server tidak berubah kodenya. Yang berubah hanya nilai
konfigurasinya: client ID dan secret diganti dengan milik client M2M yang didaftarkan di portal Thermis.

## Sasaran

- `POST /connect/introspect` menerima `Authorization: Basic` (client ID + secret client M2M Thermis)
  dengan token yang diperiksa di body, persis seperti panggilan ke Duende.
- `Authorization: Bearer` tetap diterima seperti sekarang (tidak ada yang rusak).
- Discovery mengumumkan `client_secret_basic` di `introspection_endpoint_auth_methods_supported`.
- Dukungan Basic bisa dimatikan dengan satu variabel env.

## Bukan sasaran

- Client ID dan secret yang ditentukan sendiri (opsi 2: client ID = nama ApiResource Duende, secret =
  ApiSecret lama). Itu bagian dari roadmap #9 (import client Duende).
- Kredensial pemanggil di body form (`client_id` + `client_secret`, `client_secret_post`). RFC 6749
  tidak menyarankannya, dan library .NET memakai Basic secara bawaan.
- Penyaringan jawaban per API resource (Duende hanya menjawab `active: true` untuk token milik
  ApiResource pemanggil). Perilakunya sama dengan jalur Bearer sekarang: pemanggil yang sah boleh
  memeriksa token apa saja; gerbangnya `INTROSPECT_REQUIRED_SCOPE`. Bisa jadi tahap berikutnya.
- Introspection lewat API resource yang punya secret sendiri. API resource Thermis tidak punya secret.

## Anti-sasaran

- Gateway tidak boleh pernah mencatat, menyimpan, atau mengembalikan secret pemanggil, termasuk di log
  error dan di kunci cache (kunci cache adalah hash, bukan kredensial).
- Kredensial yang salah tidak boleh pernah di-cache sebagai berhasil, dan kegagalan Hydra (5xx,
  timeout) tidak boleh dijawab sebagai `401` (pemanggil yang sah akan mengira secret-nya salah).
- Jalur Bearer yang sekarang tidak boleh berubah perilakunya.

## Pendekatan

| Pendekatan | Kenapa |
|---|---|
| **Dipilih: verifikasi lewat grant `client_credentials` ke Hydra.** Gateway meneruskan header Basic apa adanya ke endpoint token Hydra (`{UPSTREAM_URL}/oauth2/token`, `grant_type=client_credentials`). Token terbit = kredensial sah. | Satu-satunya cara yang tidak menyimpan secret di luar Hydra. Hydra juga sekaligus memeriksa grant, scope, dan token hook (aplikasi yang dinonaktifkan ditolak). |
| Ditolak: membandingkan secret dengan data client di Hydra admin. | Hydra hanya menyimpan hash secret; tidak bisa dibandingkan. |
| Ditolak: Thermis menyimpan hash secret sendiri. | Melanggar aturan arsitektur: Thermis tidak pernah menyimpan secret client Hydra. |

## Perilaku yang diputuskan

1. **Pemilihan jalur.** Header `Authorization` diperiksa:
   - `Bearer <token>`: jalur yang sekarang, tidak berubah.
   - `Basic <base64>`: jalur baru, kalau `INTROSPECT_BASIC_AUTH` tidak `false`.
   - Selain itu, atau Basic saat dimatikan: `401 invalid_client`. Header `WWW-Authenticate` menyebut
     `Basic realm="introspection"` (kalau Basic aktif) dan `Bearer realm="introspection"`.
2. **Bentuk header Basic** divalidasi sebelum dikirim ke Hydra, dengan aturan yang sama seperti
   `extractClientId` di `src/cors.mjs`: base64 yang sah, UTF-8 yang sah, ada titik dua, client ID tidak
   kosong (form-decoded, RFC 6749 §2.3.1). Header rusak dijawab `401 invalid_client` tanpa memanggil
   Hydra. Header diteruskan ke Hydra tanpa diubah.
3. **Verifikasi.** `POST {UPSTREAM_URL}/oauth2/token` dengan header Basic itu dan body
   `grant_type=client_credentials`, ditambah `scope=<INTROSPECT_REQUIRED_SCOPE>` kalau variabel itu
   diisi. Lewat limiter upstream yang sama dengan panggilan Hydra lainnya, dengan timeout upstream yang
   sama, dan dengan `x-request-id` diteruskan.
   - `200` dengan `access_token`: pemanggil sah. Client ID diambil dari header (untuk log).
   - Status `400`, `401`, atau `403` dari Hydra (secret salah, grant tidak diizinkan, scope tidak
     dimiliki; token hook menolak aplikasi nonaktif dengan `403`), atau jawaban apa pun yang body
     JSON-nya ber-`error: "access_denied"`: `401 invalid_client`. Pesan Hydra tidak diteruskan ke
     pemanggil (cukup "Client authentication failed"); kode error OAuth-nya dicatat di log (`reason`),
     tanpa secret. *(Revisi setelah review akhir: semula "semua `4xx`"; `404`, `408`, `429` dan `4xx`
     lain tidak menyangkut kredensial, jadi kini `502`.)*
   - Status lain, timeout, atau Hydra tidak terjangkau: `502 server_error` ("Introspection
     unavailable"), sama seperti kegagalan introspect admin sekarang. Limiter penuh: `503` seperti
     sekarang (`busy`).
4. **Cache pemanggil.** Hasil berhasil disimpan di cache pemanggil yang sudah ada (`callerCache`), dengan
   kunci `sha256("basic\0" + header)` sehingga tidak bercampur dengan kunci Bearer. Masa simpan:
   `INTROSPECT_CALLER_CACHE_SECONDS` (default 30), tidak pernah melewati `expires_in` token yang terbit.
   Hasil gagal tidak disimpan. `INTROSPECT_CALLER_CACHE_SECONDS=0` berarti setiap panggilan memverifikasi
   ulang. Panggilan bersamaan dengan kredensial yang sama berbagi satu panggilan ke Hydra (single-flight
   yang sudah ada).
   - Konsekuensi yang diterima: secret yang baru di-rotate, atau aplikasi yang baru dinonaktifkan, masih
     diterima paling lama selama masa simpan cache.
   - Konsekuensi yang diterima: setiap cache miss menerbitkan satu access token `client_credentials` di
     Hydra (dibersihkan janitor saat kedaluwarsa). Dengan cache 30 detik, paling banyak 2 per menit per
     pemanggil per proses gateway. Token itu tidak dipakai dan tidak dikembalikan. Karena melewati token
     hook, token ini ikut terhitung di metrik token portal ("Tokens issued", dan "denied" untuk aplikasi
     nonaktif); hal ini didokumentasikan.
5. **Setelah pemanggil sah**, introspection token di body berjalan persis seperti jalur Bearer sekarang
   (cache token, scope, `active: false` untuk token tak dikenal).
6. **Log.** Baris `token introspected` mendapat field `auth: "basic" | "bearer"`. Kegagalan autentikasi
   Basic dicatat (`level: warn`, client ID, status Hydra), tanpa secret dan tanpa header.
7. **Discovery.** `introspection_endpoint_auth_methods_supported` menjadi
   `["client_secret_basic", "bearer"]` saat Basic aktif, `["bearer"]` saat dimatikan.
8. **Konfigurasi.** Env gateway `INTROSPECT_BASIC_AUTH` (default `true`; hanya `false` yang mematikan).
   docker-compose: `INTROSPECT_BASIC_AUTH: ${GATEWAY_INTROSPECT_BASIC_AUTH:-true}`, didokumentasikan di
   `infra/docker/.env.example` bagian gateway.

## Syarat client pemanggil

Client M2M di Thermis dengan grant `client_credentials` dan metode autentikasi token
`client_secret_basic` (bawaan profil M2M). Client dengan `client_secret_post` atau `private_key_jwt`
ditolak oleh Hydra saat verifikasi, jadi ikut ditolak gateway. Kalau `INTROSPECT_REQUIRED_SCOPE`
diisi, client juga harus diizinkan meminta scope itu.

## Dokumentasi dan alat bantu

- `docs/architecture.md` (bagian `/connect/introspect`): kedua cara autentikasi, cara verifikasi,
  cache, syarat client.
- `infra/docker/.env.example` dan `docker-compose.yml`: `GATEWAY_INTROSPECT_BASIC_AUTH`; perbaiki juga
  komentar `INTROSPECT_REQUIRED_SCOPE` agar berlaku untuk kedua cara.
- `docs/security-checklist.md`: baris kontrol introspection (otorisasi pemanggil, secret tidak pernah
  dicatat).
- Koleksi Postman `docs/postman/thermis-oidc.postman_collection.json`: request introspect dengan Basic.

## Pengujian

- Unit test gateway (`tools/oidc-gateway/test/gateway.test.mjs`, Hydra palsu): Basic sah, secret salah,
  header rusak (tanpa panggilan ke Hydra), Hydra 5xx menjadi `502`, cache pemanggil (kredensial sah
  tidak memanggil endpoint token lagi, kredensial salah selalu memanggil), scope wajib ikut dikirim,
  Basic dimatikan, discovery, secret tidak muncul di log.
- Integration test dengan Hydra sungguhan dan token hook (`apps/backend-api/test/integration`, gateway
  di :4444 seperti `internal.test.ts`): client M2M `client_secret_basic` memanggil `/connect/introspect`
  dengan Basic dan mendapat `active: true` untuk token miliknya; secret salah mendapat `401`; aplikasi
  yang dinonaktifkan mendapat `401`.

## Diserahkan ke pelaksana

- Struktur kode di dalam gateway (fungsi verifikasi di `introspection.mjs` atau modul kecil sendiri),
  asalkan perilaku di atas terpenuhi dan jalur Bearer tidak berubah.
- Bentuk persis pesan log, selama tidak memuat secret atau header.
