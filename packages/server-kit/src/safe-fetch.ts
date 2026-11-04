import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch, type RequestInit, type Response } from "undici";

/**
 * Outbound HTTP client for administrator-supplied URLs (OIDC discovery, JWKS,
 * upstream token endpoints). Defends against SSRF:
 *   - https only (http allowed for loopback only when explicitly enabled for dev)
 *   - every resolved address is checked *at connect time* (no DNS-rebinding TOCTOU)
 *   - private, loopback, link-local, CGNAT, multicast and reserved ranges are refused
 *   - redirects are not followed
 *   - strict timeout and response-size cap
 */
export interface SafeFetchOptions {
  allowLoopbackHttp?: boolean;
  /** Optional host suffix allow-list (e.g. ["login.microsoftonline.com"]). */
  allowedHostSuffixes?: string[];
  timeoutMs?: number;
  maxBytes?: number;
}

export class SafeFetchError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_URL"
      | "SCHEME_NOT_ALLOWED"
      | "HOST_NOT_ALLOWED"
      | "ADDRESS_NOT_ALLOWED"
      | "REDIRECT_NOT_ALLOWED"
      | "RESPONSE_TOO_LARGE"
      | "TIMEOUT"
      | "NETWORK",
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  let ip = ipaddr.parse(address);
  if (ip.kind() === "ipv6" && (ip as ipaddr.IPv6).isIPv4MappedAddress()) {
    ip = (ip as ipaddr.IPv6).toIPv4Address();
  }
  return ip.range() === "unicast";
}

function isLoopbackAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  return ipaddr.parse(address).range() === "loopback";
}

function guardedLookup(allowLoopback: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return (callback as (e: Error) => void)(err);
      const list = addresses as LookupAddress[];
      const bad = list.find((a) => !(isPublicAddress(a.address) || (allowLoopback && isLoopbackAddress(a.address))));
      if (bad || list.length === 0) {
        return (callback as (e: Error) => void)(
          new SafeFetchError(`Resolved address for ${hostname} is not publicly routable`, "ADDRESS_NOT_ALLOWED"),
        );
      }
      if ((options as { all?: boolean }).all) {
        (callback as (e: null, a: LookupAddress[]) => void)(null, list);
      } else {
        (callback as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
      }
    });
  };
}

const agents = new Map<boolean, Agent>();
function agentFor(allowLoopback: boolean): Agent {
  let agent = agents.get(allowLoopback);
  if (!agent) {
    agent = new Agent({
      connect: { lookup: guardedLookup(allowLoopback), timeout: 5_000 },
      headersTimeout: 8_000,
      bodyTimeout: 8_000,
      maxRedirections: 0,
    } as ConstructorParameters<typeof Agent>[0]);
    agents.set(allowLoopback, agent);
  }
  return agent;
}

/** Validates a URL against the scheme/host policy without fetching it. */
export function assertFetchableUrl(raw: string | URL, opts: SafeFetchOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError("Invalid URL", "INVALID_URL");
  }
  const host = url.hostname.toLowerCase();
  const loopbackHost = LOOPBACK_NAMES.has(host);
  if (url.username || url.password) throw new SafeFetchError("Credentials in URLs are not allowed", "INVALID_URL");
  if (url.protocol === "http:") {
    if (!(opts.allowLoopbackHttp && loopbackHost)) {
      throw new SafeFetchError("Only https URLs are allowed", "SCHEME_NOT_ALLOWED");
    }
  } else if (url.protocol !== "https:") {
    throw new SafeFetchError("Only https URLs are allowed", "SCHEME_NOT_ALLOWED");
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  if (isIP(bareHost)) {
    const ok = isPublicAddress(bareHost) || (opts.allowLoopbackHttp && isLoopbackAddress(bareHost));
    if (!ok) throw new SafeFetchError("IP address is not publicly routable", "ADDRESS_NOT_ALLOWED");
  }
  if (opts.allowedHostSuffixes?.length && !(opts.allowLoopbackHttp && loopbackHost)) {
    const allowed = opts.allowedHostSuffixes.some((s) => host === s || host.endsWith(`.${s.replace(/^\./, "")}`));
    if (!allowed) throw new SafeFetchError(`Host ${host} is not in the allow-list`, "HOST_NOT_ALLOWED");
  }
  return url;
}

export async function safeFetch(input: string | URL, init: RequestInit = {}, opts: SafeFetchOptions = {}): Promise<Response> {
  const url = assertFetchableUrl(input, opts);
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const signal = init.signal ? AbortSignal.any([init.signal as AbortSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await undiciFetch(url, { ...init, redirect: "manual", signal, dispatcher: agentFor(!!opts.allowLoopbackHttp) });
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof SafeFetchError) throw cause;
    if ((err as Error).name === "TimeoutError" || (err as Error).name === "AbortError") {
      throw new SafeFetchError(`Request to ${url.host} timed out`, "TIMEOUT");
    }
    const msg = cause instanceof Error ? cause.message : (err as Error).message;
    throw new SafeFetchError(`Request to ${url.host} failed: ${msg}`, "NETWORK");
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new SafeFetchError(`Redirects are not followed (HTTP ${res.status} from ${url.host})`, "REDIRECT_NOT_ALLOWED");
  }
  return limitBody(res, opts.maxBytes ?? 512 * 1024);
}

/** Wraps the response so reading more than `maxBytes` fails. */
async function limitBody(res: Response, maxBytes: number): Promise<Response> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new SafeFetchError("Response too large", "RESPONSE_TOO_LARGE");
  }
  if (!res.body) return res;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new SafeFetchError("Response too large", "RESPONSE_TOO_LARGE");
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  return new (res.constructor as typeof Response)(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** GET JSON with an `application/json` content-type check. */
export async function safeFetchJson<T = unknown>(url: string | URL, opts: SafeFetchOptions = {}): Promise<{ status: number; json: T; tls: boolean }> {
  const res = await safeFetch(url, { headers: { accept: "application/json" } }, opts);
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok) throw new SafeFetchError(`HTTP ${res.status} from ${new URL(url).host}`, "NETWORK");
  if (!/json/i.test(type)) throw new SafeFetchError(`Expected JSON but got '${type || "no content-type"}'`, "NETWORK");
  const json = (await res.json()) as T;
  return { status: res.status, json, tls: new URL(url).protocol === "https:" };
}
