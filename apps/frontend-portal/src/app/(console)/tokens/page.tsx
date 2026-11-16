import { TokensView } from "@/components/dashboard/tokens-view";

export const instant = false;
export const metadata = { title: "Tokens issued" };

export default function Page() {
  return <TokensView />;
}
