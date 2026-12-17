// Signing keys, token introspection and end-user sessions.
import type { IdentityDto, SubjectSessionsDto } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

/** Hydra creates a new RS256 key in the set and signs with it from now on. */
export const useRotateSigningKey = () =>
  useApiMutation((set: string) => api("/security/keys/rotate", { method: "POST", body: { set, alg: "RS256" } }), [qk.keys]);

/** RFC 7662 answer of Hydra; nothing is cached. */
export const useIntrospectToken = () =>
  useApiMutation((token: string) => api<Record<string, unknown>>("/security/introspect", { method: "POST", body: { token } }));

/** Without clientId: every client of the subject. The sessions view reloads itself afterwards. */
export const useRevokeSessions = () =>
  useApiMutation((body: { subject: string; clientId?: string | null; revokeLoginSessions: boolean }) =>
    api("/security/sessions/revoke", { method: "POST", body }),
  );

// The sessions view looks users up on demand (search button, row click), not as cached queries.
export const searchIdentities = (q: string) => api<IdentityDto[]>(`/security/identities?q=${encodeURIComponent(q)}`);
export const fetchSubjectSessions = (subject: string) =>
  api<SubjectSessionsDto>(`/security/sessions?subject=${encodeURIComponent(subject)}`);
