import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const HTTP_PROXY = process.env.HTTP_PROXY;
const HTTPS_PROXY = process.env.HTTPS_PROXY;

if (HTTP_PROXY || HTTPS_PROXY) {
  const proxyAgent = new EnvHttpProxyAgent({
    httpProxy: HTTP_PROXY,
    httpsProxy: HTTPS_PROXY,
  });

  setGlobalDispatcher(proxyAgent);

  console.log("[HTTP Proxy] Configured", {
    httpProxy: HTTP_PROXY ? "enabled" : "disabled",
    httpsProxy: HTTPS_PROXY ? "enabled" : "disabled",
  });
} else {
  console.log("[HTTP Proxy] Disabled - direct connection");
}
