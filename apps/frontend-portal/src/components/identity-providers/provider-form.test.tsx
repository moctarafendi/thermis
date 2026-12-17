import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityProviderInput, IdentityProviderType } from "@thermis/shared";
import { api } from "@/lib/api";
import { blankProvider } from "@/lib/provider-rules";
import { ProviderForm } from "./provider-form";

vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), api: vi.fn() }));
const apiMock = vi.mocked(api);

const GUID = "11111111-2222-3333-4444-555555555555";

function renderForm(
  initial: IdentityProviderInput,
  opts: { mode?: "create" | "edit"; onSubmit?: (v: IdentityProviderInput) => Promise<void> } = {},
) {
  const onSubmit = vi.fn(opts.onSubmit ?? (async () => undefined));
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ProviderForm initial={initial} mode={opts.mode ?? "create"} submitLabel="Save" onSubmit={onSubmit} />
    </QueryClientProvider>,
  );
  return { onSubmit };
}

const blank = (type: IdentityProviderType, extra: Record<string, unknown> = {}) =>
  ({ ...blankProvider(type), ...extra }) as IdentityProviderInput;
const type = (id: string, value: string) => act(async () => fireEvent.change(document.getElementById(id)!, { target: { value } }));
const click = (el: Element) => act(async () => fireEvent.click(el));
const pickOption = async (combobox: string, option: string) => {
  await act(async () => fireEvent.keyDown(screen.getByRole("combobox", { name: combobox }), { key: "ArrowDown" }));
  await click(screen.getByRole("option", { name: option }));
};
const discoverButton = () => screen.queryByRole("button", { name: /Discover metadata/ });

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockResolvedValue({ metadata: null, checks: [], authority: "", discoveryUrl: "" });
});

describe("ProviderForm: fields per provider type", () => {
  it("Entra ID: tenant, cloud instance and tenancy; allowed tenants only for multi-tenant", async () => {
    renderForm(blank("ENTRA_ID"));
    expect(screen.getByRole("heading", { name: "Microsoft Entra ID (Workforce) configuration" })).toBeTruthy();
    expect(document.getElementById("tid")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Cloud instance" })).toBeTruthy();
    expect(screen.queryByText("Allowed tenant IDs")).toBeNull();
    await pickOption("Tenancy", "Multi-tenant (allow-listed)");
    expect(screen.getByText("Allowed tenant IDs")).toBeTruthy();
  });

  it("Azure AD B2C: tenant name, policy and the B2C password reset hint", () => {
    renderForm(blank("AZURE_AD_B2C"));
    expect(document.getElementById("b2cname")).toBeTruthy();
    expect(document.getElementById("policy")).toBeTruthy();
    expect(screen.getByText(/B2C password reset user flow/)).toBeTruthy();
    expect(screen.getByText("Check that the account exists before redirecting")).toBeTruthy();
  });

  it("Entra External ID: tenant subdomain and the user flow note", () => {
    renderForm(blank("ENTRA_EXTERNAL_ID"));
    expect(document.getElementById("ciamsub")).toBeTruthy();
    expect(screen.getByText(/External ID user flows are linked/)).toBeTruthy();
  });

  it("Generic OIDC: discovery by default, manual endpoints instead of discovery when chosen", async () => {
    renderForm(blank("GENERIC_OIDC"));
    expect(screen.getByRole("heading", { name: "OpenID Connect configuration" })).toBeTruthy();
    expect(document.getElementById("disc")).toBeTruthy();
    expect(document.getElementById("authz")).toBeNull();
    expect(discoverButton()).toBeTruthy();
    expect(screen.queryByText("Check that the account exists before redirecting")).toBeNull();
    await click(screen.getByRole("radio", { name: /Manual endpoints/ }));
    expect(document.getElementById("authz")).toBeTruthy();
    expect(document.getElementById("disc")).toBeNull();
    expect(discoverButton()).toBeNull();
  });

  it("Local accounts: no upstream configuration, claims mapping or connection test", () => {
    renderForm(blank("LOCAL"));
    expect(document.getElementById("cid")).toBeNull();
    expect(screen.queryByText("Claims mapping")).toBeNull();
    expect(screen.queryByRole("button", { name: /Test connection/ })).toBeNull();
  });

  it("shows the client ID, secret and scopes for every upstream type", () => {
    renderForm(blank("AZURE_AD_B2C"));
    expect(document.getElementById("cid")).toBeTruthy();
    expect(document.getElementById("csecret")).toBeTruthy();
    expect(screen.getByText("Scopes")).toBeTruthy();
  });
});

describe("ProviderForm: behaviour", () => {
  it("switching the type starts from that type's blank settings and keeps the name", async () => {
    renderForm(blank("ENTRA_ID"));
    await type("pname", "Corp SSO");
    await type("tid", GUID);
    await click(document.getElementById("pt-AZURE_AD_B2C")!);
    expect((document.getElementById("pname") as HTMLInputElement).value).toBe("Corp SSO");
    expect((document.getElementById("policy") as HTMLInputElement).value).toBe("B2C_1_signupsignin");
    expect(document.getElementById("tid")).toBeNull();
  });

  it("sends only the fields discovery needs for the type", async () => {
    renderForm(blank("ENTRA_ID"));
    await type("tid", GUID);
    await click(discoverButton()!);
    expect(apiMock).toHaveBeenCalledWith("/identity-providers/discover", {
      method: "POST",
      body: { type: "ENTRA_ID", tenantId: GUID, tenancy: "SINGLE_TENANT", cloudInstance: "https://login.microsoftonline.com" },
    });
  });

  it("fills in the issuer from discovery for a generic provider", async () => {
    apiMock.mockResolvedValue({
      metadata: { issuer: "https://idp.example.com", authorizationEndpoint: "", tokenEndpoint: "", userinfoEndpoint: null, jwksUri: "" },
      checks: [],
      authority: "https://idp.example.com",
      discoveryUrl: "",
    });
    renderForm(blank("GENERIC_OIDC"));
    await type("disc", "https://idp.example.com/.well-known/openid-configuration");
    await click(discoverButton()!);
    expect((document.getElementById("issuer") as HTMLInputElement).value).toBe("https://idp.example.com");
    expect(screen.getByText("Discovery result")).toBeTruthy();
  });

  it("sends no client secret when the field is left untouched, so the stored one is kept", async () => {
    const { onSubmit } = renderForm(blank("ENTRA_ID", { name: "Corp SSO", tenantId: GUID, clientId: "app-1" }), { mode: "edit" });
    await click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect((onSubmit.mock.calls[0]![0] as { clientSecret?: string }).clientSecret).toBeUndefined();
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ type: "ENTRA_ID", name: "Corp SSO", tenantId: GUID, clientId: "app-1" });
  });
});
