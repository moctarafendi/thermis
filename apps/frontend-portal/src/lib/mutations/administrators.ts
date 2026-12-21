// Changes to portal administrators and to the built-in local identity accounts.
import type { RoleKey, administratorInputSchema, localAccountInputSchema } from "@thermis/shared";
import type { z } from "zod";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

export type AdministratorInvite = z.input<typeof administratorInputSchema>;
export type LocalAccountInput = z.input<typeof localAccountInputSchema>;

export const useInviteAdministrator = () =>
  useApiMutation((values: AdministratorInvite) => api("/administrators", { method: "POST", body: values }), [qk.admins]);
export const useUpdateAdministrator = () =>
  useApiMutation(
    ({ id, change }: { id: string; change: { roles?: RoleKey[]; status?: "ACTIVE" | "SUSPENDED" } }) =>
      api(`/administrators/${id}`, { method: "PUT", body: change }),
    [qk.admins],
  );
export const useDeleteAdministrator = () => useApiMutation((id: string) => api(`/administrators/${id}`, { method: "DELETE" }), [qk.admins]);

export const useCreateLocalAccount = () =>
  useApiMutation(
    (values: LocalAccountInput) => api("/administrators/local-accounts", { method: "POST", body: values }),
    [qk.localAccounts],
  );
export const useResetLocalPassword = () =>
  useApiMutation(
    ({ id, password }: { id: string; password: string }) =>
      api(`/administrators/local-accounts/${id}/reset-password`, { method: "POST", body: { password } }),
    [qk.localAccounts],
  );
export const useSetLocalAccountStatus = () =>
  useApiMutation(
    ({ id, status }: { id: string; status: "ACTIVE" | "DISABLED" }) =>
      api(`/administrators/local-accounts/${id}/status`, { method: "POST", body: { status } }),
    [qk.localAccounts],
  );
export const useResetLocalAccountMfa = () =>
  useApiMutation((id: string) => api(`/administrators/local-accounts/${id}/reset-mfa`, { method: "POST" }), [qk.localAccounts]);
