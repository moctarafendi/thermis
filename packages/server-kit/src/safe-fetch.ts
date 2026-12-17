import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import net, { type Socket } from "node:net";
import { connect as tlsConnectRaw } from "node:tls";
import { Agent, ProxyAgent, fetch as undiciFetch, type RequestInit, type Response } from "undici";

/**
 * Outbound HTTP client for administrator-supplied URLs (OIDC discovery, JWKS,
 * upstream token endpoints). Defends against SSRF:
 *   - https only (http allowed for loopback only when explicitly enabled for dev)
 *   - every resolved address is checked *at connect time* (no DNS-rebinding TOCTOU)
 *   - private, loopback, link-local, CGNAT, multicast and reserved ranges are refused
 *   - redirects are not followed
 *   - strict timeout and response-size cap
 *
 * Outbound proxy (optional). When OUTBOUND_PROXY_URL (or HTTPS_PROXY) is set, https requests are
 * tunnelled through it with CONNECT. The proxy resolves DNS, so the connect-time address check above
 * cannot run; instead a proxied request must (a) not look like an internal name and (b) match the
 * caller's host allow-list, or OUTBOUND_PROXY_ALLOWED_HOSTS when the caller supplies none.
 * NO_PROXY hosts and dev loopback hosts bypass the proxy and keep the full address check.
 *   OUTBOUND_PROXY_URL            http://host:port (credentials may be given as http://user:pass@host:port)
 *   OUTBOUND_PROXY_ALLOWED_HOSTS  comma-separated host suffixes for calls without their own allow-list
 *   NO_PROXY                      comma-separated hosts/suffixes that must not use the proxy
 *   OUTBOUND_CONNECT_TIMEOUT_MS   TCP/TLS connect timeout (default 5000)
 *   OUTBOUND_TIMEOUT_MS           whole-request timeout when the caller sets none (default 8000)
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
      | "PROXY_CONFIG"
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

function envMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const connectTimeoutMs = () => envMs("OUTBOUND_CONNECT_TIMEOUT_MS", 5_000);
const requestTimeoutMs = () => envMs("OUTBOUND_TIMEOUT_MS", 8_000);

const agents = new Map<boolean, Agent>();
function agentFor(allowLoopback: boolean): Agent {
  let agent = agents.get(allowLoopback);
  if (!agent) {
    agent = new Agent({
      connect: { lookup: guardedLookup(allowLoopback), timeout: connectTimeoutMs() },
      headersTimeout: requestTimeoutMs(),
      bodyTimeout: requestTimeoutMs(),
      maxRedirections: 0,
    } as ConstructorParameters<typeof Agent>[0]);
    agents.set(allowLoopback, agent);
  }
  return agent;
}

/* ───────────────────────── outbound proxy ───────────────────────── */

export interface ProxySettings {
  uri: string;
  noProxy: string[];
  allowedHosts: string[];
}

const csv = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** Proxy configuration from the environment, or null when no proxy is configured. */
export function proxySettings(env: NodeJS.ProcessEnv = process.env): ProxySettings | null {
  const uri = [env.OUTBOUND_PROXY_URL, env.HTTPS_PROXY, env.https_proxy].map((v) => v?.trim()).find(Boolean);
  if (!uri) return null;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new SafeFetchError("The outbound proxy URL (OUTBOUND_PROXY_URL / HTTPS_PROXY) is not a valid URL", "PROXY_CONFIG");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SafeFetchError("The outbound proxy URL must start with http:// or https://", "PROXY_CONFIG");
  }
  // undici rejects a proxy URL that has a path, so "http://proxy:8080/" is reduced to its origin (credentials kept).
  const auth = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@` : "";
  const origin = `${parsed.protocol}//${auth}${parsed.host}`;
  return { uri: origin, noProxy: csv(env.NO_PROXY ?? env.no_proxy), allowedHosts: csv(env.OUTBOUND_PROXY_ALLOWED_HOSTS) };
}

function hostMatches(host: string, patterns: string[]): boolean {
  return patterns.some((raw) => {
    if (raw === "*") return true;
    const p = raw.replace(/:\d+$/, "").replace(/^\*?\./, "");
    return p !== "" && (host === p || host.endsWith(`.${p}`));
  });
}

