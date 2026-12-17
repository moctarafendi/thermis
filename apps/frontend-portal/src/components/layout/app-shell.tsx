"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import { useState, type ReactNode } from "react";
import {
  AppWindow,
  FileClock,
  AtSign,
  Fingerprint,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Monitor,
  Moon,
  RefreshCcwDot,
  ScrollText,
  ShieldCheck,
  Sun,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { Permission } from "@thermis/shared";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useLogout } from "@/lib/mutations/auth";
import { leaveApp } from "@/lib/navigation";
import { cn } from "@/lib/utils";
import { useAuth } from "./auth-context";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  perm: Permission;
}

const NAV: { section: string; items: NavItem[] }[] = [
  { section: "Overview", items: [{ href: "/", label: "Dashboard", icon: LayoutDashboard, perm: "dashboard:read" }] },
  {
    section: "Identity",
    items: [
      { href: "/applications", label: "Applications", icon: AppWindow, perm: "applications:read" },
      { href: "/identity-providers", label: "Identity providers", icon: Fingerprint, perm: "identity-providers:read" },
      { href: "/email-domains", label: "E-mail domains", icon: AtSign, perm: "identity-providers:read" },
      { href: "/scopes", label: "Scopes & APIs", icon: ScrollText, perm: "scopes:read" },
      { href: "/security", label: "Tokens & keys", icon: KeyRound, perm: "tokens:read" },
    ],
  },
  {
    section: "Administration",
    items: [
      { href: "/audit", label: "Audit logs", icon: FileClock, perm: "audit:read" },
      { href: "/administrators", label: "Administrators", icon: Users, perm: "administrators:read" },
      { href: "/reconciliation", label: "Reconciliation", icon: RefreshCcwDot, perm: "system:reconcile" },
    ],
  },
];

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const { can } = useAuth();
  return (
    <nav className="flex flex-col gap-6 px-3" aria-label="Main">
      {NAV.map((group) => {
        const items = group.items.filter((i) => can(i.perm));
        if (!items.length) return null;
        return (
          <div key={group.section} className="flex flex-col gap-1">
            <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{group.section}</div>
            {items.map((item) => {
              const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                    active
                      ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                      : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                  )}
                >
                  <item.icon className="size-4 shrink-0" aria-hidden />
                  {item.label}
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 px-6 font-semibold tracking-tight">
      <span className="grid size-7 place-items-center rounded-md bg-primary text-primary-foreground">
        <ShieldCheck className="size-4" aria-hidden />
      </span>
      Thermis
    </Link>
  );
}

function UserMenu() {
  const { admin } = useAuth();
  const { theme, setTheme } = useTheme();
  const logout = useLogout();
  const initials = admin.displayName
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  async function signOut() {
    try {
      const { logoutUrl } = await logout.mutateAsync();
      leaveApp(logoutUrl);
    } catch {
      leaveApp("/login");
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-9 gap-2 px-2" aria-label="Account menu">
          <Avatar className="size-7">
            <AvatarFallback className="text-xs">{initials}</AvatarFallback>
          </Avatar>
          <span className="hidden text-sm sm:inline">{admin.displayName}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="font-normal">
          <div className="text-sm font-medium">{admin.displayName}</div>
          <div className="truncate text-xs text-muted-foreground">{admin.email}</div>
          <div className="mt-1 text-xs text-muted-foreground">{admin.roles.map((r) => r.replace(/_/g, " ").toLowerCase()).join(", ")}</div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Theme</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
              <DropdownMenuRadioItem value="light">
                <Sun className="size-4" /> Light
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="dark">
                <Moon className="size-4" /> Dark
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="system">
                <Monitor className="size-4" /> System
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}>
          <LogOut className="size-4" /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-h-screen w-full">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col gap-6 border-r bg-sidebar py-5 lg:flex">
        <Brand />
        <NavLinks />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b bg-background/95 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/80 lg:px-8">
          <div className="flex items-center gap-2 lg:hidden">
            <Sheet open={open} onOpenChange={setOpen}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Open navigation">
                  <Menu className="size-5" />
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="w-64 gap-6 bg-sidebar p-0 py-5">
                <SheetTitle className="sr-only">Navigation</SheetTitle>
                <Brand />
                <NavLinks onNavigate={() => setOpen(false)} />
              </SheetContent>
            </Sheet>
            <span className="font-semibold">Thermis</span>
          </div>
          <div className="hidden text-sm text-muted-foreground lg:block">Identity Management Platform</div>
          <UserMenu />
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 lg:px-8 lg:py-8">{children}</main>
      </div>
    </div>
  );
}
