import type { UseFormReturn } from "react-hook-form";
import type { IdentityProviderInput } from "@thermis/shared";
import { errAt } from "@/components/common/form";

export type ProviderFormApi = UseFormReturn<IdentityProviderInput>;

/** Error message of the field at `path`, for <Field error>. */
export const fieldError = (form: ProviderFormApi, path: string) => errAt(form.formState.errors, path);
