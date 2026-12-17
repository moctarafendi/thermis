import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeOutboundAgents, proxyFor, proxySettings, safeFetch, SafeFetchError, type SafeFetchOptions } from "../src";

// Self-signed certificate used only by this test (SAN: login.microsoftonline.com, contoso.b2clogin.com, idp.example.com).
const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQC2m6RL9SC6LBpO
k4bnAlR3roTDLUagKnfbiVU6uf8jWYRZSCSlQYBnIUal0QuJ6zYVS7kNhiVehhL7
u1xBL/05S0QYEDUtHAE48BdXU+086QeKadyzuLMQRseWQXlQkb/2j3l1rb/Apb7G
Q2sp6wfLvTbRkH3wzTCXTZuRHct69clky0DdHxWeSTxBFfbSTX/+uUc5QrGF1xRz
AGH8CIxpvN8cwF1xoNlLpzdWTMiaZlQTWwWnJcc9kykMGtXWJ2RLZIl/a6l5koaT
pCW7T0+/ngvMAQSJ/78te4ee97i2Bej7K6Rr68+w1F8mBBj+os+D38wH5dndRUpT
rORYrLuxAgMBAAECggEAD6FDz1KUcgr7V3VuKxC6fSH9cB1MecIYzzwyhNvNuE9d
siyoIlL4dBtXijLZ63yr/Oel17//K9eLAWv4igXbBU/pbKvaeVl3y1FVlh5zZG7H
u/OytdldzktYowZIpXpMNYTzTvzHuGwXZ632mrhoyuoPqqFU/kr52UGFysaDl6sT
5XHDdGak5/FDQ2K8n+lGSrl/Eu50dyxAYOC2c5875QcVTqyALCKjqyCisvmJQHRR
vB8eaqGTEdkITZRD23oCFsSW7hbz98EnuX19CcwHtfNLm6ecCl2evEmZ13+0yVxF
sfMEWKRgbkeR91iOES9sR+QEbs42b6PNiyWA7fNI6QKBgQDq6UvpudMo77TsXYpf
4k+V/uvI8aNsTmnoD0a4do70V5Z+9zsHWK/6jzUMeSM/TdslZGhqUwfmSYWa9BeR
QNrgCj6uPxu2BzJpwsBNQG9fj95P7uzM+0hQ6IzcXv1b+f6mcO6gi18IdHIAOB/g
YRuuFx/KdFqddcMiwQfCocJl/QKBgQDHAFD0glSyFIwWihL+Y7Vu9le8jfhV3j37
h4Xwyngts8YctNRRY//TOTQKbxNNA1yZ7scLbJQXhAhYdyPDpeTfT2yPzigy2Ygu
xHeSI/qirFZbDBkLrcPctvamRVxmaA3IkLtewXYGY+IHWx9TKj/kmXAO9L5oG72F
D/BcUHlAxQKBgQCpn/qD8/3JEoYHI2hW4ljri58Ag5OpElohCl7btih1wYVXevhx
zpWMDLqWniZYgMSclItdM0WCAVbrVBRse3NQ0bT/J2zAHSRHACzR25RQYdd6yqDN
Rymp2rJUMncqYjOCRgvZe6oMteDXza8e26AcLnBzRV9lUfKs9su+vAVelQKBgQCu
nxRqukLf0S/sR1TLbWsz526twlZ74vy4zv81gDVcxTe+0N7OXNWL39JOpZFmLuD/
Iov+9lQtHmrEVidH8zaWzfcRaXHUzRW3FCdoUbIJNPjCBCemG+CWuOZOmOav5fbS
XE5Oo6yRhuw8UDV4oMZYLlwqg5DhghYXwRjFqMf9kQKBgQCVVt4tSOissaFYGVGq
EqQ4t6MHqp/4zvXU1jqA8IpsKNAC6bD7lYaAdjMJrdB52VFgWJcUTEZcdNbV6oCZ
TBOM7RyPW4I6loMkd5/pPHJu5N4lf/7i0CgYWlamJ98yTWP3fEujfProrxrC5Iwu
tgctQe5u5P52i6CsDSJvCHxaKg==
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIDejCCAmKgAwIBAgIUCiAog25avqkOcJKWZ+2U1TPS/gUwDQYJKoZIhvcNAQEL
BQAwJDEiMCAGA1UEAwwZbG9naW4ubWljcm9zb2Z0b25saW5lLmNvbTAgFw0yNjEx
MTEwODEzMjJaGA8yMTI2MTAxODA4MTMyMlowJDEiMCAGA1UEAwwZbG9naW4ubWlj
cm9zb2Z0b25saW5lLmNvbTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEB
ALabpEv1ILosGk6ThucCVHeuhMMtRqAqd9uJVTq5/yNZhFlIJKVBgGchRqXRC4nr
NhVLuQ2GJV6GEvu7XEEv/TlLRBgQNS0cATjwF1dT7TzpB4pp3LO4sxBGx5ZBeVCR
v/aPeXWtv8ClvsZDaynrB8u9NtGQffDNMJdNm5Edy3r1yWTLQN0fFZ5JPEEV9tJN
f/65RzlCsYXXFHMAYfwIjGm83xzAXXGg2UunN1ZMyJpmVBNbBaclxz2TKQwa1dYn
ZEtkiX9rqXmShpOkJbtPT7+eC8wBBIn/vy17h573uLYF6PsrpGvrz7DUXyYEGP6i
z4PfzAfl2d1FSlOs5Fisu7ECAwEAAaOBoTCBnjAdBgNVHQ4EFgQUTupB85X3zOjT
lMqdJ8CZGkZ/aXQwHwYDVR0jBBgwFoAUTupB85X3zOjTlMqdJ8CZGkZ/aXQwDwYD
VR0TAQH/BAUwAwEB/zBLBgNVHREERDBCghlsb2dpbi5taWNyb3NvZnRvbmxpbmUu
Y29tghRjb250b3NvLmIyY2xvZ2luLmNvbYIPaWRwLmV4YW1wbGUuY29tMA0GCSqG
SIb3DQEBCwUAA4IBAQAQEmNQ7v1fUU5rQl4T4nQ5uLxuHC1vAmrqH3qsGfs9JzyM
5XCiUCbPX632cYixq1ebScP/Tx5hVs+P+6CE9kZugY/W7Oa9U+x3C3KdfvEsfmBs
XSbPn2HjjMnm7fKo3CuEfAfGHWBKcNsm3aszoQTG5soR5t6THuLinLBJjMZTpWQw
5bOfGoBYiMH9rq/d/9EE+MVW9fmuxflHSDZKnYoMxG3Se63xfOIhUQASqqOQImas
5s1KbSPcjI4Ff34BLUbLBtKQUBFYRpxsohX04xQo8UMvF80Oyx0df01cKddbdg29
9dANnf69Hj4YgL/8+wrCP5JkP1augSVH5ksDO2lY
-----END CERTIFICATE-----`;

let origin: https.Server;
let proxy: http.Server;
let originPort = 0;
let proxyPort = 0;
let tunnels: string[] = [];
let requireAuth: string | null = null;
let denyWith: number | null = null;

beforeAll(async () => {
  origin = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ host: req.headers.host, path: req.url, via: "origin" }));
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  originPort = (origin.address() as AddressInfo).port;

  // CONNECT proxy: resolves every target to the local origin, like a proxy that does the DNS lookup.
  proxy = http.createServer((_q, s) => s.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    if (denyWith) {
      client.end(`HTTP/1.1 ${denyWith} Denied\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    if (requireAuth && req.headers["proxy-authorization"] !== requireAuth) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    tunnels.push(req.url ?? "");
    const upstream = net.connect(originPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyPort = (proxy.address() as AddressInfo).port;
});
afterAll(() => {
  origin.close();
  proxy.close();
});
// Each test gets fresh agents: undici pools tunnels per agent, so an established tunnel would satisfy later requests.
afterEach(async () => {
  vi.unstubAllEnvs();
  tunnels = [];
  requireAuth = null;
  denyWith = null;
  await closeOutboundAgents();
});

