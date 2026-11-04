"use client";

import type { ReactNode } from "react";
import { ShieldCheck } from "lucide-react";
import { AppShell } from "./app-shell";
import { AuthGate } from "./auth-context";

function Splash() {
  return (
    <div className="grid min-h-screen place-items-center" aria-busy="true">
      <div className="flex items-center gap-2 text-muted-foreground">
        <ShieldCheck className="size-5 animate-pulse" aria-hidden /> Loading Thermis…
      </div>
    </div>
  );
}

export function ConsoleFrame({ children }: { children: ReactNode }) {
  return (
    <AuthGate loading={<Splash />}>
      <AppShell>{children}</AppShell>
    </AuthGate>
  );
}
