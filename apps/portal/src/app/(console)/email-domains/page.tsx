import { EmailDomainsView } from "@/components/email-domains/email-domains-view";

export const instant = false;
export const metadata = { title: "E-mail domains" };

export default function Page() {
  return <EmailDomainsView />;
}
