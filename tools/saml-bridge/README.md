# Thermis SAML bridge

SAML 2.0 Identity Provider for applications that only speak SAML (e.g. UL360). SAML applications are
registered in the portal (type *SAML 2.0 Application*: SP metadata, NameID format, attributes, signature
rules, identity providers). Each one gets its own OAuth client in Hydra, configured by Thermis; the
bridge signs in as that client (authorization code + PKCE, `private_key_jwt`) and translates the result
into a signed SAML response. Sign-in, MFA, federation (Entra ID) and the session stay in the login app.

```
SP ──AuthnRequest──► <issuer>/saml/sso ──(gateway or ingress)──► saml-bridge
                                                                   │ verify request, SP registered, ACS from metadata
saml-bridge ──302──► <issuer>/connect/authorize (code + PKCE) ──► Hydra ⇄ login app
Hydra ──code──► <issuer>/saml/oidc-callback ──► saml-bridge
                                                   │ token + ID token check + userinfo (via OIDC_INTERNAL_URL)
saml-bridge ──signed SAML Response (auto-POST) + RelayState──► SP ACS
```

It is served under `/saml` on the issuer host, so the SAML IdP and the OIDC issuer share one public
address: in docker-compose the gateway forwards `/saml/*` (`SAML_BRIDGE_URL`), in Kubernetes the
ingress does (`infra/k8s/components/saml-bridge`).

| Endpoint | |
|---|---|
| `GET /saml/metadata` | IdP metadata. entityID = `<SAML_PUBLIC_URL>/saml/metadata`. Give this to the SP. |
| `GET\|POST /saml/sso` | AuthnRequest, HTTP-Redirect or HTTP-POST binding |
| `GET /saml/oidc-callback` | `redirect_uri` of every SAML application's OAuth client |
| `GET /saml/jwks` | The bridge's client-authentication public key (`jwks_uri` of those clients; Hydra fetches it) |
| `GET /health/live`, `/health/ready` | probes (not routed publicly) |

## Configuration