/** The proxy to use for this URL, or null for a direct connection. */
export function proxyFor(url: URL, opts: SafeFetchOptions = {}, env: NodeJS.ProcessEnv = process.env): ProxySettings | null {
  const settings = proxySettings(env);
  if (!settings) return null;
  const host = url.hostname.toLowerCase();
  if (opts.allowLoopbackHttp && LOOPBACK_NAMES.has(host)) return null;
  if (hostMatches(host, settings.noProxy)) return null;
  return settings;
}

const INTERNAL_SUFFIXES = [".local", ".internal", ".localhost", ".lan", ".home.arpa"];

/** Host policy for proxied requests, replacing the connect-time address check the proxy makes impossible. */
export function assertProxiedHost(url: URL, opts: SafeFetchOptions, settings: ProxySettings): void {
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new SafeFetchError(
      `Host ${host} looks like an internal name and cannot be reached through the outbound proxy`,
      "HOST_NOT_ALLOWED",
    );
  }
  if (!opts.allowedHostSuffixes?.length && !hostMatches(host, settings.allowedHosts)) {
    throw new SafeFetchError(
      `Host ${host} is not allowed through the outbound proxy; add it to OUTBOUND_PROXY_ALLOWED_HOSTS`,
      "HOST_NOT_ALLOWED",
    );
  }
}

const proxyAgents = new Map<string, ProxyAgent>();
function proxyAgentFor(uri: string): ProxyAgent {
  let agent = proxyAgents.get(uri);
  if (!agent) {
    agent = new ProxyAgent({
      uri,
      connectTimeout: connectTimeoutMs(),
      headersTimeout: requestTimeoutMs(),
      bodyTimeout: requestTimeoutMs(),
    } as ConstructorParameters<typeof ProxyAgent>[0]);
    proxyAgents.set(uri, agent);
  }
  return agent;
}

/* ───────────────────────── tracing ───────────────────────── */

/** One outbound request as seen by safeFetch. Query strings and credentials are never included. */
export interface OutboundTrace {
  method: string;
  host: string;
  path: string;
  /** "direct" or the proxy host:port the request was tunnelled through. */
  via: string;
  ms: number;
  status?: number;
  code?: string;
  error?: string;
}

let tracer: ((e: OutboundTrace) => void) | null = null;
/** Registers a callback that receives every outbound request (for logging). Pass null to remove it. */
export function setOutboundTrace(fn: ((e: OutboundTrace) => void) | null): void {
  tracer = fn;
}
function trace(e: OutboundTrace): void {
  try {
    tracer?.(e);
  } catch {
    /* logging must never break a request */
  }
}

/**
 * Opens a CONNECT tunnel to host:port through the proxy and resolves with the connected socket, for callers
 * that need a raw TLS socket (certificate inspection). Rejects with a message that names the proxy.
 */
