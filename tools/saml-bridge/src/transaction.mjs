// The sign-in in progress between the SP's AuthnRequest and Hydra's callback, kept in an encrypted,
// HttpOnly cookie instead of server memory: any bridge pod can finish a sign-in another pod started,
// and nothing needs a shared store.
//
// - AES-256-GCM, key derived from SAML_TRANSACTION_SECRET (tampering or another secret = rejected).
// - One cookie per sign-in, named after its OIDC `state`, so sign-ins in two tabs do not collide.
// - Bound to the browser that started it (an attacker cannot finish someone else's sign-in with only
//   the callback URL) and short-lived; the callback clears it. Hydra's code is single use as well.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const COOKIE_PREFIX = "thermis_saml_tx_";
export const CALLBACK_PATH = "/saml/oidc-callback";

export function createTransactionStore({ secret, lifetimeMs = 600_000, secure = true, now = Date.now }) {
  const key = Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "thermis-saml-bridge/transaction/v1", 32));
  const cookieName = (state) => `${COOKIE_PREFIX}${state.slice(0, 16)}`;
  const attributes = (maxAgeSeconds) =>
    `Path=${CALLBACK_PATH}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

  const seal = (payload) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  };
  const unseal = (value) => {
    const raw = Buffer.from(value, "base64url");
    if (raw.length < 29) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
    } catch {
      return null;
    }
  };

  return {
    /** Starts a sign-in: returns { state, setCookie }. */
    begin(data) {
      const state = randomBytes(24).toString("base64url");
      const value = seal({ ...data, state, exp: now() + lifetimeMs });
      return { state, setCookie: `${cookieName(state)}=${value}; ${attributes(Math.ceil(lifetimeMs / 1000))}` };
    },
    /** Finishes a sign-in: the data for `state` from the request's cookies, or null. Always clears. */
    finish(state, cookieHeader) {
      const clear = state ? `${cookieName(state)}=; ${attributes(0)}` : null;
      if (!state) return { data: null, clear };
      const name = cookieName(state);
      const value = String(cookieHeader ?? "")
        .split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${name}=`))
        ?.slice(name.length + 1);
      const data = value ? unseal(value) : null;
      const valid = data && data.state === state && typeof data.exp === "number" && data.exp > now();
      return { data: valid ? data : null, clear };
    },
  };
}
