import { act, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationInput } from "@thermis/shared";
import { emptyApplication, GeneralSection, OAuthSection, TokenSection, type AppForm } from "./application-form";

vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof import("@/lib/queries")>()),
  useTokenPolicies: () => ({ data: [] }),
  useScopes: () => ({ data: [] }),
  useApiResources: () => ({ data: [] }),
}));

/**
 * Renders `children(form)` with a react-hook-form instance. Like the registration wizard, the harness
 * subscribes to no form state, so a section re-renders only through its own subscriptions.
 */
function withForm(defaults: ApplicationInput, children: (form: AppForm) => React.ReactNode) {
  const ref: { form?: AppForm } = {};
  function Harness() {
    const form = useForm<ApplicationInput>({ defaultValues: defaults });
    ref.form = form;
    return <>{children(form)}</>;
  }
  render(<Harness />);
  return ref as { form: AppForm };
}

const pickOption = async (combobox: string, option: string) => {
  await act(async () => fireEvent.keyDown(screen.getByRole("combobox", { name: combobox }), { key: "ArrowDown" }));
  await act(async () => fireEvent.click(screen.getByRole("option", { name: option })));
};

describe("TokenSection: custom claims", () => {
  const withStaticClaim = () => {
    const app = emptyApplication("WEB");
    return withForm({ ...app, token: { claims: [{ claimName: "tenant", source: "STATIC", value: "acme", target: "BOTH" }] } }, (form) => (
      <TokenSection form={form} />
    ));
  };

  it("offers the profile claims as value once the source is a user claim", async () => {
    withStaticClaim();
    expect(screen.queryByRole("combobox", { name: "Source user claim" })).toBeNull();
    await pickOption("Claim source", "User claim");
    expect(screen.getByRole("combobox", { name: "Source user claim" })).toBeTruthy();
  });

  it("clears the previous value when the source changes", async () => {
    const { form } = withStaticClaim();
    await pickOption("Claim source", "User claim");
    expect(form.getValues("token.claims.0.value")).toBe("");
  });
});

describe("OAuthSection: inline JWKS", () => {
  const jwks = { keys: [{ kty: "RSA", kid: "key-1", n: "abc", e: "AQAB" }] };

  it("shows the stored JWKS again after the form is reset (Discard)", async () => {
    const app = emptyApplication("WEB");
    const { form } = withForm(
      { ...app, oauth: { ...app.oauth, tokenEndpointAuthMethod: "private_key_jwt", jwks } as ApplicationInput["oauth"] },
      (f) => <OAuthSection form={f} />,
    );
    const textarea = screen.getByPlaceholderText(/"keys":\[/) as HTMLTextAreaElement;
    expect(textarea.value).toBe(JSON.stringify(jwks, null, 2));

    fireEvent.change(textarea, { target: { value: '{"keys":[]}' } });
    expect(form.getValues("oauth.jwks")).toEqual({ keys: [] });

    await act(async () => form.reset());
    expect(form.getValues("oauth.jwks")).toEqual(jwks);
    expect((screen.getByPlaceholderText(/"keys":\[/) as HTMLTextAreaElement).value).toBe(JSON.stringify(jwks, null, 2));
  });
});

describe("GeneralSection: application type", () => {
  it("applies the new type's profile to the form when another type is picked", async () => {
    const app = emptyApplication("WEB");
    const { form } = withForm(
      {
        ...app,
        oauth: { ...app.oauth, redirectUris: ["https://app.example.com/cb"] },
        identityProviders: { providerIds: ["p1"], defaultProviderId: "p1" },
      },
      (f) => <GeneralSection form={f} />,
    );
    await act(async () => fireEvent.click(document.getElementById("type-M2M")!));
    expect(form.getValues("general.type")).toBe("M2M");
    expect(form.getValues("oauth.grantTypes")).toEqual(["client_credentials"]);
    expect(form.getValues("oauth.redirectUris")).toEqual([]);
    expect(form.getValues("identityProviders.providerIds")).toEqual([]);
    expect(form.getValues("saml")).toBeUndefined();
  });

  it("starts the SAML settings when SAML is picked", async () => {
    const { form } = withForm(emptyApplication("WEB"), (f) => <GeneralSection form={f} />);
    await act(async () => fireEvent.click(document.getElementById("type-SAML")!));
    expect(form.getValues("saml.nameIdFormat")).toBe("emailAddress");
    expect(form.getValues("oauth.tokenEndpointAuthSigningAlg")).toBe("RS256");
  });
});