const proxyUrl = (auth = "") => `http://${auth}127.0.0.1:${proxyPort}`;
const useProxy = (extra: Record<string, string> = {}) => {
  vi.stubEnv("OUTBOUND_PROXY_URL", proxyUrl());
  vi.stubEnv("HTTPS_PROXY", "");
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("OUTBOUND_PROXY_ALLOWED_HOSTS", "");
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
};
const trustTestCert = () => vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
const MS: SafeFetchOptions = { allowedHostSuffixes: ["login.microsoftonline.com"] };
/** The error of a request that must fail (fails the test if it succeeds). */
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (e: unknown) => e as SafeFetchError,
  );
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as SafeFetchError).code;
  }
};

describe("outbound proxy: configuration", () => {
  it("is off unless a proxy URL is configured", () => {
    expect(proxySettings({})).toBeNull();
    expect(proxyFor(new URL("https://login.microsoftonline.com"), MS, {})).toBeNull();
  });
  it("reads OUTBOUND_PROXY_URL first, then HTTPS_PROXY / https_proxy", () => {
    expect(proxySettings({ OUTBOUND_PROXY_URL: "http://a:1", HTTPS_PROXY: "http://b:2" })?.uri).toBe("http://a:1");
    expect(proxySettings({ HTTPS_PROXY: "http://b:2" })?.uri).toBe("http://b:2");
    expect(proxySettings({ https_proxy: "http://c:3" })?.uri).toBe("http://c:3");
  });
  it("reduces the proxy URL to its origin, keeping credentials (undici rejects a path)", () => {
    expect(proxySettings({ OUTBOUND_PROXY_URL: "http://proxyss.astra.co.id:8080" })?.uri).toBe("http://proxyss.astra.co.id:8080");
    expect(proxySettings({ OUTBOUND_PROXY_URL: "http://proxyss.astra.co.id:8080/" })?.uri).toBe("http://proxyss.astra.co.id:8080");
    expect(proxySettings({ OUTBOUND_PROXY_URL: "http://proxyss.astra.co.id:8080/pac?x=1#y" })?.uri).toBe("http://proxyss.astra.co.id:8080");
    expect(proxySettings({ OUTBOUND_PROXY_URL: "http://svc:p%40ss@proxyss.astra.co.id:8080/" })?.uri).toBe(
      "http://svc:p%40ss@proxyss.astra.co.id:8080",
    );
  });
  it("rejects an invalid proxy URL with PROXY_CONFIG", () => {
    expect(() => proxySettings({ OUTBOUND_PROXY_URL: "proxyss.astra.co.id:8080" })).toThrowError(/must start with http/);
    expect(() => proxySettings({ OUTBOUND_PROXY_URL: "not a url" })).toThrowError(/not a valid URL/);
    try {
      proxySettings({ OUTBOUND_PROXY_URL: "ftp://x" });
    } catch (e) {
      expect((e as SafeFetchError).code).toBe("PROXY_CONFIG");
    }
  });
  it("honours NO_PROXY (hosts, suffixes, wildcard prefixes, ports and *)", () => {
    const env = { OUTBOUND_PROXY_URL: "http://p:1", NO_PROXY: "localhost,127.0.0.1,.corp.example,*.intra.example,hydra:4446," };
    const direct = (h: string) => proxyFor(new URL(`https://${h}`), {}, env) === null;
    expect(direct("localhost")).toBe(true);
    expect(direct("api.corp.example")).toBe(true);
    expect(direct("corp.example")).toBe(true);
    expect(direct("x.intra.example")).toBe(true);
    expect(direct("hydra")).toBe(true);
    expect(direct("login.microsoftonline.com")).toBe(false);
    expect(direct("evilcorp.example")).toBe(false);
    expect(proxyFor(new URL("https://anything.com"), {}, { ...env, NO_PROXY: "*" })).toBeNull();
  });
  it("keeps dev loopback hosts direct", () => {
    expect(proxyFor(new URL("http://localhost:4444"), { allowLoopbackHttp: true }, { OUTBOUND_PROXY_URL: "http://p:1" })).toBeNull();
  });
});

