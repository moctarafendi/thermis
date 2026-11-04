import { Suspense } from "react";
import { ApplicationDetailView } from "@/components/applications/application-detail";

export const instant = false;
export const metadata = { title: "Application" };

export default function Page() {
  return (
    <Suspense>
      <ApplicationDetailView />
    </Suspense>
  );
}
