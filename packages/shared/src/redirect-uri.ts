import type { ApplicationType, DeploymentEnvironment } from "./enums";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface UriCheck {
  ok: boolean;
  reason?: string;
}

const fail = (reason: string): UriCheck => ({ ok: false, reason });

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
}

/**
 * Strict redirect URI validation (RFC 6749 §3.1.2, RFC 8252 for native apps,
 * OAuth 2.0 Security BCP). Hydra performs exact string matching at runtime; this
 * check stops unsafe values from ever being registered.
 */
export function checkRedirectUri(
  raw: string,
  appType: ApplicationType,
  environment: DeploymentEnvironment,
): UriCheck {
  const uri = raw.trim();
  if (uri !== raw) return fail("Must not contain leading or trailing whitespace");
  if (uri.length > 2000) return fail("Too long");
  if (uri.includes("*")) return fail("Wildcards are not allowed");
  const url = parse(uri);
  if (!url) return fail("Not an absolute URI");
  if (url.hash || uri.includes("#")) return fail("Fragments are not allowed");
  if (url.username || url.password) return fail("Credentials in the URI are not allowed");

  const scheme = url.protocol.replace(/:$/, "");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);

  if (appType === "NATIVE") {
    if (scheme === "https") {
      if (isIpLiteral(url.hostname) && !loopback) return fail("IP literal hosts are not allowed");
      return { ok: true };
    }
    if (scheme === "http") {
      // RFC 8252 §7.3: loopback IP literal with any port. `localhost` is NOT RECOMMENDED.
      if (url.hostname === "127.0.0.1" || url.hostname === "[::1]") return { ok: true };
      return fail("Native apps may only use http with the 127.0.0.1 or [::1] loopback address");
    }
    // RFC 8252 §7.1: private-use scheme based on a reverse domain name.
    if (/^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+$/.test(scheme)) {
      if (["javascript", "data", "file", "vbscript"].includes(scheme)) return fail("Scheme not allowed");
      return { ok: true };
    }
    return fail("Native apps must use https, a loopback address, or a reverse-domain private-use scheme (com.example.app:/callback)");
  }

  if (scheme === "https") {
    if (isIpLiteral(url.hostname) && !loopback) return fail("IP literal hosts are not allowed");
    if (environment === "PRODUCTION" && loopback) return fail("Loopback redirect URIs are not allowed in Production");
    return { ok: true };
  }
  if (scheme === "http") {
    if (!loopback) return fail("http is only allowed for localhost");
    if (environment === "PRODUCTION") return fail("http redirect URIs are not allowed in Production");
    return { ok: true };
  }
  return fail("Only https (or http://localhost outside Production) is allowed");
}

/** CORS origins must be bare origins: scheme://host[:port] with no path, query or fragment. */
export function checkCorsOrigin(raw: string, environment: DeploymentEnvironment): UriCheck {
  const url = parse(raw);
  if (!url) return fail("Not a valid origin");
  if (raw.includes("*")) return fail("Wildcards are not allowed");
  if (url.origin !== raw) return fail(`Must be a bare origin, e.g. ${url.origin}`);
  if (url.protocol === "https:") return { ok: true };
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && environment !== "PRODUCTION") {
    return { ok: true };
  }
  return fail("Origins must use https (http://localhost allowed outside Production)");
}

/** Generic "must be https" check used for logos, JWKS URIs and IdP endpoints. */
export function checkHttpsUrl(raw: string, allowLoopbackHttp = false): UriCheck {
  const url = parse(raw);
  if (!url) return fail("Not a valid URL");
  if (url.username || url.password) return fail("Credentials in the URL are not allowed");
  if (url.protocol === "https:") return { ok: true };
  if (allowLoopbackHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: true };
  }
  return fail("Must use https");
}
