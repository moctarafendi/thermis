import { CheckCircle2, CircleDashed, TriangleAlert, XCircle } from "lucide-react";
import type { ProviderCheck } from "@thermis/shared";
import { cn } from "@/lib/utils";

const CHECK_ICON = { pass: CheckCircle2, warn: TriangleAlert, fail: XCircle, skip: CircleDashed } as const;
const CHECK_COLOR = {
  pass: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  fail: "text-red-600 dark:text-red-400",
  skip: "text-muted-foreground",
} as const;

/** Results of discovery or of a connection test, one line per check. */
export function CheckList({ checks }: { checks: ProviderCheck[] }) {
  return (
    <ul className="divide-y rounded-lg border">
      {checks.map((c) => {
        const Icon = CHECK_ICON[c.status];
        return (
          <li key={c.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
            <Icon className={cn("mt-0.5 size-4 shrink-0", CHECK_COLOR[c.status])} aria-hidden />
            <div className="min-w-0">
              <div className="font-medium">
                {c.label} <span className="sr-only">: {c.status}</span>
              </div>
              <div className="break-all text-xs text-muted-foreground">{c.detail}</div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
