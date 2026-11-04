import { ProviderList } from "@/components/identity-providers/provider-views";

export const instant = false;
export const metadata = { title: "Identity providers" };

export default function Page() {
  return <ProviderList />;
}
