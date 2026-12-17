// Administrator session.
import type { LogoutDto } from "@thermis/shared";
import { api } from "@/lib/api";
import { useApiMutation } from "@/lib/queries";

/** Ends the portal session; the answer says where to end the Hydra (SSO) session. */
export const useLogout = () => useApiMutation(() => api<LogoutDto>("/auth/logout", { method: "POST" }));
