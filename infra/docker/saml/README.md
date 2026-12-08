# SAML bridge configuration (docker compose)

This folder is mounted read-only into the `saml-bridge` container as `/config`. It holds only the
bridge's key pair; everything except this README and `.gitignore` is ignored by git.

| File | Content |
|---|---|
| `saml-signing.key` / `saml-signing.crt` | Key pair the bridge signs SAML responses with (certificate published in the IdP metadata). The private key also authenticates the bridge to Thermis (`private_key_jwt`, public key at `/saml/jwks`) unless `OIDC_CLIENT_KEY_FILE` points at a separate key. |

SAML applications (the service providers, e.g. UL360) are **registered in the portal**: Applications →
Register application → type *SAML 2.0 Application*, with the SP's metadata, NameID format and
attributes. The bridge picks up new or changed applications within seconds.

## Setup

1. **Key pair** (self-signed is normal for SAML; valid 3 years here):
   ```bash
   openssl req -x509 -newkey rsa:3072 -nodes -days 1095 -subj "/CN=Thermis SAML" \
     -keyout saml-signing.key -out saml-signing.crt
   ```
   (Git Bash: prefix with `MSYS_NO_PATHCONV=1`.) The container runs as user `node`: the key must be
   readable by it (`chmod 644 saml-signing.key` on a single-tenant host, or mount it as a secret).
2. **`.env`**:
   ```
   GATEWAY_SAML_BRIDGE_URL=http://saml-bridge:4600
   SAML_BRIDGE_PUBLIC_URL=<same as HYDRA_ISSUER>
   SAML_BRIDGE_JWKS_URI=http://saml-bridge:4600/saml/jwks
   SAML_TRANSACTION_SECRET=<openssl rand -hex 32>
   ```
3. `docker compose --profile saml up -d --build saml-bridge && docker compose up -d gateway api`
4. Register the application in the portal and give the SP the values shown there
   (IdP metadata URL `<HYDRA_ISSUER>/saml/metadata`).

Rotating the key: SPs pin the certificate from our metadata, so agree a date with each SP, replace
both files, restart the bridge, and have each SP re-import the metadata.
