// Changes to e-mail domain routing.
import type { EmailDomainInput } from "@thermis/shared";
import { api } from "@/lib/api";
import { qk, useApiMutation } from "@/lib/queries";

const keys = [qk.emailDomains];

export const useCreateEmailDomain = () =>
  useApiMutation((values: EmailDomainInput) => api("/email-domains", { method: "POST", body: values }), keys);
export const useUpdateEmailDomain = () =>
  useApiMutation(
    ({ id, values }: { id: string; values: EmailDomainInput }) => api(`/email-domains/${id}`, { method: "PUT", body: values }),
    keys,
  );
export const useDeleteEmailDomain = () => useApiMutation((id: string) => api(`/email-domains/${id}`, { method: "DELETE" }), keys);