| Variable | Default | |
|---|---|---|
| `SAML_PUBLIC_URL` | required | Public issuer URL (e.g. `https://id.thermis.example.com`). Fixes the entityID: **choose it before registering with an SP**; changing it means every SP re-imports the metadata. |
| `OIDC_ISSUER` | `SAML_PUBLIC_URL` | Thermis issuer (the ID token's `iss`). |
| `OIDC_INTERNAL_URL` | `OIDC_ISSUER` | Where server-to-server OIDC calls go (discovery, token, userinfo, JWKS), e.g. `http://gateway:4444`. The browser always uses the public endpoints. |
| `OIDC_TOKEN_AUDIENCE` | `<OIDC_ISSUER>/oauth2/token` | `aud` of the client assertions. Hydra checks it against its own token URL, not `/connect/token`. |
| `THERMIS_INTERNAL_API_URL` / `INTERNAL_SERVICE_TOKEN` | required | The API's internal listener (`http://api:4001`) and the login app's service token: the SAML applications are read from `GET /internal/v1/saml/service-providers`. |
| `SP_REFRESH_SECONDS` | `30` | How often the list is reloaded. An AuthnRequest from an unknown entityID reloads it at once (at most every 5 s); if the API is down the last list is kept. |
| `SAML_SIGNING_KEY[_FILE]` / `SAML_SIGNING_CERT[_FILE]` | required | PEM key pair the responses are signed with (RSA-SHA256). |
| `OIDC_CLIENT_KEY[_FILE]` | the signing key | RSA key for `private_key_jwt`; its public half is served at `/saml/jwks`. Set it to keep SAML signing and client authentication apart. |
| `SAML_TRANSACTION_SECRET` | required | ≥ 32 characters; encrypts the sign-in-in-progress cookie. Same on every pod. |
| `SAML_WANT_AUTHN_REQUESTS_SIGNED` | `true` | Published in the metadata (each application can still turn the check off). |
| `SAML_ASSERTION_LIFETIME_SECONDS` | `300` | Assertion `NotOnOrAfter`. |
| `SAML_TRANSACTION_SECONDS` | `600` | How long a sign-in may take. |
| `PORT` / `HOST` | `4600` / `0.0.0.0` | |
| `LOG_ENABLED` / `LOG_LEVEL` | `true` / `info` | JSON lines on stdout, like the other services. |
| `METRICS_PORT` | – | Prometheus metrics (GET /metrics) on this port; unset = off. Never route it publicly. |

The API needs `SAML_BRIDGE_PUBLIC_URL` (= `SAML_PUBLIC_URL`) and `SAML_BRIDGE_JWKS_URI` (where Hydra
reaches `/saml/jwks`, e.g. `http://saml-bridge:4600/saml/jwks`) to register SAML applications.

### SAML applications (portal)

| Setting | |
|---|---|
| SP metadata | Pasted or uploaded XML. The API checks it (one SP, entityID, an HTTP-POST ACS that is https outside development, no DOCTYPE) and stores entityID and ACS. An entityID belongs to one application. |
| NameID format | `emailAddress` (user's email), `persistent` (Thermis subject), `unspecified` (email, else subject). |
| Attributes | SAML attribute name → user claim (`sub`, `email`, `name`, `given_name`, `family_name`, `preferred_username`, `groups`, `roles`, …). Missing values are left out; arrays become several values. |
| Require signed requests | Default on; needs a signing certificate in the metadata. |
| Sign the whole response | Default on: Response and assertion signed (assertion signing also follows the metadata's `WantAssertionsSigned`). |
| Identity providers | As for any application: which sign-in methods its users get. |

The OAuth client of a SAML application is managed by Thermis: `private_key_jwt` (RS256) with the
bridge's JWKS, redirect URI `<issuer>/saml/oidc-callback`, `authorization_code` + PKCE, scopes
`openid email profile`, no consent screen, no refresh tokens. Disabling the application in the portal
removes it from the bridge's list.

## Sign-in failures (SAML error response)

When the sign-in fails after a valid AuthnRequest, the SP receives a signed SAML Response without an
assertion, in the format Azure AD B2C uses, at its ACS with the original RelayState:

```xml
<samlp:Response … InResponseTo="(AuthnRequest ID)">
  <samlp:Status>
    <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Responder"/>
    <samlp:StatusMessage>Id:(correlation id) ; Message: THERMIS-SAML-001: The user cancelled the sign-in or access was denied.</samlp:StatusMessage>
    <samlp:StatusDetail><IsPolicySpecificError>true</IsPolicySpecificError></samlp:StatusDetail>
  </samlp:Status>
</samlp:Response>
```

| Code | When |
|---|---|
| `THERMIS-SAML-001` | Cancelled or denied at the login app (`access_denied`) |
| `THERMIS-SAML-002` | Passive request (`IsPassive`) and the user is not signed in (`login_required`, …) |
| `THERMIS-SAML-003` | Any other sign-in error from Thermis |
| `THERMIS-SAML-004` | The code could not be redeemed (token endpoint, ID token or userinfo check failed) |
| `THERMIS-SAML-005` | The user has no value for the application's NameID format (e.g. no email) |

The correlation id is in the bridge's log line `SAML error response issued` with the cause. Requests
the bridge cannot trust (unknown SP, bad signature, unregistered ACS, expired or foreign sign-in) get
an error page instead: there is no verified address to answer to.

## Debugging

- **Every error page has a reference** (`Reference: <uuid>` on the page, `X-Correlation-Id` header).
  The bridge's log line with the same `correlationId` has the cause: `AuthnRequest rejected` with
  `reason` (`verification_failed` + samlify's error, `no_saml_request`, `undecodable`,
  `relay_state_too_long`, `no_id`), `AuthnRequest from unknown service provider` (`issuer`),
  `AuthnRequest asks for an unregistered ACS`, `sign-in callback without a usable transaction`
  (`reason`: `no_cookie` = other browser / cookies blocked / callback opened twice, `expired`,
  `invalid` = tampered or `SAML_TRANSACTION_SECRET` differs between pods, `state_mismatch`).
- **SAML error responses** carry the correlation id in `StatusMessage`; the log line `SAML error
  response issued` has the cause (`oidcError`, the token error, the missing NameID format).
- **Successful sign-ins** log `AuthnRequest accepted` and `SAML response issued` with the AuthnRequest
  ID (`samlRequestId`) and the user's `sub`.
- **Request id**: every log line carries `requestId`, the `X-Request-Id` the gateway forwarded (or a
  new one); it is returned in the response and sent with the bridge's token, userinfo and JWKS calls,
  so the gateway's and Hydra's lines for the same sign-in share it.
- **Metrics** (`METRICS_PORT`): `saml_responses_total{result}` (success or THERMIS-SAML code),
  `saml_requests_rejected_total{kind}`, `saml_service_providers`, `http_requests_total{route}`.
- SAML messages are not logged (personal data). To see the XML exchanged with an SP, use a browser
  extension such as SAML-tracer: both directions pass through the browser.
- Library notices (samlify's `console.warn`) are written as JSON `library notice` lines at debug level.
- End to end through the real login app and API: `scripts/e2e/saml-stack.mts`; load:
  `scripts/loadtest/saml.k6.js` (both described in `scripts/loadtest/README.md`).

## Security notes

- **Schema validation** uses `libxml2-wasm` (pinned). The validator samlify suggests,
  `@authenio/samlify-node-xmllint`, kept ~1.8 MB per validation (592 MB after 300 messages in the
  spike), so it is not used. libxml2 can only open the bundled schemas (in-memory input provider):
  a message cannot read a local file or a URL through an external entity or DTD.
- **Sign-in state** is an AES-256-GCM cookie per sign-in (`Path=/saml/oidc-callback`, HttpOnly,
  SameSite=Lax, Secure on https), bound to the browser that started it and cleared at the callback.
  No shared store: any pod can finish a sign-in another pod started.
- **AuthnRequest**: signature required by default, issuer must be registered, an
  `AssertionConsumerServiceURL` that is not the metadata's ACS is refused, RelayState ≤ 512 bytes.
- **OIDC**: code + PKCE + nonce; the ID token is verified (RS256 signature, iss, aud/azp, exp,
  nonce) and userinfo must have the same subject.
- **Response**: values are XML-escaped; attribute values are inserted after the template pass, so a
  claim can never be read as a template placeholder. The auto-POST page has a CSP that allows the form
  to post only to the SP's ACS origin.
- **Client authentication**: no client secret exists. The bridge signs a short-lived RFC 7523 client
  assertion per token request; Hydra verifies it with the bridge's JWKS.
- **Replay** of a Response is the SP's job (InResponseTo, assertion ID). Make sure the SP checks it.

## Not done yet

- Single Logout, IdP-initiated SSO, encrypted assertions.
- `AuthnContextClassRef` from `acr`/`amr` (always `PasswordProtectedTransport` now), `RequestedAuthnContext`.
- Key rollover with two certificates in the metadata.

## Tests

```bash
yarn workspace @thermis/saml-bridge test          # unit + full flows with a fake OpenID Provider (no stack)
yarn workspace @thermis/saml-bridge test:stack    # through the running gateway and Hydra (see test/stack.e2e.mjs)
```

`test:stack` needs Hydra (admin on `HYDRA_ADMIN`), the gateway started with
`SAML_BRIDGE_URL=http://127.0.0.1:4600` and the API's token hook; it creates a temporary
`private_key_jwt` client in Hydra as the API does for a SAML application, and deletes it again.
