import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkTls,
  closeOutboundAgents,
  connectViaProxy,
  safeFetch,
  setOutboundTrace,
  SafeFetchError,
  type OutboundTrace,
  type SafeFetchOptions,
} from "../src";
import { CERT, startHarness, type Harness } from "./helpers/proxy-harness";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
afterEach(async () => {
  vi.unstubAllEnvs();
  h.reset();
  setOutboundTrace(null);
  await closeOutboundAgents();
});

const MS: SafeFetchOptions = { allowedHostSuffixes: ["login.microsoftonline.com"] };
const useProxy = (uri = `http://127.0.0.1:${h.proxyPort}`) => {
  vi.stubEnv("OUTBOUND_PROXY_URL", uri);
  vi.stubEnv("HTTPS_PROXY", "");
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("OUTBOUND_PROXY_ALLOWED_HOSTS", "");
};
const proxyHost = () => `127.0.0.1:${h.proxyPort}`;

describe("outbound trace", () => {
  it("reports a proxied request: host, path without query, proxy, status and timing", async () => {
    const events: OutboundTrace[] = [];
    setOutboundTrace((e) => events.push(e));
    useProxy();
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    await safeFetch(
      "https://login.microsoftonline.com/tenant/v2.0/.well-known/openid-configuration?p=B2C_1_signin&secret=x",
      { method: "get" },
      MS,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: "GET",
      host: "login.microsoftonline.com",
      path: "/tenant/v2.0/.well-known/openid-configuration",
      via: proxyHost(),
      status: 200,
    });
    expect(events[0]?.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(events[0])).not.toMatch(/secret|B2C_1_signin/);
  });

  it("reports failures with the error code, including policy rejections before any connection", async () => {
    const events: OutboundTrace[] = [];
    setOutboundTrace((e) => events.push(e));
    useProxy();
    await safeFetch("https://login.microsoftonline.com/x", {}, MS).catch(() => undefined); // TLS not trusted
    await safeFetch("https://idp.example.com/x", {}).catch(() => undefined); // no allow-list: HOST_NOT_ALLOWED
    expect(events[0]).toMatchObject({ via: proxyHost(), code: "NETWORK" });
    expect(events[0]?.error).toMatch(/NODE_EXTRA_CA_CERTS/);
    expect(events[1]).toMatchObject({ host: "idp.example.com", code: "HOST_NOT_ALLOWED" });
    expect(h.tunnels).toHaveLength(1); // only the first request reached the proxy
  });

  it("a throwing tracer never breaks the request", async () => {
    setOutboundTrace(() => {
      throw new Error("logger down");
    });
    useProxy();
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    expect((await safeFetch("https://login.microsoftonline.com/x", {}, MS)).status).toBe(200);
  });
});

describe("connectViaProxy", () => {
  it("returns a usable tunnel", async () => {
    const s = await connectViaProxy(`http://127.0.0.1:${h.proxyPort}`, "login.microsoftonline.com", 443);
    expect(h.tunnels).toEqual(["login.microsoftonline.com:443"]);
    s.destroy();
  });
  it("sends credentials from the proxy URL and names the proxy when refused", async () => {
    h.requireAuth = "Basic " + Buffer.from("svc:s3cr3t").toString("base64");
    (await connectViaProxy(`http://svc:s3cr3t@127.0.0.1:${h.proxyPort}`, "login.microsoftonline.com", 443)).destroy();
    await expect(connectViaProxy(`http://127.0.0.1:${h.proxyPort}`, "login.microsoftonline.com", 443)).rejects.toThrow(
      new RegExp(`Proxy ${proxyHost()} refused CONNECT to login.microsoftonline.com:443: HTTP/1.1 407`),
    );
  });
  it("reports a blocked host (403), an unreachable proxy and a proxy that never answers", async () => {
    h.denyWith = 403;
    await expect(connectViaProxy(`http://127.0.0.1:${h.proxyPort}`, "blocked.example.com", 443)).rejects.toThrow(
      /refused CONNECT to blocked.example.com:443: HTTP\/1.1 403/,
    );
    h.reset();
    h.silent = true;
    await expect(connectViaProxy(`http://127.0.0.1:${h.proxyPort}`, "login.microsoftonline.com", 443, 300)).rejects.toThrow(
      /did not answer the CONNECT .* within 300 ms/,
    );
    await expect(connectViaProxy("http://127.0.0.1:1", "login.microsoftonline.com", 443, 300)).rejects.toThrow(
      /Cannot reach proxy 127\.0\.0\.1:1/,
    );
  });
});

describe("checkTls through the proxy", () => {
  const url = "https://login.microsoftonline.com/.well-known/openid-configuration";

  it("inspects the certificate over the CONNECT tunnel instead of connecting directly", async () => {
    useProxy();
    const c = await checkTls(url, MS, { ca: CERT });
    expect(c.status).toBe("pass");
    expect(c.detail).toContain("login.microsoftonline.com");
    expect(c.detail).toContain(`checked through proxy ${proxyHost()}`);
    expect(h.tunnels).toEqual(["login.microsoftonline.com:443"]);
  });
  it("fails on an untrusted certificate (what a TLS-inspecting proxy produces) rather than timing out", async () => {
    useProxy();
    const c = await checkTls(url, MS);
    expect(c.status).toBe("fail");
    expect(c.detail).toMatch(/self-signed certificate/);
    expect(c.detail).toMatch(/NODE_EXTRA_CA_CERTS/);
    expect(h.tunnels).toHaveLength(1);
  });
  it("explains a proxy that refuses the tunnel", async () => {
    useProxy();
    h.denyWith = 403;
    const c = await checkTls(url, MS, { ca: CERT });
    expect(c.status).toBe("fail");
    expect(c.detail).toMatch(new RegExp(`Proxy ${proxyHost()} refused CONNECT to login.microsoftonline.com:443`));
  });
  it("applies the proxy host policy before connecting", async () => {
    useProxy();
    const internal = await checkTls("https://intranet/", { allowedHostSuffixes: ["intranet"] }, { ca: CERT });
    expect(internal.status).toBe("fail");
    expect(internal.detail).toMatch(/internal name/);
    const outside = await checkTls("https://evil.example.com/", MS, { ca: CERT });
    expect(outside.status).toBe("fail");
    expect(h.tunnels).toEqual([]);
  });
});

it("SafeFetchError is still what policy rejections throw", async () => {
  useProxy();
  await expect(safeFetch("https://evil.example.com/", {}, MS)).rejects.toBeInstanceOf(SafeFetchError);
});
