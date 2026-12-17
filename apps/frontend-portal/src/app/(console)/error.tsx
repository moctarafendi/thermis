"use client"; // Error boundaries must be Client Components.

import { useEffect } from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";

/**
 * Shown instead of a console page that failed to render; the navigation around it stays usable.
 * A Server Component error arrives with a `digest` (also in the portal's error log line, see
 * instrumentation.ts); an API error shows its request ID through errorMessage.
 */
export default function ConsoleError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error ? String(error.digest) : undefined;
  return (
    <Alert variant="destructive" className="mx-auto max-w-2xl">
      <AlertTriangle className="size-4" />
      <AlertTitle>
        <h2>Something went wrong</h2>
      </AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-3">
        <p>{errorMessage(error)}</p>
        {digest && (
          <p className="text-xs">
            Error ID <span className="font-mono">{digest}</span>: quote it when reporting the problem.
          </p>
        )}
        <Button size="sm" variant="outline" onClick={() => retry()}>
          <RotateCw className="size-4" /> Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
