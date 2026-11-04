import { Suspense } from "react";
import { ApplicationList } from "@/components/applications/application-list";

export const instant = false;
export const metadata = { title: "Applications" };

export default function Page() {
  return (
    <Suspense>
      <ApplicationList />
    </Suspense>
  );
}
