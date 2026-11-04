import { AuditView } from "@/components/admin/audit-view";

export const instant = false;
export const metadata = { title: "Audit logs" };

export default function Page() {
  return <AuditView />;
}
