import { act, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationDetail, ApplicationInput } from "@thermis/shared";
import { emptyApplication, ProvidersSection, type AppForm } from "./application-form";
import { toInput } from "./application-detail";

const LOCAL = "00000000-0000-4000-8000-000000000001";
const B2C = "00000000-0000-4000-8000-000000000002";
const ENTRA = "00000000-0000-4000-8000-000000000003";
const OTHER = "00000000-0000-4000-8000-000000000004";
const provider = (id: string, name: string, type: string) => ({ id, name, type, status: "ACTIVE", tenant: "", slug: name.toLowerCase() });

vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof import("@/lib/queries")>()),
  useProviders: () => ({
    data: [
      provider(LOCAL, "Local accounts", "LOCAL"),
      provider(B2C, "Vendors B2C", "AZURE_AD_B2C"),
      provider(ENTRA, "Astra Entra", "ENTRA_ID"),
      provider(OTHER, "Other OIDC", "GENERIC_OIDC"),
    ],
  }),
}));

function withForm(providers: ApplicationInput["identityProviders"], props: { isAdminPortal?: boolean } = {}) {
  const ref: { form?: AppForm } = {};
  function Harness() {
    const form = useForm<ApplicationInput>({ defaultValues: { ...emptyApplication("WEB"), identityProviders: providers } });
    ref.form = form;
    return <ProvidersSection form={form} {...props} />;
  }
  render(<Harness />);
  return ref as { form: AppForm };
}

const openFallbackSelect = () =>
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Unknown e-mail domains go to" }), { key: "ArrowDown" });

describe("ProvidersSection: local accounts", () => {
  it("hides local accounts outside the admin portal and explains why", () => {
    withForm({ providerIds: [] });
    expect(screen.queryByLabelText(/Local accounts/)).toBeNull();
    expect(screen.getByText("Local accounts sign in to the admin portal only.")).toBeTruthy();
  });

  it("offers local accounts on the admin portal", () => {
    withForm({ providerIds: [] }, { isAdminPortal: true });
    expect(screen.getByLabelText(/Local accounts/)).toBeTruthy();
  });

  it("shows local accounts that are still selected outside the admin portal, so they can be unchecked", async () => {
    const { form } = withForm({ providerIds: [LOCAL, B2C], defaultProviderId: B2C });
    expect(screen.getByText("Local accounts sign in to the admin portal only.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: /Local accounts/ })));
    expect(form.getValues("identityProviders.providerIds")).toEqual([B2C]);
    expect(screen.queryByLabelText(/Local accounts/)).toBeNull();
  });
});

describe("ProvidersSection: unknown-domain provider", () => {
  it("says unregistered domains are refused outside the admin portal", async () => {
    withForm({ providerIds: [B2C, ENTRA] });
    await act(async () => openFallbackSelect());
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["— (refuse)", "Vendors B2C", "Astra Entra"]);
  });

  it("offers only checked, non-local providers as unknown-domain provider", async () => {
    withForm({ providerIds: [LOCAL, B2C, ENTRA] }, { isAdminPortal: true });
    expect(screen.getByText("E-mail addresses whose domain is not registered are sent to this provider.")).toBeTruthy();
    await act(async () => openFallbackSelect());
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["— (local accounts or error)", "Vendors B2C", "Astra Entra"]);
  });

  it("clears the unknown-domain provider when its provider is unchecked", async () => {
    const { form } = withForm({ providerIds: [LOCAL, B2C], unknownDomainProviderId: B2C }, { isAdminPortal: true });
    await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: /Vendors B2C/ })));
    expect(form.getValues("identityProviders.providerIds")).toEqual([LOCAL]);
    expect(form.getValues("identityProviders.unknownDomainProviderId")).toBeUndefined();
  });

  it("submits unknownDomainProviderId", async () => {
    const { form } = withForm({ providerIds: [LOCAL, B2C] }, { isAdminPortal: true });
    await act(async () => openFallbackSelect());
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "Vendors B2C" })));
    expect(form.getValues("identityProviders.unknownDomainProviderId")).toBe(B2C);
    await act(async () => openFallbackSelect());
    await act(async () => fireEvent.click(screen.getByRole("option", { name: "— (local accounts or error)" })));
    expect(form.getValues("identityProviders.unknownDomainProviderId")).toBeUndefined();

    // The detail page edits the stored application: the setting must survive a save from there.
    const detail = {
      identityProviders: { providerIds: [LOCAL, B2C], unknownDomainProviderId: B2C, providers: [] },
    } as unknown as ApplicationDetail;
    expect(toInput({ ...detail, general: {}, oauth: {}, token: {} } as ApplicationDetail).identityProviders?.unknownDomainProviderId).toBe(
      B2C,
    );
  });
});
