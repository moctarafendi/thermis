"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type {
  AdministratorDto,
  ApiResourceDto,
  ApplicationActivityDto,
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
  LocalAccountDto,
  OidcEndpoints,
  Paginated,
  ProviderHealthResult,
  RoleDto,
  ScopeDto,
  SignInEventsDto,
  SigningKeysDto,
  TokenPolicyDto,
  TokenUsageDto,
} from "@thermis/shared";
import { api } from "./api";

/**
 * Every query key of the portal. Components and the mutation hooks in lib/mutations use these,
 * never literal arrays, so a renamed key cannot leave a stale cache behind.
 * Keys are prefixes: invalidating `dashboard` also refreshes the sign-ins and token pages.
 */
export const qk = {
  me: ["me"] as const,
  dashboard: ["dashboard"] as const,
  /** Every page of the application list. */
  applicationsAll: ["applications"] as const,
  applications: (params: Record<string, unknown>) => ["applications", params] as const,
  application: (id: string) => ["application", id] as const,
  appHistory: (id: string) => ["application", id, "history"] as const,
  appActivity: (id: string) => ["application", id, "activity"] as const,
  endpoints: ["endpoints"] as const,
  providers: ["identity-providers"] as const,
  provider: (id: string) => ["identity-provider", id] as const,
  providerHistory: (id: string) => ["identity-provider", id, "history"] as const,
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
export const useDashboard = () =>
  useQuery({ queryKey: qk.dashboard, queryFn: () => api<DashboardDto>("/dashboard"), refetchInterval: 30_000 });

export const useSignIns = (params: Record<string, unknown>) =>
  useQuery({
    queryKey: qk.signIns(params),
    queryFn: () => api<SignInEventsDto>(`/dashboard/sign-ins${qs(params)}`),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
export const useTokenUsage = (params: Record<string, unknown>) =>
  useQuery({
    queryKey: qk.tokenUsage(params),
    queryFn: () => api<TokenUsageDto>(`/dashboard/tokens${qs(params)}`),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });

export const useApplications = (params: Record<string, unknown>) =>
  useQuery({
    queryKey: qk.applications(params),
    queryFn: () => api<Paginated<ApplicationSummary>>(`/applications${qs(params)}`),
    placeholderData: keepPreviousData,
  });
export const useApplication = (id: string) =>
  useQuery({ queryKey: qk.application(id), queryFn: () => api<ApplicationDetail>(`/applications/${id}`) });
export const useApplicationHistory = (id: string) =>
  useQuery({ queryKey: qk.appHistory(id), queryFn: () => api<ConfigHistoryDto[]>(`/applications/${id}/history`) });
export const useApplicationActivity = (id: string) =>
  useQuery({
    queryKey: qk.appActivity(id),
    queryFn: () => api<ApplicationActivityDto>(`/applications/${id}/activity`),
  });
export const useEndpoints = () =>
  useQuery({ queryKey: qk.endpoints, queryFn: () => api<OidcEndpoints>("/applications/endpoints"), staleTime: 5 * 60_000 });

export const useProviders = () =>
  useQuery({ queryKey: qk.providers, queryFn: () => api<IdentityProviderSummary[]>("/identity-providers") });
export const useProvider = (id: string) =>
  useQuery({ queryKey: qk.provider(id), queryFn: () => api<IdentityProviderDetail>(`/identity-providers/${id}`) });
export const useProviderHistory = (id: string) =>
  useQuery({ queryKey: qk.providerHistory(id), queryFn: () => api<ConfigHistoryDto[]>(`/identity-providers/${id}/history`) });

export const useEmailDomains = () => useQuery({ queryKey: qk.emailDomains, queryFn: () => api<EmailDomainDto[]>("/email-domains") });

export const useScopes = () => useQuery({ queryKey: qk.scopes, queryFn: () => api<ScopeDto[]>("/scopes") });
export const useApiResources = () => useQuery({ queryKey: qk.resources, queryFn: () => api<ApiResourceDto[]>("/api-resources") });
export const useTokenPolicies = () => useQuery({ queryKey: qk.policies, queryFn: () => api<TokenPolicyDto[]>("/token-policies") });

export const useAuditLogs = (params: Record<string, unknown>) =>
  useQuery({
    queryKey: qk.audit(params),
    queryFn: () => api<Paginated<AuditLogDto>>(`/audit-logs${qs(params)}`),
    placeholderData: keepPreviousData,
  });
export const useAuditActions = () => useQuery({ queryKey: qk.auditActions, queryFn: () => api<string[]>("/audit-logs/actions") });

export const useAdministrators = () => useQuery({ queryKey: qk.admins, queryFn: () => api<AdministratorDto[]>("/administrators") });
export const useRoles = () => useQuery({ queryKey: qk.roles, queryFn: () => api<RoleDto[]>("/administrators/roles"), staleTime: Infinity });
export const useLocalAccounts = () =>
  useQuery({ queryKey: qk.localAccounts, queryFn: () => api<LocalAccountDto[]>("/administrators/local-accounts") });

export const useKeys = () => useQuery({ queryKey: qk.keys, queryFn: () => api<SigningKeysDto>("/security/keys") });

/**
 * A mutation that refreshes the given queries once it succeeds. `mutateAsync` resolves only after
 * the refetch, so a component can toast or navigate knowing the cache is up to date. Nothing is
 * refreshed when the request fails. The domain hooks live in lib/mutations.
 */
export function useApiMutation<TVars = void, TResult = unknown>(
  fn: (vars: TVars) => Promise<TResult>,
  invalidate: readonly QueryKey[] = [],
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await Promise.all(invalidate.map((queryKey) => qc.invalidateQueries({ queryKey })));
    },
  });
}

export type { IssuedCredentials, ProviderHealthResult };