describe("outbound proxy: requests", () => {
  it("tunnels an allowed host through the proxy with CONNECT", async () => {
    useProxy();
    trustTestCert();
    const res = await safeFetch("https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration", {}, MS);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      via: "origin",
      host: "login.microsoftonline.com",
      path: "/common/v2.0/.well-known/openid-configuration",
    });
    expect(tunnels).toEqual(["login.microsoftonline.com:443"]);
  });

  it("works when the configured proxy URL has a trailing slash", async () => {
    useProxy({ OUTBOUND_PROXY_URL: proxyUrl() + "/" });
    trustTestCert();
    expect((await safeFetch("https://login.microsoftonline.com/x", {}, MS)).status).toBe(200);
    expect(tunnels).toEqual(["login.microsoftonline.com:443"]);
  });

  it("sends proxy credentials given in the proxy URL (and fails with 407 without them)", async () => {
    requireAuth = "Basic " + Buffer.from("svc:s3cr3t").toString("base64");
    useProxy({ OUTBOUND_PROXY_URL: proxyUrl("svc:s3cr3t@") });
    trustTestCert();
    expect((await safeFetch("https://login.microsoftonline.com/x", {}, MS)).status).toBe(200);
    useProxy();
    const err = await failure(safeFetch("https://login.microsoftonline.com/x", {}, MS));
    expect(err).toMatchObject({ code: "NETWORK" });
    expect(err.message).toMatch(/via proxy 127\.0\.0\.1:\d+/);
    expect(err.message).toMatch(/refused the CONNECT tunnel/);
  });

  it("explains a proxy that blocks the host (403)", async () => {
    denyWith = 403;
    useProxy();
    const err = await failure(safeFetch("https://login.microsoftonline.com/x", {}, MS));
    expect(err).toMatchObject({ code: "NETWORK" });
    expect(err.message).toMatch(/via proxy .* failed/);
    expect(err.message).toMatch(/refused the CONNECT tunnel/);
    expect(tunnels).toEqual([]);
  });

  it("refuses internal-looking names before contacting the proxy", async () => {
    useProxy();
    trustTestCert();
    for (const host of ["intranet", "app.corp.local", "db.internal", "svc.lan", "foo.localhost"]) {
      expect(await code(safeFetch(`https://${host}/`, {}, { allowedHostSuffixes: [host] }))).toBe("HOST_NOT_ALLOWED");
    }
    expect(tunnels).toEqual([]);
  });

  it("denies hosts outside the caller's allow-list before contacting the proxy", async () => {
    useProxy();
    trustTestCert();
    expect(await code(safeFetch("https://evil.example.com/", {}, MS))).toBe("HOST_NOT_ALLOWED");
    expect(tunnels).toEqual([]);
  });

  it("without a caller allow-list requires OUTBOUND_PROXY_ALLOWED_HOSTS", async () => {
    useProxy();
    trustTestCert();
    expect(await code(safeFetch("https://idp.example.com/"))).toBe("HOST_NOT_ALLOWED");
    expect(tunnels).toEqual([]);
    useProxy({ OUTBOUND_PROXY_ALLOWED_HOSTS: "example.com" });
    expect(await code(safeFetch("https://idp.example.com/"))).toBe("ok");
    expect(tunnels).toEqual(["idp.example.com:443"]);
  });

  it("does not use the proxy for a NO_PROXY host", async () => {
    // A reserved name (RFC 2606 .invalid) never resolves, so the direct connection fails on any machine,
    // with or without internet access, and must fail without a CONNECT reaching the proxy.
    useProxy({ NO_PROXY: "idp.thermis-test.invalid" });
    trustTestCert();
    const err = await failure(
      safeFetch("https://idp.thermis-test.invalid/x", {}, { allowedHostSuffixes: ["idp.thermis-test.invalid"], timeoutMs: 2000 }),
    );
    expect(err.message).not.toMatch(/via proxy/);
    expect(tunnels).toEqual([]);
  });

  it("reports an unreachable proxy by name", async () => {
    const dead = await new Promise<number>((r) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    useProxy({ OUTBOUND_PROXY_URL: `http://127.0.0.1:${dead}` });
    const err = await failure(safeFetch("https://login.microsoftonline.com/x", {}, MS));
    expect(err).toMatchObject({ code: "NETWORK" });
    expect(err.message).toContain(`via proxy 127.0.0.1:${dead}`);
  });

  it("hints at NODE_EXTRA_CA_CERTS when the proxied TLS certificate is not trusted", async () => {
    useProxy(); // certificate verification stays on, and the test certificate is self-signed
    const err = await failure(safeFetch("https://login.microsoftonline.com/x", {}, MS));
    expect(err).toMatchObject({ code: "NETWORK" });
    expect(err.message).toMatch(/NODE_EXTRA_CA_CERTS/);
  });
});
