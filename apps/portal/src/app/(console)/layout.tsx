import type { ReactNode } from "react";
import { ConsoleFrame } from "@/components/layout/console-frame";

/**
 * The console is rendered client-side behind the administrator session check (all data
 * comes from the management API with the HttpOnly session cookie), so navigations into it
 * are allowed to block on that check.
 */
export const instant = false;

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return <ConsoleFrame>{children}</ConsoleFrame>;
}
