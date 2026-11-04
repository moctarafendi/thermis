import { ApplicationWizard } from "@/components/applications/application-wizard";

export const instant = false;
export const metadata = { title: "Register application" };

export default function Page() {
  return <ApplicationWizard />;
}
