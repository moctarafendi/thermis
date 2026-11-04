"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";
import type { CurrentAdmin, Permission } from "@thermis/shared";
import { setCsrfToken } from "@/lib/api";
import { useMe } from "@/lib/queries";

interface AuthValue {
  admin: CurrentAdmin;
  can: (...perms: Permission[]) => boolean;
}

const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthGate>");
  return ctx;
}

/** Hide UI the current administrator is not allowed to use (the API enforces it anyway). */
export function Can({ perm, children, fallback = null }: { perm: Permission | Permission[]; children: ReactNode; fallback?: ReactNode }) {
  const { can } = useAuth();
  return <>{can(...(Array.isArray(perm) ? perm : [perm])) ? children : fallback}</>;
}

export function AuthGate({ children, loading }: { children: ReactNode; loading: ReactNode }) {
  const me = useMe();
  useEffect(() => {
    if (me.data) setCsrfToken(me.data.csrfToken);
    if (me.isError) {
      window.location.assign(`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    }
  }, [me.data, me.isError]);
  if (!me.data) return <>{loading}</>;
  const perms = new Set(me.data.permissions);
  return (
    <AuthContext.Provider value={{ admin: me.data, can: (...p) => p.every((x) => perms.has(x)) }}>{children}</AuthContext.Provider>
  );
}
