// Rules for SAML applications (type SAML): reading the service provider's metadata and the OAuth
// client Thermis configures for it. A SAML SP signs in through the SAML bridge (tools/saml-bridge),
// which is an OIDC client of Thermis: one Hydra client per SAML application, authenticated with
// private_key_jwt against the bridge's JWKS, so no secret has to be stored anywhere.
import { DOMParser, type Document as XmlDocument, type Element as XmlElement, type Node as XmlNode } from "@xmldom/xmldom";
import { checkRedirectUri, type ApplicationData, type DeploymentEnvironment } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";

const MD_NS = "urn:oasis:names:tc:SAML:2.0:metadata";
const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
const HTTP_POST = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";
const METADATA_PATH = "saml.metadataXml";

/** Where the SAML bridge lives, as configured in the API (SAML_BRIDGE_PUBLIC_URL, SAML_BRIDGE_JWKS_URI). */
export interface SamlBridgeSettings {
  /** Public base URL of the bridge = the issuer host (e.g. https://id.thermis.example.com). */
  publicUrl: string;
  /** Where Hydra fetches the bridge's public keys (usually cluster-internal). */
  jwksUri: string;
}

/** What Thermis reads from an SP's metadata. */
export interface SpMetadata {
  entityId: string;
  /** The HTTP-POST AssertionConsumerService responses go to (isDefault, else lowest index, else first). */
  acsUrl: string;
  /** Every HTTP-POST ACS location in the metadata (an AuthnRequest may ask for one of them). */
  acsUrls: string[];
  spSignsAuthnRequests: boolean;
  spWantsAssertionsSigned: boolean;
  signingCertificates: number;
}

const elements = (parent: XmlElement | XmlDocument, ns: string, name: string): XmlElement[] =>
  Array.from(parent.getElementsByTagNameNS(ns, name) as unknown as ArrayLike<XmlElement>);
const children = (parent: XmlElement, ns: string, name: string): XmlElement[] =>
  Array.from(parent.childNodes as unknown as ArrayLike<XmlNode>).filter(
    (n): n is XmlElement => n.nodeType === 1 && (n as XmlElement).namespaceURI === ns && (n as XmlElement).localName === name,
  );

/**
 * Parses and checks SP metadata. Throws a validation error (path saml.metadataXml) explaining what is
 * wrong. `environment` decides whether http://localhost ACS URLs are allowed (same rules as redirect URIs).
 */
