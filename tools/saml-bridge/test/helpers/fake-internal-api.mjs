// The Thermis internal API as the bridge sees it: GET /internal/v1/saml/service-providers with the
// service token. `serviceProviders` is mutable; `down = true` makes it answer 503.
import http from "node:http";

export async function startFakeInternalApi({ serviceToken }) {
  const api = { serviceProviders: [], down: false, calls: 0 };
  const server = http.createServer((req, res) => {
    api.calls++;
    if (req.headers.authorization !== `Bearer ${serviceToken}`) return void res.writeHead(401).end();
    if (api.down) return void res.writeHead(503).end();
    if (req.url !== "/internal/v1/saml/service-providers") return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ serviceProviders: api.serviceProviders }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.close = () => server.close();
  return api;
}

/** An internal-API entry for a mock SP. */
export const spEntry = (mockSp, over = {}) => ({
  applicationId: over.applicationId ?? `app-${mockSp.entityID}`,
  name: over.name ?? "Mock SP",
  clientId: over.clientId ?? `client-${mockSp.base.split(":").pop()}`,
  entityId: mockSp.entityID,
  acsUrl: `${mockSp.base}/acs`,
  metadataXml: mockSp.metadata(),
  nameIdFormat: "emailAddress",
  attributes: [
    { name: "email", claim: "email" },
    { name: "name", claim: "name" },
    { name: "given_name", claim: "given_name" },
    { name: "family_name", claim: "family_name" },
  ],
  requireSignedAuthnRequests: true,
  signResponse: true,
  ...over,
});
