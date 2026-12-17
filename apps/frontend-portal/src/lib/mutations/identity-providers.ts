// Changes to identity providers.
import type {
  DiscoveryRequest,
  IdentityProviderDetail,
  IdentityProviderInput,
  ProviderDiscoveryDto,
  ProviderHealthResult,
} from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

/** The provider, the list, its history and the dashboard (provider health). */
const providerKeys = (id: string) => [qk.provider(id), qk.providers, qk.providerHistory(id), qk.dashboard];

export const useCreateProvider = () =>
  useApiMutation(
    (values: IdentityProviderInput) => api<IdentityProviderDetail>("/identity-providers", { method: "POST", body: values }),
    [qk.providers, qk.dashboard],
  );

export const useUpdateProvider = (id: string) =>
  useApiMutation(
    (body: { version: number; provider: IdentityProviderInput }) => api(`/identity-providers/${id}`, { method: "PUT", body }),
    providerKeys(id),
  );

/** Runs the health checks now; the result is stored, so the provider's health status changes too. */
export const useTestProvider = (id: string) =>
  useApiMutation(() => api<ProviderHealthResult>(`/identity-providers/${id}/test`, { method: "POST" }), providerKeys(id));

export const useDeleteProvider = (id: string) =>
  useApiMutation(() => api(`/identity-providers/${id}`, { method: "DELETE" }), [qk.providers, qk.dashboard]);

/** Fetches and checks the discovery metadata of a provider being configured. Stores nothing. */
export const useDiscoverProvider = () =>
  useApiMutation((body: DiscoveryRequest) => api<ProviderDiscoveryDto>("/identity-providers/discover", { method: "POST", body }));

/** Runs the health checks against settings that are not saved yet. Stores nothing. */
export const useTestProviderSettings = () =>
  useApiMutation((values: IdentityProviderInput) =>
    api<ProviderHealthResult>("/identity-providers/test", { method: "POST", body: values }),
  );
