// E-mail domains for home-realm discovery (the Duende `RegisteredDomains` table):
// the login page routes `user@<domain>` to the provider mapped here.
import type { IdentityProviderType } from "@thermis/shared";
import { AppError } from "../../lib/errors.js";

/** `provider` is the target provider, or null when it does not exist. */
export function assertProviderCanOwnDomains(provider: { type: IdentityProviderType } | null): void {
  if (!provider) throw AppError.validation([{ path: "providerId", message: "Identity provider not found" }]);
  if (provider.type === "LOCAL")
    throw AppError.validation([{ path: "providerId", message: "Local accounts do not need a domain mapping" }]);
}

export function domainAlreadyMappedError(domain: string): AppError {
  return AppError.conflict(`Domain '${domain}' is already mapped`);
}