export function connectViaProxy(proxyUri: string, host: string, port: number, timeoutMs: number = connectTimeoutMs()): Promise<Socket> {
  const p = new URL(proxyUri);
  const secure = p.protocol === "https:";
  const proxyPort = Number(p.port) || (secure ? 443 : 80);
  const creds = p.username ? `${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}` : "";
  const auth = creds ? `Proxy-Authorization: Basic ${Buffer.from(creds).toString("base64")}\r\n` : "";
  return new Promise<Socket>((resolve, reject) => {
    const socket: Socket = secure
      ? (tlsConnectRaw({ host: p.hostname, port: proxyPort, servername: p.hostname }) as unknown as Socket)
      : net.connect(proxyPort, p.hostname);
    let buf = Buffer.alloc(0);
    const finish = (err?: Error, rest?: Buffer) => {
      socket.removeAllListeners("data");
      socket.removeAllListeners("error");
      socket.removeAllListeners("timeout");
      socket.setTimeout(0);
      if (err) {
        socket.destroy();
        reject(err);
        return;
      }
      if (rest && rest.length) socket.unshift(rest);
      resolve(socket);
    };
    socket.setTimeout(timeoutMs, () =>
      finish(new Error(`Proxy ${p.host} did not answer the CONNECT to ${host}:${port} within ${timeoutMs} ms`)),
    );
    socket.once("error", (e: NodeJS.ErrnoException) =>
      finish(new Error(`Cannot reach proxy ${p.host}: ${e.code ?? ""} ${e.message}`.trim())),
    );
    socket.once(secure ? "secureConnect" : "connect", () =>
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`),
    );
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buf.length > 16_384) finish(new Error(`Proxy ${p.host} sent an oversized response to CONNECT`));
        return;
      }
      const statusLine = buf.subarray(0, buf.indexOf("\r\n")).toString("latin1");
      if (/^HTTP\/1\.[01] 200\b/.test(statusLine)) finish(undefined, buf.subarray(end + 4));
      else finish(new Error(`Proxy ${p.host} refused CONNECT to ${host}:${port}: ${statusLine}`));
    });
  });
}

/** Closes pooled connections and forgets cached agents (graceful shutdown, and isolation between tests). */
export async function closeOutboundAgents(): Promise<void> {
  const all = [...agents.values(), ...proxyAgents.values()];
  agents.clear();
  proxyAgents.clear();
  await Promise.allSettled(all.map((a) => a.close()));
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
  const proxy = proxyFor(url, opts);
  const t0 = Date.now();
  const base = {
    method: (init.method ?? "GET").toUpperCase(),
    host: url.host,
    path: url.pathname,
    via: proxy ? new URL(proxy.uri).host : "direct",
  };
  const reject = (e: SafeFetchError): SafeFetchError => {
    trace({ ...base, ms: Date.now() - t0, code: e.code, error: e.message });
    return e;
  };
  if (proxy) {
    try {
      assertProxiedHost(url, opts, proxy);
    } catch (e) {
      throw reject(e as SafeFetchError);
    }
  }
  const timeoutMs = opts.timeoutMs ?? requestTimeoutMs();
  const signal = init.signal
    ? AbortSignal.any([init.signal as AbortSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await undiciFetch(url, {
      ...init,
      redirect: "manual",
      signal,
      dispatcher: proxy ? proxyAgentFor(proxy.uri) : agentFor(!!opts.allowLoopbackHttp),
    });
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof SafeFetchError) throw reject(cause);
    if ((err as Error).name === "TimeoutError" || (err as Error).name === "AbortError") {
      throw reject(new SafeFetchError(`Request to ${url.host} timed out`, "TIMEOUT"));
    }
    const msg = cause instanceof Error ? cause.message : (err as Error).message;
    if (proxy) {
      const via = new URL(proxy.uri).host;
      const hint = /certificate|self[- ]signed/i.test(msg)
        ? " (if the proxy inspects TLS, trust its CA with NODE_EXTRA_CA_CERTS)"
        : /cancell?ed|tunnel/i.test(msg)
          ? " (the proxy refused the CONNECT tunnel: it may need credentials in OUTBOUND_PROXY_URL, or it blocks this host)"
          : "";
      throw reject(new SafeFetchError(`Request to ${url.host} via proxy ${via} failed: ${msg}${hint}`, "NETWORK"));
    }
    throw reject(new SafeFetchError(`Request to ${url.host} failed: ${msg}`, "NETWORK"));
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw reject(new SafeFetchError(`Redirects are not followed (HTTP ${res.status} from ${url.host})`, "REDIRECT_NOT_ALLOWED"));
  }
  trace({ ...base, ms: Date.now() - t0, status: res.status });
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
export async function safeFetchJson<T = unknown>(
  url: string | URL,
  opts: SafeFetchOptions = {},
): Promise<{ status: number; json: T; tls: boolean }> {
  const res = await safeFetch(url, { headers: { accept: "application/json" } }, opts);
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok) throw new SafeFetchError(`HTTP ${res.status} from ${new URL(url).host}`, "NETWORK");
  if (!/json/i.test(type)) throw new SafeFetchError(`Expected JSON but got '${type || "no content-type"}'`, "NETWORK");
  const json = (await res.json()) as T;
  return { status: res.status, json, tls: new URL(url).protocol === "https:" };
}
