// Service providers allowed to use the bridge: the active SAML applications registered in the Thermis
// portal, read from the internal API (GET /internal/v1/saml/service-providers, service token).
//
// The list is refreshed every SP_REFRESH_SECONDS; an AuthnRequest from an entityID that is not in the
// list triggers an early refresh (at most once per few seconds), so a newly registered application
// works at once. When the API cannot be reached the last good list is kept.
import { createHash } from "node:crypto";
import samlify from "samlify";

export const NAMEID_FORMATS = Object.freeze({
  emailAddress: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
  persistent: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
  unspecified: "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified",
});
const HTTP_POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

/** One entry of the internal API -> what the bridge works with. Throws when it is unusable. */
export function buildServiceProvider(entry) {
  if (!NAMEID_FORMATS[entry.nameIdFormat]) throw new Error(`unknown nameIdFormat ${entry.nameIdFormat}`);
  // wantMessageSigned is the SP's preference that metadata cannot express: sign the Response itself.
  const sp = samlify.ServiceProvider({ metadata: entry.metadataXml, wantMessageSigned: entry.signResponse !== false });
  const acsList = [].concat(sp.entityMeta.meta.assertionConsumerService ?? []);
  const acsUrls = acsList.filter((a) => a.binding === HTTP_POST).map((a) => a.location);
  if (!acsUrls.includes(entry.acsUrl)) throw new Error("acsUrl is not an HTTP-POST ACS of the metadata");
  return {
    applicationId: entry.applicationId,
    name: entry.name,
    clientId: entry.clientId,
    entityId: entry.entityId,
    acs: entry.acsUrl,
    acsUrls,
    sp,
    nameIdFormat: entry.nameIdFormat,
    attributes: Array.isArray(entry.attributes) ? entry.attributes : [],
    requireSignedAuthnRequests: entry.requireSignedAuthnRequests !== false,
  };
}

/**
 * @param {() => Promise<object[]>} fetchList  resolves with the internal API's serviceProviders
 * @param {number} missRefreshMs  at most one reload per this many ms for unknown entityIDs (so a flood
 *   of requests from unregistered SPs cannot hammer the API)
 */
export function createSpRegistry({ fetchList, refreshMs = 30_000, missRefreshMs = 5_000, log = () => {}, now = Date.now }) {
  let byEntityId = new Map();
  const built = new Map(); // fingerprint -> built SP (samlify parses metadata once per version)
  let loadedAt = -Infinity; // never loaded
  let loading = null;
  let lastMissRefresh = -Infinity;
  let healthy = false;

  const fingerprint = (e) => createHash("sha256").update(JSON.stringify(e)).digest("hex");

  async function load() {
    const list = await fetchList();
    const next = new Map();
    const keep = new Set();
    for (const entry of list) {
      const fp = fingerprint(entry);
      keep.add(fp);
      let sp = built.get(fp);
      if (!sp) {
        try {
          sp = buildServiceProvider(entry);
          built.set(fp, sp);
        } catch (err) {
          log({ level: "error", msg: "service provider skipped", application: entry.name, entityId: entry.entityId, error: err.message });
          continue;
        }
      }
      next.set(sp.entityId, sp);
    }
    for (const fp of built.keys()) if (!keep.has(fp)) built.delete(fp);
    byEntityId = next;
    loadedAt = now();
    if (!healthy) log({ level: "info", msg: "service providers loaded", count: next.size });
    healthy = true;
  }

  function refresh() {
    loading ??= load()
      .catch((err) => {
        if (healthy || loadedAt === -Infinity)
          log({ level: "error", msg: "service providers could not be loaded; keeping the last list", error: err.message });
        healthy = false;
        loadedAt = now(); // retry after refreshMs, not on every request
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  }

  return {
    /** The SP for `entityId`, or null. */
    async get(entityId) {
      if (now() - loadedAt >= refreshMs) await refresh();
      let sp = byEntityId.get(entityId);
      if (!sp && now() - lastMissRefresh >= missRefreshMs) {
        lastMissRefresh = now();
        await refresh();
        sp = byEntityId.get(entityId);
      }
      return sp ?? null;
    },
    /** Loads the list now (start-up, readiness). Resolves true when the API answered. */
    async ready() {
      await refresh();
      return healthy;
    },
    size: () => byEntityId.size,
  };
}

/** fetchList for the Thermis internal API. */
export function internalApiSource({ baseUrl, serviceToken, fetchImpl = fetch, timeoutMs = 5_000 }) {
  return async () => {
    const res = await fetchImpl(`${baseUrl}/internal/v1/saml/service-providers`, {
      headers: { authorization: `Bearer ${serviceToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`internal API answered ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body.serviceProviders)) throw new Error("internal API: serviceProviders missing");
    return body.serviceProviders;
  };
}
