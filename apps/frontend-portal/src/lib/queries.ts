"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ApiResourceDto,
  ApplicationDetail,
  ApplicationSummary,
  AuditLogDto,
  ConfigHistoryDto,
  CurrentAdmin,
  DashboardDto,
  EmailDomainDto,
  IdentityProviderDetail,
  IdentityProviderSummary,
  IssuedCredentials,
  OidcEndpoints,
  Paginated,
  ProviderHealthResult,
  ScopeDto,
  SignInEventsDto,
  TokenPolicyDto,
  TokenUsageDto,
} from "@thermis/shared";
import { api } from "./api";

export const qk = {
  me: ["me"] as const,
  dashboard: ["dashboard"] as const,
  applications: (params: Record<string, unknown>) => ["applications", params] as const,
  application: (id: string) => ["application", id] as const,
  appHistory: (id: string) => ["application", id, "history"] as const,
  appActivity: (id: string) => ["application", id, "activity"] as const,
  endpoints: ["endpoints"] as const,
  providers: ["identity-providers"] as const,
  provider: (id: string) => ["identity-provider", id] as const,
  emailDomains: ["email-domains"] as const,
  scopes: ["scopes"] as const,
  resources: ["api-resources"] as const,
  policies: ["token-policies"] as const,
  audit: (params: Record<string, unknown>) => ["audit", params] as const,
  signIns: (params: Record<string, unknown>) => ["dashboard", "sign-ins", params] as const,
  tokenUsage: (params: Record<string, unknown>) => ["dashboard", "tokens", params] as const,
  auditActions: ["audit-actions"] as const,
  admins: ["administrators"] as const,
  roles: ["roles"] as const,
  localAccounts: ["local-accounts"] as const,
  keys: ["keys"] as const,
};

const qs = (params: Record<string, unknown>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && v !== null) s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
};

export const useMe = () => useQuery({ queryKey: qk.me, queryFn: () => api<CurrentAdmin>("/auth/me"), retry: false, staleTime: 60_000 });
export const useDashboard = () => useQuery({ queryKey: qk.dashboard, queryFn: () => api<DashboardDto>("/dashboard"), refetchInterval: 30_000 });

export const useSignIns = (params: Record<string, unknown>) =>
  useQuery({ queryKey: qk.signIns(params), queryFn: () => api<SignInEventsDto>(`/dashboard/sign-ins${qs(params)}`), placeholderData: keepPreviousData, refetchInterval: 30_000 });
export const useTokenUsage = (params: Record<string, unknown>) =>
  useQuery({ queryKey: qk.tokenUsage(params), queryFn: () => api<TokenUsageDto>(`/dashboard/tokens${qs(params)}`), placeholderData: keepPreviousData, refetchInterval: 30_000 });

export const useApplications = (params: Record<string, unknown>) =>
  useQuery({ queryKey: qk.applications(params), queryFn: () => api<Paginated<ApplicationSummary>>(`/applications${qs(params)}`), placeholderData: keepPreviousData });
export const useApplication = (id: string) => useQuery({ queryKey: qk.application(id), queryFn: () => api<ApplicationDetail>(`/applications/${id}`) });
export const useApplicationHistory = (id: string) => useQuery({ queryKey: qk.appHistory(id), queryFn: () => api<ConfigHistoryDto[]>(`/applications/${id}/history`) });
export const useApplicationActivity = (id: string) =>
  useQuery({
    queryKey: qk.appActivity(id),
    queryFn: () => api<{ audit: AuditLogDto[]; authentication: { id: string; type: string; subject: string | null; reason: string | null; createdAt: string }[] }>(`/applications/${id}/activity`),
  });
export const useEndpoints = () => useQuery({ queryKey: qk.endpoints, queryFn: () => api<OidcEndpoints>("/applications/endpoints"), staleTime: 5 * 60_000 });

export const useProviders = () => useQuery({ queryKey: qk.providers, queryFn: () => api<IdentityProviderSummary[]>("/identity-providers") });
export const useProvider = (id: string) => useQuery({ queryKey: qk.provider(id), queryFn: () => api<IdentityProviderDetail>(`/identity-providers/${id}`) });

export const useEmailDomains = () => useQuery({ queryKey: qk.emailDomains, queryFn: () => api<EmailDomainDto[]>("/email-domains") });

export const useScopes = () => useQuery({ queryKey: qk.scopes, queryFn: () => api<ScopeDto[]>("/scopes") });
export const useApiResources = () => useQuery({ queryKey: qk.resources, queryFn: () => api<ApiResourceDto[]>("/api-resources") });
export const useTokenPolicies = () => useQuery({ queryKey: qk.policies, queryFn: () => api<TokenPolicyDto[]>("/token-policies") });

export const useAuditLogs = (params: Record<string, unknown>) =>
  useQuery({ queryKey: qk.audit(params), queryFn: () => api<Paginated<AuditLogDto>>(`/audit-logs${qs(params)}`), placeholderData: keepPreviousData });
export const useAuditActions = () => useQuery({ queryKey: qk.auditActions, queryFn: () => api<string[]>("/audit-logs/actions") });

export interface AdminRow { id: string; email: string; displayName: string; status: string; roles: string[]; linked: boolean; lastLoginAt: string | null; createdAt: string }
export interface LocalAccountRow { id: string; email: string; displayName: string; status: string; locked: boolean; failedAttempts: number; createdAt: string; passwordChangedAt: string }
export const useAdministrators = () => useQuery({ queryKey: qk.admins, queryFn: () => api<AdminRow[]>("/administrators") });
export const useRoles = () => useQuery({ queryKey: qk.roles, queryFn: () => api<{ key: string; name: string; description: string; permissions: string[] }[]>("/administrators/roles"), staleTime: Infinity });
export const useLocalAccounts = () => useQuery({ queryKey: qk.localAccounts, queryFn: () => api<LocalAccountRow[]>("/administrators/local-accounts") });

export interface PublicJwk { kid: string; kty: string; alg: string; use: string; crv?: string; n?: string; e?: string; x?: string; y?: string }
export const useKeys = () =>
  useQuery({ queryKey: qk.keys, queryFn: () => api<{ sets: { set: string; keys: PublicJwk[] }[]; published: PublicJwk[]; jwksUri: string }>("/security/keys") });

/** Generic mutation that invalidates the given query keys on success. */
export function useApiMutation<TBody, TResult = unknown>(
  fn: (body: TBody) => Promise<TResult>,
  invalidate: readonly (readonly unknown[])[] = [],
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await Promise.all(invalidate.map((key) => qc.invalidateQueries({ queryKey: key as unknown[] })));
    },
  });
}

export type { IssuedCredentials, ProviderHealthResult };
