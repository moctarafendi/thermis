"use client";

import { useSearchParams } from "next/navigation";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const ERRORS: Record<string, string> = {
  not_authorized: "Your account is not an active Thermis administrator. Ask a Super Administrator to invite you.",
  access_denied: "Sign-in was cancelled.",
  expired: "The sign-in attempt expired. Please try again.",
  login_failed: "Sign-in could not be completed. Please try again.",
};

export function LoginCard() {
  const params = useSearchParams();
  const error = params.get("error");
  const returnTo = params.get("returnTo") ?? "/";
  const safeReturn = returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : "/";
  return (
    <Card className="w-full max-w-sm">
      <CardHeader className="items-center text-center">
        <span className="mx-auto mb-2 grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
          <ShieldCheck className="size-5" aria-hidden />
        </span>
        <CardTitle className="text-xl">Thermis</CardTitle>
        <CardDescription>Identity Management Platform</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {error && (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertDescription>{ERRORS[error] ?? ERRORS.login_failed}</AlertDescription>
          </Alert>
        )}
        <Button asChild size="lg">
          <a href={`/api/auth/login?returnTo=${encodeURIComponent(safeReturn)}`}>Sign in with single sign-on</a>
        </Button>
        <p className="text-center text-xs text-muted-foreground">
          Administrators authenticate through the same identity platform they manage.
        </p>
      </CardContent>
    </Card>
  );
}
