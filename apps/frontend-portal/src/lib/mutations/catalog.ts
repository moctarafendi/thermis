// Changes to scopes, API resources and token policies. They reference each other (scopes belong to
// resources, lists show usage counts), so every change refreshes all three lists.
import type { AffectedApplicationsDto, ApiResourceInput, ScopeInput, TokenPolicyInput } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

const catalogKeys = [qk.scopes, qk.resources, qk.policies];

export const useCreateScope = () => useApiMutation((values: ScopeInput) => api("/scopes", { method: "POST", body: values }), catalogKeys);
export const useUpdateScope = () =>
  useApiMutation(
    ({ id, values }: { id: string; values: ScopeInput }) => api(`/scopes/${id}`, { method: "PUT", body: values }),
    catalogKeys,
  );
export const useDeleteScope = () => useApiMutation((id: string) => api(`/scopes/${id}`, { method: "DELETE" }), catalogKeys);

export const useCreateApiResource = () =>
  useApiMutation((values: ApiResourceInput) => api("/api-resources", { method: "POST", body: values }), catalogKeys);
export const useUpdateApiResource = () =>
  useApiMutation(
    ({ id, values }: { id: string; values: ApiResourceInput }) => api(`/api-resources/${id}`, { method: "PUT", body: values }),
    catalogKeys,
  );
export const useDeleteApiResource = () => useApiMutation((id: string) => api(`/api-resources/${id}`, { method: "DELETE" }), catalogKeys);
export const useAddPermission = () =>
  useApiMutation(
    ({ resourceId, name }: { resourceId: string; name: string }) =>
      api(`/api-resources/${resourceId}/permissions`, { method: "POST", body: { name } }),
    catalogKeys,
  );
export const useRemovePermission = () =>
  useApiMutation(
    ({ resourceId, permissionId }: { resourceId: string; permissionId: string }) =>
      api(`/api-resources/${resourceId}/permissions/${permissionId}`, { method: "DELETE" }),
    catalogKeys,
  );

export const useCreateTokenPolicy = () =>
  useApiMutation((values: TokenPolicyInput) => api("/token-policies", { method: "POST", body: values }), catalogKeys);
/** Lists the applications to re-save so Hydra picks up the new lifespans. */
export const useUpdateTokenPolicy = () =>
  useApiMutation(
    ({ id, values }: { id: string; values: TokenPolicyInput }) =>
      api<AffectedApplicationsDto>(`/token-policies/${id}`, { method: "PUT", body: values }),
    catalogKeys,
  );
export const useDeleteTokenPolicy = () => useApiMutation((id: string) => api(`/token-policies/${id}`, { method: "DELETE" }), catalogKeys);
