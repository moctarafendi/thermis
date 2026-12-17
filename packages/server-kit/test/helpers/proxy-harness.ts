import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";

// Self-signed certificate used only by tests (SAN: login.microsoftonline.com, contoso.b2clogin.com, idp.example.com).
export const KEY = `-----BEGIN PRIVATE KEY-----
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
export const CERT = `-----BEGIN CERTIFICATE-----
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

export interface Harness {
  originPort: number;
  proxyPort: number;
  /** "host:port" of every CONNECT the proxy accepted. */
  tunnels: string[];
  /** Require this Proxy-Authorization header value (null = none). */
  requireAuth: string | null;
  /** Answer every CONNECT with this status (null = behave normally). */
  denyWith: number | null;
  /** Accept CONNECT but never answer (simulates a black-holing proxy). */
  silent: boolean;
  reset(): void;
  close(): void;
}

/** A TLS origin plus a CONNECT proxy that resolves every target to that origin, like a proxy doing the DNS lookup. */
export async function startHarness(): Promise<Harness> {
  const origin = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ host: req.headers.host, path: req.url, via: "origin" }));
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  const originPort = (origin.address() as AddressInfo).port;

  const h: Harness = {
    originPort,
    proxyPort: 0,
    tunnels: [],
    requireAuth: null,
    denyWith: null,
    silent: false,
    reset() {
      h.tunnels = [];
      h.requireAuth = null;
      h.denyWith = null;
      h.silent = false;
    },
    close() {
      origin.close();
      proxy.close();
    },
  };
  const proxy = http.createServer((_q, s) => s.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    if (h.silent) return;
    if (h.denyWith) return void client.end(`HTTP/1.1 ${h.denyWith} Denied\r\nContent-Length: 0\r\n\r\n`);
    if (h.requireAuth && req.headers["proxy-authorization"] !== h.requireAuth) {
      return void client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n',
      );
    }
    h.tunnels.push(req.url ?? "");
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
  h.proxyPort = (proxy.address() as AddressInfo).port;
  return h;
}
