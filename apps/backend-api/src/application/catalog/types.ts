// Validated request bodies of the catalog endpoints (output of the shared zod schemas).
import type { apiResourceInputSchema, permissionInputSchema, scopeInputSchema, tokenPolicyInputSchema } from "@thermis/shared";
import type { z } from "zod";

export type ScopeData = z.output<typeof scopeInputSchema>;
export type ApiResourceData = z.output<typeof apiResourceInputSchema>;
export type PermissionData = z.output<typeof permissionInputSchema>;
export type TokenPolicyData = z.output<typeof tokenPolicyInputSchema>;
