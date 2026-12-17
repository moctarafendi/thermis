import { describe, expect, it } from "vitest";
import { applicationInputSchema, type ApplicationData } from "@thermis/shared";
import {
  assertValidSamlSettings,
  parseSpMetadata,
  samlBridgeEndpoints,
  withManagedSamlClient,
} from "../../src/domain/applications/saml.js";
import { spMetadata } from "../fixtures/saml-metadata.js";

const validationPaths = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return ((err as { details?: { path: string; message: string }[] }).details ?? []).map((d) => `${d.path}: ${d.message}`);
  }
  return [];
};

describe("parseSpMetadata", () => {
  it("reads entityID, the HTTP-POST ACS, signing flags and certificates", () => {
    const md = parseSpMetadata(spMetadata(), "PRODUCTION");
    expect(md).toEqual({
      entityId: "https://sp.example.com/saml",
      acsUrl: "https://sp.example.com/saml/acs",
      acsUrls: ["https://sp.example.com/saml/acs"],
      spSignsAuthnRequests: true,
      spWantsAssertionsSigned: true,
      signingCertificates: 1,
    });
  });

  it("picks the default ACS, else the lowest index; ignores other bindings", () => {
    const acs = [
      { url: "https://sp.example.com/a", index: 3 },
      { url: "https://sp.example.com/b", index: 1 },
      { url: "https://sp.example.com/artifact", binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Artifact", index: 0 },
    ];
    expect(parseSpMetadata(spMetadata({ acs }), "PRODUCTION").acsUrl).toBe("https://sp.example.com/b");
    expect(
      parseSpMetadata(spMetadata({ acs: [...acs, { url: "https://sp.example.com/c", index: 9, isDefault: true }] }), "PRODUCTION").acsUrl,
    ).toBe("https://sp.example.com/c");
  });

  it("rejects what the bridge cannot serve or should not trust", () => {
    const bad = (xml: string, env: "PRODUCTION" | "DEVELOPMENT" = "PRODUCTION") =>
      validationPaths(() => parseSpMetadata(xml, env)).join(" | ");
    expect(bad("<not-xml")).toMatch(/well-formed/);
    expect(bad(`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${spMetadata()}`)).toMatch(/DOCTYPE/);
    expect(
      bad('<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="x"><md:IDPSSODescriptor/></md:EntityDescriptor>'),
    ).toMatch(/SPSSODescriptor/);
    expect(
      bad(
        `<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata">${spMetadata()}${spMetadata({ entityId: "https://two" })}</md:EntitiesDescriptor>`,
      ),
    ).toMatch(/more than one/);
    expect(bad(spMetadata({ entityId: "" }))).toMatch(/no entityID/);
    expect(
      bad(spMetadata({ acs: [{ url: "https://sp.example.com/r", binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" }] })),
    ).toMatch(/HTTP-POST/);
    expect(bad(spMetadata({ acs: [{ url: "http://sp.example.com/acs" }] }))).toMatch(/saml.metadataXml: AssertionConsumerService/);
    expect(bad(spMetadata({ acs: [{ url: "http://localhost:8080/acs" }] }))).toMatch(/AssertionConsumerService/);
    expect(bad(spMetadata({ acs: [{ url: "http://localhost:8080/acs" }] }), "DEVELOPMENT")).toBe("");
  });

  it("one SP inside EntitiesDescriptor is fine", () => {
    expect(
      parseSpMetadata(
        `<md:EntitiesDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata">${spMetadata()}</md:EntitiesDescriptor>`,
        "PRODUCTION",
      ).entityId,
    ).toBe("https://sp.example.com/saml");
  });
});

const samlInput = (saml: Record<string, unknown> = {}): ApplicationData =>
  applicationInputSchema.parse({
    general: { name: "UL360", type: "SAML", owner: "EHS", businessDomain: "Sustainability", environment: "PRODUCTION" },
    oauth: {
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["client_credentials"],
      redirectUris: ["https://evil.example/cb"],
      scopes: ["openid", "offline_access"],
    },
    identityProviders: { providerIds: ["7f9a2f1e-1d1c-4d2b-9a77-1f0c9b2a4b11"] },
    saml: { metadataXml: spMetadata(), ...saml },
  });

describe("SAML application input", () => {
  it("the schema needs SAML settings for SAML apps only, and ignores the OAuth section of a SAML app", () => {
    expect(samlInput().saml?.nameIdFormat).toBe("emailAddress");
    expect(samlInput().saml?.attributes.length).toBeGreaterThan(0);
    const noSaml = applicationInputSchema.safeParse({ ...samlInput(), saml: undefined });
    expect(noSaml.success).toBe(false);
    const webWithSaml = applicationInputSchema.safeParse({
      general: { name: "Web", type: "WEB", owner: "x1", businessDomain: "xy", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_basic",
        grantTypes: ["authorization_code"],
        redirectUris: ["https://a.example/cb"],
        scopes: ["openid"],
      },
      identityProviders: { providerIds: ["7f9a2f1e-1d1c-4d2b-9a77-1f0c9b2a4b11"] },
      saml: { metadataXml: spMetadata() },
    });
    expect(webWithSaml.success).toBe(false);
    const dup = applicationInputSchema.safeParse({
      ...samlInput(),
      saml: {
        metadataXml: spMetadata(),
        attributes: [
          { name: "mail", claim: "email" },
          { name: "mail", claim: "name" },
        ],
      },
    });
    expect(dup.success).toBe(false);
  });

  it("withManagedSamlClient replaces whatever OAuth settings were sent with the bridge's client", () => {
    const bridge = { publicUrl: "https://id.thermis.test/", jwksUri: "http://saml-bridge:4600/saml/jwks" };
    const d = withManagedSamlClient(samlInput(), bridge);
    expect(d.oauth).toMatchObject({
      tokenEndpointAuthMethod: "private_key_jwt",
      tokenEndpointAuthSigningAlg: "RS256",
      jwksUri: "http://saml-bridge:4600/saml/jwks",
      grantTypes: ["authorization_code"],
      redirectUris: ["https://id.thermis.test/saml/oidc-callback"],
      scopes: ["openid", "email", "profile"],
      requireConsent: false,
      requirePkce: true,
    });
    expect(d.token.issueRefreshToken).toBe(false);
    expect(samlBridgeEndpoints(bridge).entityId).toBe("https://id.thermis.test/saml/metadata");
  });

  it("requiring signed requests needs a signing certificate in the metadata", () => {
    expect(validationPaths(() => assertValidSamlSettings(samlInput({ metadataXml: spMetadata({ signingCert: false }) }))).join()).toMatch(
      /saml.requireSignedAuthnRequests/,
    );
    expect(
      assertValidSamlSettings(samlInput({ metadataXml: spMetadata({ signingCert: false }), requireSignedAuthnRequests: false })).entityId,
    ).toBe("https://sp.example.com/saml");
  });
});
