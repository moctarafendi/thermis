# Postman: endpoint OIDC Thermis (`/connect/*`)

Dua file untuk di-import ke Postman:

| File | Isi |
|---|---|
| `thermis-oidc.postman_collection.json` | Semua request beserta tes otomatis |
| `thermis-local.postman_environment.json` | Variabel dan credential (isi dengan nilai Anda) |

## Pemakaian

1. Postman → **Import** → pilih kedua file, lalu pilih environment **Thermis Local**.
2. Buka environment, ganti nilai `REPLACE_ME`:

| Variabel | Isi |
|---|---|
| `base_url` | URL issuer (gateway). Lokal: `http://localhost:4444` |
| `client_id` / `client_secret` | Aplikasi M2M (grant `client_credentials`). Buat di portal Thermis; secret hanya tampil sekali |
| `client_id_user` / `client_secret_user` | Aplikasi untuk login user (authorization code + PKCE). Secret kosong untuk SPA/native |
| `scope_user` | Default `openid profile email offline_access` |
| `redirect_uri` | Default `https://oauth.pstmn.io/v1/callback`. Daftarkan URI ini di aplikasi |
| `post_logout_redirect_uri` | Harus terdaftar di aplikasi |
| `scope_m2m`, `audience` | Opsional, kosongkan bila tidak dipakai |

`access_token`, `refresh_token`, `id_token` terisi otomatis oleh tes script, jangan diisi manual.

3. Jalankan folder berurutan (Collection Runner atau satu per satu):

| Folder | Fungsi |
|---|---|
| 0. Discovery and keys | Cek discovery dan JWKS memakai path `/connect/*` |
| 1. Client credentials (M2M) | Ambil token; otomatis disimpan ke `access_token` |
| 2. Authorization code + PKCE | Login user lewat browser: tab **Auth** folder → *Get New Access Token*, lalu UserInfo / refresh / logout |
| 3. Token management | Introspect (`/connect/introspect`) dan revocation |
| 4. Legacy Hydra paths | Bukti path asli Hydra (`/oauth2/token`) masih jalan |

## Catatan

- **Jangan commit credential asli.** File environment di repo hanya berisi placeholder. Untuk nilai asli, buat salinan environment di Postman (atau file lokal yang di-gitignore).
- **Introspect** memakai `Authorization: Bearer {{access_token}}` sebagai identitas pemanggil. **Introspect with Basic** memakai `Authorization: Basic` dengan `introspect_client_id` / `introspect_client_secret` (aplikasi M2M, `client_secret_basic`), seperti resource server yang memanggil Duende. Token yang dicek ada di `token_to_introspect` (kosong = `access_token`). Jalankan Revocation lalu Introspect lagi: hasilnya harus `{"active": false}`.
- Default autentikasi client adalah **Basic** (`client_secret_basic`). Jika aplikasi didaftarkan dengan `client_secret_post`, pindahkan `client_id`/`client_secret` ke body dan set Auth ke *No Auth*.
- Folder 2 butuh browser (login Microsoft/B2C), jadi tidak bisa dijalankan di CI/newman.

## Jalankan lewat CLI (opsional)

```bash
npx newman run thermis-oidc.postman_collection.json -e thermis-local.postman_environment.json \
  --env-var client_id=... --env-var client_secret=... \
  --folder "0. Discovery and keys" --folder "1. Client credentials (M2M)" --folder "3. Token management"
```
