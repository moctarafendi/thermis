import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationInput } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk } from "@/lib/queries";
import { useDeleteApplication, useUpdateApplication } from "./applications";
import { useResetLocalAccountMfa } from "./administrators";
import { useCreateScope } from "./catalog";
import { useTestProvider, useUpdateProvider } from "./identity-providers";
import { useRotateSigningKey, useRevokeSessions } from "./security";

vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), api: vi.fn() }));
const apiMock = vi.mocked(api);

/** Runs `hook` inside a QueryClient and records every key it invalidates. */
function setup<T>(hook: () => T) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const invalidated: unknown[] = [];
  vi.spyOn(qc, "invalidateQueries").mockImplementation(async (filters) => void invalidated.push(filters?.queryKey));
  const { result } = renderHook(hook, { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
  return { result, invalidated };
}

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockResolvedValue({});
});

describe("application mutations", () => {
  it("saves with the version and refreshes the detail, its history and activity, the list and the dashboard", async () => {
    const { result, invalidated } = setup(() => useUpdateApplication("a1"));
    const values = { general: { name: "App" } } as ApplicationInput;
    await act(() => result.current.mutateAsync({ values, version: 3 }));
    expect(apiMock).toHaveBeenCalledWith("/applications/a1", { method: "PUT", body: { ...values, version: 3 } });
    expect(invalidated).toEqual([qk.application("a1"), qk.applicationsAll, qk.appHistory("a1"), qk.appActivity("a1"), qk.dashboard]);
  });

  it("refreshes the list and the dashboard after a delete", async () => {
    const { result, invalidated } = setup(() => useDeleteApplication("a1"));
    await act(() => result.current.mutateAsync());
    expect(apiMock).toHaveBeenCalledWith("/applications/a1", { method: "DELETE" });
    expect(invalidated).toEqual([qk.applicationsAll, qk.dashboard]);
  });

  it("refreshes nothing when the request fails", async () => {
    apiMock.mockRejectedValue(new Error("boom"));
    const { result, invalidated } = setup(() => useDeleteApplication("a1"));
    await act(() => expect(result.current.mutateAsync()).rejects.toThrow("boom"));
    expect(invalidated).toEqual([]);
  });
});

describe("identity provider mutations", () => {
  it("refreshes the provider, the list, the history and the dashboard after a save", async () => {
    const { result, invalidated } = setup(() => useUpdateProvider("p1"));
    await act(() => result.current.mutateAsync({ version: 2, provider: {} as never }));
    expect(apiMock).toHaveBeenCalledWith("/identity-providers/p1", { method: "PUT", body: { version: 2, provider: {} } });
    expect(invalidated).toEqual([qk.provider("p1"), qk.providers, qk.providerHistory("p1"), qk.dashboard]);
  });

  it("returns the health result of a connection test", async () => {
    apiMock.mockResolvedValue({ status: "HEALTHY" });
    const { result } = setup(() => useTestProvider("p1"));
    let res: unknown;
    await act(async () => void (res = await result.current.mutateAsync()));
    expect(apiMock).toHaveBeenCalledWith("/identity-providers/p1/test", { method: "POST" });
    expect(res).toEqual({ status: "HEALTHY" });
  });
});

describe("catalog mutations", () => {
  it("refreshes scopes, API resources and token policies (they reference each other)", async () => {
    const { result, invalidated } = setup(() => useCreateScope());
    await act(() => result.current.mutateAsync({ name: "orders.read" } as never));
    expect(apiMock).toHaveBeenCalledWith("/scopes", { method: "POST", body: { name: "orders.read" } });
    expect(invalidated).toEqual([qk.scopes, qk.resources, qk.policies]);
  });
});

describe("security mutations", () => {
  it("refreshes the signing keys after a rotation", async () => {
    const { result, invalidated } = setup(() => useRotateSigningKey());
    await act(() => result.current.mutateAsync("hydra.openid.id-token"));
    expect(apiMock).toHaveBeenCalledWith("/security/keys/rotate", { method: "POST", body: { set: "hydra.openid.id-token", alg: "RS256" } });
    expect(invalidated).toEqual([qk.keys]);
  });

  it("revokes a subject's sessions for one client", async () => {
    const { result } = setup(() => useRevokeSessions());
    await act(() => result.current.mutateAsync({ subject: "s1", clientId: "c1", revokeLoginSessions: false }));
    expect(apiMock).toHaveBeenCalledWith("/security/sessions/revoke", {
      method: "POST",
      body: { subject: "s1", clientId: "c1", revokeLoginSessions: false },
    });
  });
});

describe("administrator mutations", () => {
  it("resets the two-step verification of a local account and refreshes the list", async () => {
    const { result, invalidated } = setup(() => useResetLocalAccountMfa());
    await act(() => result.current.mutateAsync("acc-1"));
    expect(apiMock).toHaveBeenCalledWith("/administrators/local-accounts/acc-1/reset-mfa", { method: "POST" });
    expect(invalidated).toEqual([qk.localAccounts]);
  });
});
