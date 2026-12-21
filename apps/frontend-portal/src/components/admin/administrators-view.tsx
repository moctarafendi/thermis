"use client";

import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { KeySquare, Lock, ShieldOff, Plus, Trash2, UserCog } from "lucide-react";
import { toast } from "sonner";
import { administratorInputSchema, localAccountInputSchema, ROLE_DEFINITIONS, type AdministratorDto, type RoleKey } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field, errAt } from "@/components/common/form";
import { ErrorState, LoadingRows, PageHeader, StatusBadge } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage } from "@/lib/api";
import {
  useCreateLocalAccount,
  useDeleteAdministrator,
  useInviteAdministrator,
  useResetLocalAccountMfa,
  useResetLocalPassword,
  useSetLocalAccountStatus,
  useUpdateAdministrator,
  type AdministratorInvite,
  type LocalAccountInput,
} from "@/lib/mutations/administrators";
import { formatDate, relativeTime } from "@/lib/format";
import { useAdministrators, useLocalAccounts } from "@/lib/queries";

const ROLE_KEYS = Object.keys(ROLE_DEFINITIONS) as RoleKey[];

function RolePicker({ value, onChange }: { value: RoleKey[]; onChange: (v: RoleKey[]) => void }) {
  return (
    <div className="grid gap-2">
      {ROLE_KEYS.map((k) => (
        <Label key={k} className="flex items-start gap-2 rounded-md border p-3 font-normal">
          <Checkbox
            checked={value.includes(k)}
            onCheckedChange={(c) => onChange(c ? [...value, k] : value.filter((x) => x !== k))}
            className="mt-0.5"
          />
          <span>
            <span className="block font-medium">{ROLE_DEFINITIONS[k].name}</span>
            <span className="block text-xs text-muted-foreground">{ROLE_DEFINITIONS[k].description}</span>
          </span>
        </Label>
      ))}
    </div>
  );
}