export function parseSpMetadata(xml: string, environment: DeploymentEnvironment): SpMetadata {
  const fail = (message: string): never => {
    throw AppError.validation([{ path: METADATA_PATH, message }]);
  };
  // No DTDs at all: nothing in SAML metadata needs one, and it closes the door on entity tricks.
  if (/<!DOCTYPE/i.test(xml)) fail("Metadata must not contain a DOCTYPE");
  const errors: string[] = [];
  let doc: XmlDocument | undefined;
  try {
    doc = new DOMParser({ onError: (level, msg) => void (level !== "warning" && errors.push(String(msg))) }).parseFromString(
      xml,
      "text/xml",
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err)); // xmldom throws on fatal errors
  }
  if (errors.length || !doc?.documentElement)
    fail(`Not well-formed XML${errors[0] ? `: ${errors[0].split(/\r?\n/)[0]!.slice(0, 200)}` : ""}`);

  const descriptors = elements(doc!, MD_NS, "EntityDescriptor").filter((e) => children(e, MD_NS, "SPSSODescriptor").length > 0);
  if (descriptors.length === 0) fail("No EntityDescriptor with an SPSSODescriptor (is this service provider metadata?)");
  if (descriptors.length > 1) fail("The metadata describes more than one service provider; upload the metadata of one SP");
  const entity = descriptors[0]!;
  const entityId = entity.getAttribute("entityID")?.trim() ?? "";
  if (!entityId) fail("EntityDescriptor has no entityID");
  if (entityId.length > 1024) fail("entityID is too long");
  const sp = children(entity, MD_NS, "SPSSODescriptor")[0]!;

  const acs = children(sp, MD_NS, "AssertionConsumerService")
    .filter((a) => a.getAttribute("Binding") === HTTP_POST)
    .map((a) => ({
      url: a.getAttribute("Location")?.trim() ?? "",
      isDefault: a.getAttribute("isDefault") === "true",
      index: Number(a.getAttribute("index") ?? Number.MAX_SAFE_INTEGER),
    }));
  if (acs.length === 0) fail("No AssertionConsumerService with the HTTP-POST binding (the bridge only answers with HTTP-POST)");
  for (const a of acs) {
    const check = checkRedirectUri(a.url, "WEB", environment);
    if (!check.ok) fail(`AssertionConsumerService ${a.url || "(empty)"}: ${check.reason}`);
  }
  const chosen = acs.find((a) => a.isDefault) ?? [...acs].sort((x, y) => x.index - y.index)[0]!;

  const signingCertificates = children(sp, MD_NS, "KeyDescriptor")
    .filter((k) => (k.getAttribute("use") ?? "signing") === "signing")
    .reduce((n, k) => n + elements(k, DS_NS, "X509Certificate").filter((c) => (c.textContent ?? "").trim()).length, 0);

  return {
    entityId,
    acsUrl: chosen.url,
    acsUrls: [...new Set(acs.map((a) => a.url))],
    spSignsAuthnRequests: sp.getAttribute("AuthnRequestsSigned") === "true",
    spWantsAssertionsSigned: sp.getAttribute("WantAssertionsSigned") === "true",
    signingCertificates,
  };
}

/** Checks the SAML settings of `data` against the metadata; returns the parsed metadata. */
export function assertValidSamlSettings(data: ApplicationData): SpMetadata {
  const saml = data.saml;
  if (!saml) throw AppError.validation([{ path: "saml", message: "SAML settings are required for a SAML application" }]);
  const md = parseSpMetadata(saml.metadataXml, data.general.environment);
  if (saml.requireSignedAuthnRequests && md.signingCertificates === 0) {
    throw AppError.validation([
      {
        path: "saml.requireSignedAuthnRequests",
        message:
          "The metadata has no signing certificate, so signed requests cannot be verified. Upload metadata with a signing certificate or turn this off.",
      },
    ]);
  }
  return md;
}

/** The bridge's addresses for this deployment. */
export function samlBridgeEndpoints(bridge: SamlBridgeSettings) {
  const base = bridge.publicUrl.replace(/\/+$/, "");
  return {
    entityId: `${base}/saml/metadata`,
    metadataUrl: `${base}/saml/metadata`,
    ssoUrl: `${base}/saml/sso`,
    callbackUrl: `${base}/saml/oidc-callback`,
  };
}

/**
 * `data` with the OAuth client of a SAML application as Thermis configures it, whatever the
 * administrator sent: the bridge's client (private_key_jwt + its JWKS, its callback, code + PKCE,
 * openid/email/profile, no consent screen, no refresh tokens).
 */
export function withManagedSamlClient(data: ApplicationData, bridge: SamlBridgeSettings): ApplicationData {
  return {
    ...data,
    oauth: {
      ...data.oauth,
      tokenEndpointAuthMethod: "private_key_jwt",
      tokenEndpointAuthSigningAlg: "RS256",
      jwksUri: bridge.jwksUri,
      jwks: undefined,
      grantTypes: ["authorization_code"],
      redirectUris: [samlBridgeEndpoints(bridge).callbackUrl],
      postLogoutRedirectUris: [],
      allowedCorsOrigins: [],
      scopes: ["openid", "email", "profile"],
      audiences: [],
      requireConsent: false,
      requirePkce: true,
    },
    token: { ...data.token, issueRefreshToken: false, refreshTokenTtl: undefined },
  };
}
