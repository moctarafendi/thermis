"use client"; // Error boundaries must be Client Components.

import { ErrorPanel } from "@/components/common/error-panel";

/**
 * Catches what app/(console)/error.tsx cannot: the console layout itself (navigation, header, the
 * administrator session check) and the sign-in page. Rendered inside the root layout, so theme and
 * styles still apply.
 */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="p-6">
      <ErrorPanel error={error} retry={retry} />
    </main>
  );
}