function InviteDialog() {
  const invite = useInviteAdministrator();
  const [open, setOpen] = useState(false);
  const form = useForm<AdministratorInvite>({
    resolver: zodResolver(administratorInputSchema) as never,
    defaultValues: { email: "", displayName: "", roles: ["AUDITOR"] },
  });
  const e = (p: string) => errAt(form.formState.errors, p);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) form.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button>
          <Plus className="size-4" /> Invite administrator
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Invite administrator</DialogTitle>
          <DialogDescription>
            The invitation is linked on first sign-in with a verified e-mail address from any identity provider assigned to the Thermis
            Admin Portal.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          noValidate
          onSubmit={form.handleSubmit(async (v) => {
            try {
              await invite.mutateAsync(v);
              toast.success("Administrator invited");
              setOpen(false);
              form.reset();
            } catch (err) {
              toast.error(errorMessage(err));
            }
          })}
        >
          <Field label="E-mail" htmlFor="aemail" required error={e("email")}>
            <Input id="aemail" type="email" {...form.register("email")} />
          </Field>
          <Field label="Display name" htmlFor="aname" required error={e("displayName")}>
            <Input id="aname" {...form.register("displayName")} />
          </Field>
          <Controller
            control={form.control}
            name="roles"
            render={({ field }) => (
              <Field label="Roles" error={e("roles")}>
                <RolePicker value={field.value as RoleKey[]} onChange={field.onChange} />
              </Field>
            )}
          />
          <DialogFooter>
            <Button type="submit" disabled={form.formState.isSubmitting}>
              Send invitation
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditRoles({ admin }: { admin: AdministratorDto }) {
  const update = useUpdateAdministrator();
  const [open, setOpen] = useState(false);
  const [roles, setRoles] = useState<RoleKey[]>(admin.roles);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setRoles(admin.roles as RoleKey[]);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`Edit roles of ${admin.email}`}>
          <UserCog className="size-4" />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Roles for {admin.displayName}</DialogTitle>
        </DialogHeader>
        <RolePicker value={roles} onChange={setRoles} />
        <DialogFooter>
          <Button
            disabled={roles.length === 0}
            onClick={async () => {
              try {
                await update.mutateAsync({ id: admin.id, change: { roles } });
                toast.success("Roles updated");
                setOpen(false);
              } catch (err) {
                toast.error(errorMessage(err));
              }
            }}
          >
            Save roles
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AdminsTab() {
  const q = useAdministrators();
  const update = useUpdateAdministrator();
  const remove = useDeleteAdministrator();
  const { admin: me, can } = useAuth();
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  return (
    <div className="grid gap-4">
      <div className="flex justify-end">
        <Can perm="administrators:manage">
          <InviteDialog />
        </Can>
      </div>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Administrator</TableHead>
              <TableHead>Roles</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="hidden md:table-cell">Last sign-in</TableHead>
              <TableHead className="w-32" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.data.map((a) => (
              <TableRow key={a.id}>
                <TableCell>
                  <div className="font-medium">
                    {a.displayName}{" "}
                    {a.id === me.id && (
                      <Badge variant="secondary" className="ml-1 font-normal">
                        You
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">{a.email}</div>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {a.roles.map((r) => (
                      <Badge key={r} variant="outline" className="font-normal">
                        {ROLE_DEFINITIONS[r as RoleKey]?.name ?? r}
                      </Badge>
                    ))}
                  </div>
                </TableCell>
                <TableCell>
                  <StatusBadge status={a.status} />
                </TableCell>
                <TableCell className="hidden text-sm md:table-cell">{a.lastLoginAt ? relativeTime(a.lastLoginAt) : "never"}</TableCell>
                <TableCell>
                  {can("administrators:manage") && a.id !== me.id && (
                    <div className="flex justify-end gap-1">
                      <EditRoles admin={a} />
                      {a.status === "ACTIVE" ? (
                        <ConfirmAction
                          trigger={
                            <Button variant="ghost" size="sm">
                              Suspend
                            </Button>
                          }
                          title={`Suspend ${a.email}?`}
                          description="All of their portal sessions end immediately."
                          confirmLabel="Suspend"
                          onConfirm={() =>
                            act(() => update.mutateAsync({ id: a.id, change: { status: "SUSPENDED" } }), "Administrator suspended")
                          }
                        />
                      ) : a.status === "SUSPENDED" ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            act(() => update.mutateAsync({ id: a.id, change: { status: "ACTIVE" } }), "Administrator reactivated")
                          }
                        >
                          Reactivate
                        </Button>
                      ) : null}
                      <ConfirmAction
                        trigger={
                          <Button variant="ghost" size="icon" aria-label={`Remove ${a.email}`}>
                            <Trash2 className="size-4" />
                          </Button>
                        }
                        title={`Remove ${a.email}?`}
                        description="They lose all access to Thermis."
                        confirmLabel="Remove"
                        onConfirm={() => act(() => remove.mutateAsync(a.id), "Administrator removed")}
                      />
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function LocalAccountsTab() {
  const q = useLocalAccounts();
  const createAccount = useCreateLocalAccount();
  const resetPassword = useResetLocalPassword();
  const resetMfa = useResetLocalAccountMfa();
  const setStatus = useSetLocalAccountStatus();
  const { can } = useAuth();
  const [open, setOpen] = useState(false);
  const form = useForm<LocalAccountInput>({
    resolver: zodResolver(localAccountInputSchema) as never,
    defaultValues: { email: "", displayName: "", password: "" },
  });
  const e = (p: string) => errAt(form.formState.errors, p);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">
          Accounts for the built-in Local Identity provider (scrypt-hashed passwords, lockout after 5 failures). Intended for bootstrap and
          break-glass access.
        </p>
        {can("identity-providers:write") && (
          <Dialog
            open={open}
            onOpenChange={(o) => {
              setOpen(o);
              if (!o) form.reset();
            }}
          >
            <DialogTrigger asChild>
              <Button>
                <Plus className="size-4" /> New account
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>New local account</DialogTitle>
              </DialogHeader>
              <form
                className="grid gap-4"
                noValidate
                onSubmit={form.handleSubmit((v) =>
                  act(async () => {
                    await createAccount.mutateAsync(v);
                    setOpen(false);
                    form.reset();
                  }, "Account created"),
                )}
              >
                <Field label="E-mail" htmlFor="lemail" required error={e("email")}>
                  <Input id="lemail" type="email" autoComplete="off" {...form.register("email")} />
                </Field>
                <Field label="Display name" htmlFor="lname" required error={e("displayName")}>
                  <Input id="lname" {...form.register("displayName")} />
                </Field>
                <Field
                  label="Initial password"
                  htmlFor="lpw"
                  required
                  error={e("password")}
                  hint="At least 14 characters with upper- and lower-case letters and digits."
                >
                  <Input id="lpw" type="password" autoComplete="new-password" {...form.register("password")} />
                </Field>
                <p className="text-sm text-muted-foreground">The account must set up an authenticator app at its first sign-in.</p>
                <DialogFooter>
                  <Button type="submit" disabled={form.formState.isSubmitting}>
                    Create account
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        )}
      </div>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>MFA</TableHead>
              <TableHead className="hidden md:table-cell">Password changed</TableHead>
              <TableHead className="w-32" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.data.map((a) => (
              <TableRow key={a.id}>
                <TableCell>
                  <div className="font-medium">{a.displayName}</div>
                  <div className="text-xs text-muted-foreground">{a.email}</div>
                </TableCell>
                <TableCell className="flex items-center gap-2">
                  {a.locked ? (
                    <>
                      <Lock className="size-4 text-amber-600" />
                      <StatusBadge status="DEGRADED" label="Locked" />
                    </>
                  ) : (
                    <StatusBadge status={a.status} />
                  )}
                </TableCell>
                <TableCell className="text-sm">{a.mfa === "ACTIVE" ? "Active" : "Not enrolled"}</TableCell>
                <TableCell className="hidden text-sm md:table-cell">{formatDate(a.passwordChangedAt)}</TableCell>
                <TableCell>
                  {can("identity-providers:write") && (
                    <div className="flex justify-end gap-1">
                      <ConfirmAction
                        destructive={false}
                        trigger={
                          <Button variant="ghost" size="icon" aria-label={`Reset password of ${a.email}`}>
                            <KeySquare className="size-4" />
                          </Button>
                        }
                        title={`Reset password for ${a.email}?`}
                        description="A strong random password is generated and shown once. The account is unlocked."
                        confirmLabel="Generate password"
                        onConfirm={async () => {
                          const bytes = crypto.getRandomValues(new Uint8Array(18));
                          const pw = `${btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, "")}Aa1`;
                          await act(() => resetPassword.mutateAsync({ id: a.id, password: pw }), "Password reset");
                          window.prompt("New password (copy it now, it is not shown again):", pw);
                        }}
                      />
                      {a.mfa === "ACTIVE" && (
                        <ConfirmAction
                          destructive={false}
                          trigger={
                            <Button variant="ghost" size="icon" aria-label={`Reset MFA of ${a.email}`}>
                              <ShieldOff className="size-4" />
                            </Button>
                          }
                          title={`Reset MFA for ${a.email}?`}
                          description="The account must set up an authenticator app at its next sign-in. Its current sessions are signed out."
                          confirmLabel="Reset MFA"
                          onConfirm={() => act(() => resetMfa.mutateAsync(a.id), "Two-step verification reset")}
                        />
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          act(
                            () => setStatus.mutateAsync({ id: a.id, status: a.status === "ACTIVE" ? "DISABLED" : "ACTIVE" }),
                            a.status === "ACTIVE" ? "Account disabled" : "Account enabled",
                          )
                        }
                      >
                        {a.status === "ACTIVE" ? "Disable" : "Enable"}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

export function AdministratorsView() {
  return (
    <>
      <PageHeader title="Administrators" description="Role-based access control for the Thermis portal and API." />
      <Tabs defaultValue="admins">
        <TabsList>
          <TabsTrigger value="admins">Administrators</TabsTrigger>
          <TabsTrigger value="local">Local accounts</TabsTrigger>
          <TabsTrigger value="roles">Roles</TabsTrigger>
        </TabsList>
        <TabsContent value="admins" className="mt-6">
          <AdminsTab />
        </TabsContent>
        <TabsContent value="local" className="mt-6">
          <LocalAccountsTab />
        </TabsContent>
        <TabsContent value="roles" className="mt-6 grid gap-4 md:grid-cols-2">
          {ROLE_KEYS.map((k) => (
            <section key={k} className="rounded-lg border bg-card p-5">
              <h3 className="font-medium">{ROLE_DEFINITIONS[k].name}</h3>
              <p className="mb-3 text-sm text-muted-foreground">{ROLE_DEFINITIONS[k].description}</p>
              <div className="flex flex-wrap gap-1">
                {ROLE_DEFINITIONS[k].permissions.map((p) => (
                  <Badge key={p} variant="secondary" className="font-mono font-normal">
                    {p}
                  </Badge>
                ))}
              </div>
            </section>
          ))}
        </TabsContent>
      </Tabs>
    </>
  );
}
