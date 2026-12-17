// Changes to applications. Each hook knows its endpoint and which cached queries it makes stale.
import type { ApplicationDetail, ApplicationInput, IssuedCredentials, RotatedSecretDto } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

/** Everything that shows an application: its detail, history and activity, the list and the dashboard counts. */
const applicationKeys = (id: string) => [qk.application(id), qk.applicationsAll, qk.appHistory(id), qk.appActivity(id), qk.dashboard];

export const useCreateApplication = () =>
  useApiMutation(
    (values: ApplicationInput) => api<IssuedCredentials>("/applications", { method: "POST", body: values }),
    [qk.applicationsAll, qk.dashboard],
  );

/** Answers with new credentials instead of the application when the save issued a client secret. */
export const useUpdateApplication = (id: string) =>
  useApiMutation(
    ({ values, version }: { values: ApplicationInput; version: number }) =>
      api<ApplicationDetail | IssuedCredentials>(`/applications/${id}`, { method: "PUT", body: { ...values, version } }),
    applicationKeys(id),
  );

export const useDisableApplication = (id: string) =>
  useApiMutation((reason: string) => api(`/applications/${id}/disable`, { method: "POST", body: { reason } }), applicationKeys(id));

export const useEnableApplication = (id: string) =>
  useApiMutation(() => api(`/applications/${id}/enable`, { method: "POST" }), applicationKeys(id));

export const useRotateClientSecret = (id: string) =>
  useApiMutation(() => api<RotatedSecretDto>(`/applications/${id}/rotate-secret`, { method: "POST" }), applicationKeys(id));

export const useUpdateApplicationPermissions = (id: string) =>
  useApiMutation(
    (permissionIds: string[]) => api(`/applications/${id}/permissions`, { method: "PUT", body: { permissionIds } }),
    applicationKeys(id),
  );

/** The detail query is left alone: the page navigates away, and a refetch would only show a 404. */
export const useDeleteApplication = (id: string) =>
  useApiMutation(() => api(`/applications/${id}`, { method: "DELETE" }), [qk.applicationsAll, qk.dashboard]);
