import { act, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { describe, expect, it } from "vitest";
import type { ApplicationDetail, ApplicationInput } from "@thermis/shared";
import { emptyApplication, GeneralSection, type AppForm } from "./application-form";
import { emptySamlSettings, SamlSection } from "./saml-section";
import { toInput } from "./application-detail";
import { TooltipProvider } from "@/components/ui/tooltip";

const idp = {
  entityId: "https://id.thermis.test/saml/metadata",
  metadataUrl: "https://id.thermis.test/saml/metadata",
  ssoUrl: "https://id.thermis.test/saml/sso",
};

/** Renders `children(form)` with a react-hook-form instance and exposes it to the test. */
function withForm(defaults: ApplicationInput, children: (form: AppForm) => React.ReactNode) {
  const ref: { form?: AppForm } = {};
  function Harness() {
    const form = useForm<ApplicationInput>({ defaultValues: defaults });
    ref.form = form;
    return <>{children(form)}</>;
  }
  render(
    <TooltipProvider>
      <Harness />
    </TooltipProvider>,
  );
  return ref as { form: AppForm };
}

describe("SamlSection", () => {
  it("shows what to give the SP, the default attributes, and adds one", () => {
    withForm({ ...emptyApplication("SAML"), saml: emptySamlSettings() }, (form) => <SamlSection form={form} idp={idp} />);
    expect(screen.getByText("IdP metadata URL")).toBeTruthy();
    expect(screen.getAllByText("https://id.thermis.test/saml/metadata").length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText("SAML attribute name")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: /Add attribute/ }));
    expect(screen.getAllByLabelText("SAML attribute name")).toHaveLength(5);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove attribute" })[0]!);
    expect(screen.getAllByLabelText("SAML attribute name")).toHaveLength(4);
  });

  it("reads the entityID from pasted metadata", () => {
    const { form } = withForm({ ...emptyApplication("SAML"), saml: emptySamlSettings() }, (f) => <SamlSection form={f} />);
    expect(screen.queryByText(/Entity ID:/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Service provider metadata/), {
      target: { value: '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://ul360.example.com/saml"/>' },
    });
    expect(screen.getByText("Entity ID: https://ul360.example.com/saml")).toBeTruthy();
    expect(form.getValues("saml.metadataXml")).toContain("ul360");
  });

  it("warns when the API has no SAML bridge configured", () => {
    withForm({ ...emptyApplication("SAML"), saml: emptySamlSettings() }, (form) => <SamlSection form={form} idp={null} />);
    expect(screen.getByText("SAML bridge not configured")).toBeTruthy();
  });
});

describe("application type switch", () => {
  it("SAML gets SP settings and the managed client defaults; another type drops them", async () => {
    const { form } = withForm(emptyApplication("WEB"), (f) => <GeneralSection form={f} />);
    expect(form.getValues("saml")).toBeUndefined();
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: /SAML 2\.0 Application/ })));
    expect(form.getValues("general.type")).toBe("SAML");
    expect(form.getValues("saml")).toMatchObject({ nameIdFormat: "emailAddress", requireSignedAuthnRequests: true, signResponse: true });
    expect(form.getValues("oauth.tokenEndpointAuthMethod")).toBe("private_key_jwt");
    expect(form.getValues("oauth.grantTypes")).toEqual(["authorization_code"]);
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: /Web Application/ })));
    expect(form.getValues("saml")).toBeUndefined();
    expect(form.getValues("oauth.tokenEndpointAuthMethod")).toBe("client_secret_basic");
  });
});

describe("toInput (detail -> form)", () => {
  it("keeps the SAML settings, leaves out what the API derived from the metadata", () => {
    const detail = {
      general: { name: "UL360", description: "", type: "SAML", owner: "EHS", businessDomain: "S", environment: "UAT", logoUrl: "" },
      oauth: {
        tokenEndpointAuthMethod: "private_key_jwt",
        jwksUri: "http://saml-bridge:4600/saml/jwks",
        grantTypes: ["authorization_code"],
        redirectUris: [],
        postLogoutRedirectUris: [],
        allowedCorsOrigins: [],
        scopes: ["openid"],
        audiences: [],
        requireConsent: false,
        requirePkce: true,
      },
      identityProviders: { providerIds: [], providers: [] },
      token: { accessTokenStrategy: "opaque", claims: [], effective: {} },
      saml: {
        metadataXml: "<md/>",
        nameIdFormat: "persistent",
        attributes: [{ name: "mail", claim: "email" }],
        requireSignedAuthnRequests: false,
        signResponse: true,
        entityId: "e",
        acsUrl: "a",
        spSignsAuthnRequests: false,
        spWantsAssertionsSigned: true,
        spSigningCertificates: 0,
        idp: null,
      },
    } as unknown as ApplicationDetail;
    expect(toInput(detail).saml).toEqual({
      metadataXml: "<md/>",
      nameIdFormat: "persistent",
      attributes: [{ name: "mail", claim: "email" }],
      requireSignedAuthnRequests: false,
      signResponse: true,
    });
    expect(toInput({ ...detail, saml: undefined }).saml).toBeUndefined();
  });
});
