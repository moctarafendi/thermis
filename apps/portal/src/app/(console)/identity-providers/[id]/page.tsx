import { ProviderDetailView } from "@/components/identity-providers/provider-views";

export const instant = false;
export const metadata = { title: "Identity provider" };

export default function Page() {
  return <ProviderDetailView />;
}
