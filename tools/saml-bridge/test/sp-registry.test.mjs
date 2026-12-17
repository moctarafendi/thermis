import { test } from "node:test";
import assert from "node:assert/strict";
import samlify from "samlify";
import { buildServiceProvider, createSpRegistry, internalApiSource } from "../src/sp-registry.mjs";
import { keyPair } from "./helpers/keys.mjs";

const { binding } = samlify.Constants.namespace;
const metadata = (entityID, acs = [{ Binding: binding.post, Location: "https://sp.test/acs" }]) =>
  samlify
    .ServiceProvider({ entityID, signingCert: keyPair("reg").signingCert, authnRequestsSigned: true, assertionConsumerService: acs })
    .getMetadata();
const entry = (entityId, over = {}) => ({
  applicationId: `app-${entityId}`,
  name: entityId,
  clientId: `client-${entityId}`,
  entityId,
  acsUrl: "https://sp.test/acs",
  metadataXml: metadata(entityId),
  nameIdFormat: "emailAddress",
  attributes: [{ name: "email", claim: "email" }],
  requireSignedAuthnRequests: true,
  signResponse: true,
  ...over,
});

test("buildServiceProvider: client, ACS list, attributes; rejects an ACS that is not in the metadata", () => {
  const sp = buildServiceProvider(entry("https://sp.test/a"));
  assert.equal(sp.clientId, "client-https://sp.test/a");
  assert.equal(sp.acs, "https://sp.test/acs");
  assert.deepEqual(sp.acsUrls, ["https://sp.test/acs"]);
  assert.deepEqual(sp.attributes, [{ name: "email", claim: "email" }]);
  assert.throws(() => buildServiceProvider(entry("https://sp.test/b", { acsUrl: "https://elsewhere/acs" })), /acsUrl/);
  assert.throws(() => buildServiceProvider(entry("https://sp.test/c", { nameIdFormat: "x" })), /nameIdFormat/);
});

test("registry: refresh interval, early reload for unknown entityIDs (rate limited), last list kept when the API fails", async () => {
  let t = 0;
  let calls = 0;
  let list = [entry("https://sp.test/a")];
  let fail = false;
  const reg = createSpRegistry({
    fetchList: async () => {
      calls++;
      if (fail) throw new Error("down");
      return list;
    },
    refreshMs: 30_000,
    missRefreshMs: 5_000,
    now: () => t,
  });
  assert.ok(await reg.get("https://sp.test/a"));
  assert.equal(calls, 1);

  list = [...list, entry("https://sp.test/new")];
  assert.ok(await reg.get("https://sp.test/new"), "unknown entityID reloads at once");
  assert.equal(calls, 2);
  assert.equal(await reg.get("https://sp.test/nope"), null);
  assert.equal(calls, 2, "a second miss within missRefreshMs does not reload");

  list = [entry("https://sp.test/new")];
  t = 30_000;
  assert.equal(await reg.get("https://sp.test/a"), null, "removed after the next refresh");

  fail = true;
  t = 60_000;
  assert.ok(await reg.get("https://sp.test/new"), "API down: last list kept");
  assert.equal(await reg.ready(), false);
  fail = false;
  t = 90_000;
  assert.equal(await reg.ready(), true);
});

test("registry: an unusable entry is skipped, the others load", async () => {
  const logs = [];
  const reg = createSpRegistry({
    fetchList: async () => [entry("https://sp.test/ok"), entry("https://sp.test/bad", { metadataXml: "<x/>" })],
    log: (e) => logs.push(e),
  });
  assert.ok(await reg.get("https://sp.test/ok"));
  assert.equal(await reg.get("https://sp.test/bad"), null);
  assert.ok(logs.some((l) => l.msg === "service provider skipped"));
});

test("internalApiSource: service token, error on non-200", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    return { ok: true, json: async () => ({ serviceProviders: [1] }) };
  };
  assert.deepEqual(await internalApiSource({ baseUrl: "http://api:4001", serviceToken: "tok", fetchImpl })(), [1]);
  assert.deepEqual(seen, [{ url: "http://api:4001/internal/v1/saml/service-providers", auth: "Bearer tok" }]);
  const down = internalApiSource({ baseUrl: "http://api:4001", serviceToken: "tok", fetchImpl: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(down(), /503/);
});
