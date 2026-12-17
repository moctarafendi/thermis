"use client"; // Error boundaries must be Client Components.

import { ErrorPanel } from "@/components/common/error-panel";
import "./globals.css";

/**
 * Last resort: the root layout itself failed (Providers: React Query, theme, toaster). It replaces the
 * whole document, so it brings its own <html> and <body> and the global styles; the theme provider is
 * gone with the root layout, so this page is always light.
 */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full bg-background p-6">
        <title>Error · Thermis</title>
        <ErrorPanel error={error} retry={retry} />
      </body>
    </html>
  );
}
