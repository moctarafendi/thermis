// SAML 2.0 IdP bridge in front of Thermis (Hydra) OIDC.
//
//   SP --AuthnRequest--> /saml/sso --(OIDC authorize, code + PKCE)--> gateway/Hydra --> login app
//   SP <--signed SAML Response (auto-POST)-- /saml/oidc-callback <--code-- Hydra
//
// The bridge is an ordinary confidential OIDC client of Thermis: sign-in, MFA, federation (Entra) and
// the session stay in the login app; the bridge only translates protocols. It is served under /saml on
// the issuer host (the gateway forwards /saml/* here).
import http from "node:http";
import zlib from "node:zlib";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import samlify from "samlify";
import { DOMParser } from "@xmldom/xmldom";
import "./schema-validator.mjs";
import { MAX_MESSAGE_BYTES } from "./schema-validator.mjs";
import { NAMEID_FORMATS } from "./sp-registry.mjs";
import { CALLBACK_PATH, createTransactionStore } from "./transaction.mjs";
import { clientKeyFromPem, createOidcClient } from "./oidc-client.mjs";
import { httpMetrics } from "./metrics.mjs";
import { currentRequestId, REQUEST_ID_HEADER, requestIdFrom, runWithRequestId } from "./request-context.mjs";

const { binding, statusCode } = samlify.Constants.namespace;
const SIGNATURE_ALG = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
const MAX_RELAY_STATE = 512; // saml-bindings says 80 bytes; some SPs send more
const CLOCK_SKEW_MS = 30_000;
const ATTRIBUTES_SENTINEL = "<!--thermis:attributes-->";
const AUTHN_STATEMENT =
  '<saml:AuthnStatement AuthnInstant="{AuthnInstant}" SessionIndex="{SessionIndex}"><saml:AuthnContext>' +
  "<saml:AuthnContextClassRef>{AuthnContextClassRef}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>";
const PASSWORD_PROTECTED = "urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport";
const RESPONDER = "urn:oasis:names:tc:SAML:2.0:status:Responder";

// Sign-in failures answered to the SP with a SAML error Response (Azure AD B2C style): status
// Responder, StatusMessage "Id:<correlation id> ; Message: <code>: <text>", no assertion.
export const SAML_ERRORS = Object.freeze({
  accessDenied: { code: "THERMIS-SAML-001", text: "The user cancelled the sign-in or access was denied." },
  loginRequired: { code: "THERMIS-SAML-002", text: "The user is not signed in and the request asked for a passive sign-in." },
  signInFailed: { code: "THERMIS-SAML-003", text: "The sign-in failed." },
  tokenFailed: { code: "THERMIS-SAML-004", text: "The sign-in could not be completed." },
  missingNameId: { code: "THERMIS-SAML-005", text: "The account has no value for the NameID this application requires." },
});
const LOGIN_REQUIRED_ERRORS = new Set(["login_required", "interaction_required", "consent_required", "account_selection_required"]);

const escapeXml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const newId = () => `_${randomBytes(20).toString("hex")}`;

/** Issuer of an AuthnRequest, read before verification only to pick the SP whose key verifies it. */
function requestIssuer(xml) {
  const root = new DOMParser({ onError: () => {} }).parseFromString(xml, "text/xml")?.documentElement;
  if (!root || root.localName !== "AuthnRequest") return null;
  for (let n = root.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && n.localName === "Issuer") return n.textContent.trim();
  }
  return null;
}

/** <saml:AttributeStatement> for the SP's attributes ([{ name, claim }]); missing claims are skipped. */
function attributeStatement(attributes, claims) {
  const attrs = [];
  for (const { name, claim } of attributes) {
    const value = claims[claim];
    if (value === undefined || value === null || value === "") continue;
    const values = (Array.isArray(value) ? value : [value]).filter((v) => ["string", "number", "boolean"].includes(typeof v));
    if (!values.length) continue;
    attrs.push(
      `<saml:Attribute Name="${escapeXml(name)}" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic">` +
        values.map((v) => `<saml:AttributeValue xsi:type="xs:string">${escapeXml(v)}</saml:AttributeValue>`).join("") +
        "</saml:Attribute>",
    );
  }
  return attrs.length ? `<saml:AttributeStatement>${attrs.join("")}</saml:AttributeStatement>` : "";
}

