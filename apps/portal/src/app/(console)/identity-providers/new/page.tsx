import { NewProvider } from "@/components/identity-providers/provider-views";

export const instant = false;
export const metadata = { title: "Add identity provider" };

export default function Page() {
  return <NewProvider />;
}
