// A SAML Service Provider for tests (what a SAML-only application does), built with samlify.
import http from "node:http";
import samlify from "samlify";
import "../../src/schema-validator.mjs";

const { binding } = samlify.Constants.namespace;

const memoryReplayCache = () => {
  const seen = new Map();
  return {
    saveIfAbsent(key, expiresAt) {
      if (seen.has(key)) return false;
      seen.set(key, expiresAt.getTime());
      return true;
    },
  };
};

export async function startMockSp({ privateKey, signingCert, signRequests = true, wantAssertionsSigned = true }) {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const entityID = `${base}/metadata`;
  const sp = samlify.ServiceProvider({
    entityID,
    privateKey,
    signingCert,
    authnRequestsSigned: signRequests,
    wantAssertionsSigned,
    wantMessageSigned: true,
    allowUnsolicitedResponse: false,
    replayCache: memoryReplayCache(),
    clockDrifts: [-30_000, 30_000],
    requestSignatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    assertionConsumerService: [{ Binding: binding.post, Location: `${base}/acs` }],
  });
  let idp = null;
  const outstanding = new Set();

  server.on("request", (req, res) =>
    handle(req, res).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err?.message ?? err));
    }),
  );
  async function handle(req, res) {
    const url = new URL(req.url, base);
    if (url.pathname === "/login") {
      const opts = { relayState: url.searchParams.get("relay") ?? "", forceAuthn: url.searchParams.get("force") === "1" };
      const acs = url.searchParams.get("acs");
      const passive = url.searchParams.get("passive") === "1";
      if (acs || passive) {
        // Hand-built request (another ACS URL, IsPassive), still signed by this SP.
        opts.customTagReplacement = (template) => {
          const id = `_${Math.random().toString(16).slice(2)}${Date.now()}`;
          let xml = samlify.SamlLib.replaceTagsByValue(template, {
            ID: id,
            Destination: idp.entityMeta.getSingleSignOnService("redirect"),
            Issuer: entityID,
            IssueInstant: new Date().toISOString(),
            AssertionConsumerServiceURL: acs ?? `${base}/acs`,
            ProtocolBinding: binding.post,
            NameIDFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
            AllowCreate: "false",
            ForceAuthn: "false",
            AssertionConsumerServiceIndex: undefined,
          });
          if (passive) xml = xml.replace("<samlp:AuthnRequest ", '<samlp:AuthnRequest IsPassive="true" ');
          return { id, context: xml };
        };
      }
      const { id, context } = sp.createLoginRequest(idp, "redirect", opts);
      outstanding.add(id);
      return void res.writeHead(302, { location: context }).end();
    }
    if (url.pathname === "/acs" && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      const form = Object.fromEntries(new URLSearchParams(body));
      try {
        const { extract } = await sp.parseLoginResponse(idp, "post", { body: form }, { inResponseTo: [...outstanding] });
        outstanding.delete(extract.response.inResponseTo);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            nameID: extract.nameID,
            attributes: extract.attributes,
            sessionIndex: extract.sessionIndex,
            relayState: form.RelayState ?? null,
          }),
        );
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
      }
      return;
    }
    res.writeHead(404).end();
  }

  return {
    base,
    entityID,
    metadata: () => sp.getMetadata(),
    trustIdp: (metadata) => {
      idp = samlify.IdentityProvider({ metadata });
    },
    close: () => server.close(),
  };
}