/** NameID for the SP's format, or null when the user has no value for it. */
function nameIdFor(format, claims) {
  if (format === "persistent") return claims.sub ?? null;
  if (format === "emailAddress") return claims.email || null;
  return claims.email || claims.sub || null;
}

async function readForm(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_MESSAGE_BYTES * 2) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(c);
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
}

/**
 * @param {object} config  from configFromEnv()
 * @param {{ get(entityId): Promise<object|null>, ready(): Promise<boolean> }} serviceProviders  createSpRegistry()
 */
export function createBridge(config, serviceProviders, { log: baseLog = () => {}, fetchImpl, metrics = null } = {}) {
  // Every line written while a request is handled carries its X-Request-Id (set by the gateway).
  const log = (entry) => {
    const requestId = currentRequestId();
    baseLog(requestId ? { requestId, ...entry } : entry);
  };
  const recordRequest = metrics ? httpMetrics(metrics) : null;
  const samlResponses = metrics?.counter(
    "saml_responses_total",
    "SAML responses sent to service providers, by result (success or the THERMIS-SAML error code).",
  );
  const rejections = metrics?.counter("saml_requests_rejected_total", "Requests answered with an error page instead of SAML, by kind.");
  metrics?.gauge(
    "saml_service_providers",
    "Service providers currently loaded from the internal API.",
    () => serviceProviders.size?.() ?? 0,
  );
  const entityID = `${config.publicUrl}/saml/metadata`;
  const ssoUrl = `${config.publicUrl}/saml/sso`;
  const redirectUri = `${config.publicUrl}${CALLBACK_PATH}`;
  const template = samlify.SamlLib.defaultLoginResponseTemplate.context
    .replace("{AuthnStatement}", AUTHN_STATEMENT)
    .replace("{AttributeStatement}", ATTRIBUTES_SENTINEL);
  const idpFor = (wantSigned) =>
    samlify.IdentityProvider({
      entityID,
      privateKey: config.privateKey,
      signingCert: config.signingCert,
      wantAuthnRequestsSigned: wantSigned,
      requestSignatureAlgorithm: SIGNATURE_ALG,
      nameIDFormat: Object.values(NAMEID_FORMATS),
      singleSignOnService: [
        { Binding: binding.redirect, Location: ssoUrl },
        { Binding: binding.post, Location: ssoUrl },
      ],
      loginResponseTemplate: { context: template, attributes: [] }, // attributes are added per SP
    });
  // Published metadata follows SAML_WANT_AUTHN_REQUESTS_SIGNED; each SP can override the check.
  const idp = { signed: idpFor(true), unsigned: idpFor(false) };
  const published = config.wantAuthnRequestsSigned ? idp.signed : idp.unsigned;
  const metadataXml = published.getMetadata();

  const transactions = createTransactionStore({
    secret: config.transactionSecret,
    lifetimeMs: config.transactionLifetimeMs,
    secure: config.publicUrl.startsWith("https:"),
  });
  const oidc = createOidcClient({
    issuer: config.oidcIssuer,
    internalUrl: config.oidcInternalUrl,
    tokenAudience: config.oidcTokenAudience,
    clientKey: clientKeyFromPem(config.clientKey),
    scopes: config.scopes,
    redirectUri,
    timeoutMs: config.oidcTimeoutMs ?? 10_000,
    fetchImpl,
  });
  const signingCert = idp.signed.entityMeta.getX509Certificate("signing");

  /** Auto-POST page that delivers a SAMLResponse (and RelayState) to the SP's ACS. */
  const postToSp = (res, acs, samlResponse, relayState) => {
    const nonce = randomBytes(16).toString("base64");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${new URL(acs).origin}; frame-ancestors 'none'`,
    });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>Signing in…</title></head><body>` +
        `<form method="post" action="${escapeHtml(acs)}">` +
        `<input type="hidden" name="SAMLResponse" value="${escapeHtml(samlResponse)}">` +
        (relayState ? `<input type="hidden" name="RelayState" value="${escapeHtml(relayState)}">` : "") +
        `<noscript><p>JavaScript is off. Press the button to continue.</p><button type="submit">Continue</button></noscript></form>` +
        `<script nonce="${nonce}">document.forms[0].submit()</script></body></html>`,
    );
  };

  /** Answers the AuthnRequest with a signed error Response (Azure AD B2C format) instead of an assertion. */
  const answerWithError = (res, sp, tx, error, detail = {}) => {
    const correlationId = randomUUID();
    const message = `Id:${correlationId} ; Message: ${error.code}: ${error.text}`;
    const xml =
      `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ` +
      `ID="${newId()}" Version="2.0" IssueInstant="${new Date().toISOString()}" Destination="${escapeXml(tx.acs)}" InResponseTo="${escapeXml(tx.requestId)}">` +
      `<saml:Issuer>${escapeXml(entityID)}</saml:Issuer>` +
      `<samlp:Status><samlp:StatusCode Value="${RESPONDER}"/><samlp:StatusMessage>${escapeXml(message)}</samlp:StatusMessage>` +
      `<samlp:StatusDetail><IsPolicySpecificError>true</IsPolicySpecificError></samlp:StatusDetail></samlp:Status>` +
      `</samlp:Response>`;
    const signed = samlify.SamlLib.constructSAMLSignature({
      rawSamlMessage: xml,
      isMessageSigned: true,
      privateKey: config.privateKey,
      signingCert,
      signatureAlgorithm: SIGNATURE_ALG,
      signatureConfig: { prefix: "ds", location: { reference: "/*[local-name(.)='Response']/*[local-name(.)='Issuer']", action: "after" } },
      isBase64Output: true,
    });
    samlResponses?.inc({ result: error.code });
    log({
      level: "info",
      msg: "SAML error response issued",
      sp: sp.name,
      samlRequestId: tx.requestId,
      correlationId,
      code: error.code,
      ...detail,
    });
    postToSp(res, tx.acs, signed, tx.relayState);
  };

  const page = (res, status, title, text, reference) => {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      ...(reference ? { "x-correlation-id": reference } : {}),
    });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
        `<body style="font-family:sans-serif;max-width:40rem;margin:4rem auto"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>` +
        (reference
          ? `<p style="color:#666;font-size:.85em">Reference: <code>${escapeHtml(reference)}</code> (give this to support)</p>`
          : "") +
        `</body></html>`,
    );
  };

  /**
   * Error page for a request the bridge will not answer with SAML (nothing verified to answer to). The
   * page shows a correlation id; the log line with the same id has the cause.
   */
  const fail = (res, status, title, text, fields) => {
    const correlationId = randomUUID();
    rejections?.inc({ kind: fields.msg });
    log({ level: status >= 500 ? "error" : "warn", correlationId, status, ...fields });
    page(res, status, title, text, correlationId);
  };

  async function handleAuthnRequest(req, res) {
    const rawQuery = (req.url ?? "").split("?")[1] ?? "";
    const query = Object.fromEntries(new URLSearchParams(rawQuery));
    let bindingName, xml, request, relayState;
    if (req.method === "GET") {
      bindingName = "redirect";
      if (!query.SAMLRequest)
        return fail(res, 400, "Invalid sign-in request", "SAMLRequest is missing.", {
          msg: "AuthnRequest rejected",
          reason: "no_saml_request",
        });
      try {
        xml = zlib.inflateRawSync(Buffer.from(query.SAMLRequest, "base64"), { maxOutputLength: MAX_MESSAGE_BYTES }).toString("utf8");
      } catch {
        return fail(res, 400, "Invalid sign-in request", "SAMLRequest could not be decoded.", {
          msg: "AuthnRequest rejected",
          reason: "undecodable",
        });
      }
      // The detached signature covers the query exactly as sent, minus Signature.
      request = {
        query,
        octetString: rawQuery
          .split("&")
          .filter((kv) => !kv.startsWith("Signature="))
          .join("&"),
      };
      relayState = query.RelayState ?? "";
    } else {
      bindingName = "post";
      const body = await readForm(req);
      if (!body.SAMLRequest)
        return fail(res, 400, "Invalid sign-in request", "SAMLRequest is missing.", {
          msg: "AuthnRequest rejected",
          reason: "no_saml_request",
        });
      xml = Buffer.from(body.SAMLRequest, "base64").toString("utf8");
      request = { body };
      relayState = body.RelayState ?? "";
    }
    if (relayState.length > MAX_RELAY_STATE) {
      return fail(res, 400, "Invalid sign-in request", "RelayState is too long.", {
        msg: "AuthnRequest rejected",
        reason: "relay_state_too_long",
        length: relayState.length,
      });
    }

    const issuer = requestIssuer(xml);
    const sp = issuer ? await serviceProviders.get(issuer) : null;
    if (!sp) {
      return fail(res, 400, "Unknown application", "This application is not registered for SAML sign-in.", {
        msg: "AuthnRequest from unknown service provider",
        issuer: issuer ?? null,
      });
    }
    const parser = sp.requireSignedAuthnRequests ? idp.signed : idp.unsigned;
    let info;
    try {
      info = await parser.parseLoginRequest(sp.sp, bindingName, request); // schema, signature, issuer
    } catch (err) {
      return fail(res, 400, "Invalid sign-in request", "The sign-in request could not be verified.", {
        msg: "AuthnRequest rejected",
        sp: sp.name,
        reason: "verification_failed",
        error: String(err?.message ?? err),
      });
    }
    // Attributes samlify does not extract, read from the verified message.
    const ar =
      samlify.Extractor.extract(info.samlContent, [
        { key: "request", localPath: ["AuthnRequest"], attributes: ["ID", "ForceAuthn", "IsPassive", "AssertionConsumerServiceURL"] },
      ]).request ?? {};
    // A response only ever goes to an HTTP-POST ACS from the SP's metadata.
    if (ar.assertionConsumerServiceUrl && !sp.acsUrls.includes(ar.assertionConsumerServiceUrl)) {
      return fail(res, 400, "Invalid sign-in request", "The response address is not registered for this application.", {
        msg: "AuthnRequest asks for an unregistered ACS",
        sp: sp.name,
        acs: ar.assertionConsumerServiceUrl,
      });
    }
    if (!ar.id)
      return fail(res, 400, "Invalid sign-in request", "The sign-in request has no ID.", {
        msg: "AuthnRequest rejected",
        sp: sp.name,
        reason: "no_id",
      });

    const secrets = oidc.newSecrets();
    const acs = ar.assertionConsumerServiceUrl || sp.acs;
    const { state, setCookie } = transactions.begin({ sp: sp.entityId, acs, requestId: ar.id, relayState, ...secrets });
    const location = await oidc.authorizationUrl({
      clientId: sp.clientId,
      state,
      ...secrets,
      forceLogin: ar.forceAuthn === "true",
      passive: ar.isPassive === "true",
    });
    log({ level: "info", msg: "AuthnRequest accepted", sp: sp.name, samlRequestId: ar.id, binding: bindingName });
    res.writeHead(302, { location, "set-cookie": setCookie, "cache-control": "no-store" });
    res.end();
  }

  async function handleCallback(req, res, url) {
    const state = url.searchParams.get("state") ?? "";
    const { data: tx, clear, reason } = transactions.finish(state, req.headers.cookie);
    if (clear) res.setHeader("set-cookie", clear); // the transaction is over, whatever happens next
    if (!tx) {
      // no_cookie: another browser, cookies blocked, or the callback opened twice; expired: took longer than
      // SAML_TRANSACTION_SECONDS; invalid: tampered or SAML_TRANSACTION_SECRET differs between instances.
      return fail(res, 400, "Sign-in expired", "This sign-in is unknown, already finished or expired. Start again from the application.", {
        msg: "sign-in callback without a usable transaction",
        reason,
        oidcError: url.searchParams.get("error")?.slice(0, 64) ?? null,
      });
    }
    const sp = await serviceProviders.get(tx.sp);
    if (!sp || !sp.acsUrls.includes(tx.acs)) {
      return fail(res, 400, "Unknown application", "This application is no longer registered for SAML sign-in.", {
        msg: "service provider removed or changed during sign-in",
        entityId: tx.sp,
        samlRequestId: tx.requestId,
      });
    }
    const oidcError = url.searchParams.get("error");
    if (oidcError) {
      const error =
        oidcError === "access_denied"
          ? SAML_ERRORS.accessDenied
          : LOGIN_REQUIRED_ERRORS.has(oidcError)
            ? SAML_ERRORS.loginRequired
            : SAML_ERRORS.signInFailed;
      return answerWithError(res, sp, tx, error, { oidcError: oidcError.slice(0, 64) });
    }
    let result;
    try {
      result = await oidc.redeem({
        clientId: sp.clientId,
        code: url.searchParams.get("code") ?? "",
        verifier: tx.verifier,
        nonce: tx.nonce,
      });
    } catch (err) {
      return answerWithError(res, sp, tx, SAML_ERRORS.tokenFailed, { error: err.message });
    }
    const claims = { ...result.idClaims, ...result.userinfo };
    const nameId = nameIdFor(sp.nameIdFormat, claims);
    if (!nameId) return answerWithError(res, sp, tx, SAML_ERRORS.missingNameId, { sub: claims.sub, nameIdFormat: sp.nameIdFormat });

    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const authTime = (result.idClaims.auth_time ?? result.idClaims.iat) * 1000;
    const { context } = await idp.signed.createLoginResponse(
      sp.sp,
      { extract: { request: { id: tx.requestId } } },
      "post",
      {},
      {
        customTagReplacement: (tpl) => {
          const id = newId();
          const xml = samlify.SamlLib.replaceTagsByValue(tpl, {
            ID: id,
            AssertionID: newId(),
            Destination: tx.acs,
            Audience: sp.entityId,
            SubjectRecipient: tx.acs,
            Issuer: entityID,
            IssueInstant: iso(now),
            StatusCode: statusCode.success,
            ConditionsNotBefore: iso(now - CLOCK_SKEW_MS),
            ConditionsNotOnOrAfter: iso(now + config.assertionLifetimeMs),
            SubjectConfirmationDataNotOnOrAfter: iso(now + config.assertionLifetimeMs),
            NameIDFormat: NAMEID_FORMATS[sp.nameIdFormat],
            NameID: nameId,
            InResponseTo: tx.requestId,
            AuthnInstant: iso(authTime),
            // Stable per Hydra session and SP, never the session ID itself.
            SessionIndex: `_${createHash("sha256")
              .update(`${result.idClaims.sid ?? claims.sub}|${sp.entityId}`)
              .digest("hex")
              .slice(0, 40)}`,
            AuthnContextClassRef: PASSWORD_PROTECTED, // TODO: map from acr/amr once the login app sets them
          });
          // Attribute values are escaped here and inserted after the placeholder pass, so a claim value
          // can never be read as a {Placeholder}.
          return { id, context: xml.replace(ATTRIBUTES_SENTINEL, attributeStatement(sp.attributes, claims)) };
        },
      },
    );
    samlResponses?.inc({ result: "success" });
    log({ level: "info", msg: "SAML response issued", sp: sp.name, sub: claims.sub, samlRequestId: tx.requestId });
    postToSp(res, tx.acs, context, tx.relayState);
  }

  const routes = new Set(["/saml/metadata", "/saml/sso", CALLBACK_PATH, "/saml/jwks", "/health/live", "/health/ready"]);
  const server = http.createServer((req, res) => {
    const requestId = requestIdFrom(req.headers[REQUEST_ID_HEADER]);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const path = new URL(req.url ?? "/", "http://saml-bridge.local").pathname.replace(/\/+$/, "") || "/";
    recordRequest?.(req, res, routes.has(path) ? path : "other");
    runWithRequestId(requestId, () => void handle(req, res));
  });

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://saml-bridge.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/health/live") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      if (path === "/health/ready") {
        await oidc.metadata();
        if (!(await serviceProviders.ready())) throw new Error("service providers not loaded");
        return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      }
      if (path === "/saml/jwks" && (req.method === "GET" || req.method === "HEAD")) {
        // The bridge's client-authentication key (jwks_uri of every SAML application's OAuth client).
        res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300" });
        return void res.end(req.method === "HEAD" ? undefined : JSON.stringify(oidc.jwks()));
      }
      if (path === "/saml/metadata" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, { "content-type": "application/samlmetadata+xml; charset=utf-8", "cache-control": "public, max-age=300" });
        return void res.end(req.method === "HEAD" ? undefined : metadataXml);
      }
      if (path === "/saml/sso" && (req.method === "GET" || req.method === "POST")) return await handleAuthnRequest(req, res);
      if (path === CALLBACK_PATH && req.method === "GET") return await handleCallback(req, res, url);
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    } catch (err) {
      if (res.headersSent) {
        log({ level: "error", msg: "request failed", path, error: String(err?.message ?? err) });
        return void res.destroy();
      }
      if (path === "/health/ready") {
        log({ level: "warn", msg: "not ready", error: String(err?.message ?? err) });
        return void res.writeHead(503, { "content-type": "text/plain" }).end("not ready");
      }
      fail(res, err.status ?? 500, "Sign-in failed", "Something went wrong. Try again later.", {
        msg: "request failed",
        path,
        error: String(err?.message ?? err),
      });
    }
  }
  return { server, entityID, metadataXml };
}
