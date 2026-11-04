import { Suspense } from "react";
import { LoginCard } from "./login-card";

export const metadata = { title: "Sign in" };

export default function LoginPage() {
  return (
    <main className="grid min-h-screen place-items-center bg-muted/30 px-4">
      <Suspense>
        <LoginCard />
      </Suspense>
    </main>
  );
}
