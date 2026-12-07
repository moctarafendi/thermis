// Token, signing-key and session operations (≈ Thermis.Domain/Security). Everything here maps 1:1
// to a native Hydra Admin API capability; Thermis adds RBAC, auditing and private-key filtering.

/** Hydra's signing key sets shown and rotated by the portal. */
export const KEY_SETS = ["hydra.openid.id-token", "hydra.jwt.access-token"] as const;

/** Hydra subjects issued by Thermis are FederatedIdentity ids (UUIDs); other subjects have no profile here. */
export function looksLikeSubjectId(value: string): boolean {
  return /^[0-9a-f-]{36}$/i.test(value);
}

/** A user known to Thermis through an upstream (or the local) identity provider. */
export interface FederatedIdentityView {
  /** == the Hydra subject. */
  id: string;
  email: string | null;
  displayName: string | null;
  lastLoginAt: Date | null;
  provider: { name: string; type: string };
}
