"use client"; // Error boundaries must be Client Components.

import { ErrorPanel } from "@/components/common/error-panel";

/** Shown instead of a console page that failed to render; the navigation around it stays usable. */
export default function ConsoleError({ error, retry }: { error: unknown; retry: () => void }) {
  return <ErrorPanel error={error} retry={retry} />;
}
