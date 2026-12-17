"use client";

import { useState, type ReactNode } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Lock, Pencil, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  PROFILE_CLAIMS,
  apiResourceInputSchema,
  scopeInputSchema,
  tokenPolicyInputSchema,
  type ApiResourceDto,
  type ApiResourceInput,
  type ScopeDto,
  type ScopeInput,
  type TokenPolicyDto,
  type TokenPolicyInput,
} from "@thermis/shared";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, errorMessage } from "@/lib/api";
import { formatDuration } from "@/lib/format";
import {
  useAddPermission,
  useCreateApiResource,
  useCreateScope,
  useCreateTokenPolicy,
  useDeleteApiResource,
  useDeleteScope,
  useDeleteTokenPolicy,
  useRemovePermission,
  useUpdateApiResource,
  useUpdateScope,
  useUpdateTokenPolicy,
} from "@/lib/mutations/catalog";
import { useApiResources, useScopes, useTokenPolicies } from "@/lib/queries";

function FormDialog({
  trigger,
  title,
  description,
  children,
  open,
  onOpenChange,
}: {
  trigger: ReactNode;
  title: string;
  description?: string;
  children: ReactNode;
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** Runs a catalog mutation (lib/mutations/catalog.ts refreshes the lists) and reports the outcome. */
function useSave() {
  return async (fn: () => Promise<unknown>, ok: string, onDone?: () => void) => {
    try {
      await fn();
      toast.success(ok);
      onDone?.();
    } catch (err) {
      toast.error(errorMessage(err));
      throw err;
    }
  };
}

// ─────────────────────────────── Scopes ───────────────────────────────

function ScopeForm({
  initial,
  onSubmit,
  resources,
}: {
  initial: ScopeInput;
  onSubmit: (v: ScopeInput) => Promise<void>;
  resources: ApiResourceDto[];
}) {
  const form = useForm<ScopeInput>({ resolver: zodResolver(scopeInputSchema) as never, defaultValues: initial });
  const { register, control, formState } = form;
  const e = (p: string) => errAt(formState.errors, p);
  const kind = useWatch({ control, name: "kind" });
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={form.handleSubmit(async (v) => {
        try {
          await onSubmit(v);
        } catch (err) {
          if (err instanceof ApiError) err.details.forEach((d) => form.setError(d.path as never, { message: d.message }));
        }
      })}
    >
      <Field label="Scope name" htmlFor="sname" required error={e("name")} hint="Requested by clients, e.g. customer.read">
        <Input id="sname" className="font-mono text-sm" {...register("name")} />
      </Field>
      <Field label="Display name" htmlFor="sdisp" required error={e("displayName")} hint="Shown on the consent screen">
        <Input id="sdisp" {...register("displayName")} />
      </Field>
      <Field label="Description" htmlFor="sdesc" error={e("description")}>
        <Textarea id="sdesc" rows={2} {...register("description")} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Kind" error={e("kind")}>
          <Controller
            control={control}
            name="kind"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger aria-label="Kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="RESOURCE">API resource scope</SelectItem>
                  <SelectItem value="IDENTITY">Identity scope</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </Field>
        {kind === "RESOURCE" && (
          <Field label="API resource" error={e("apiResourceId")}>
            <Controller
              control={control}
              name="apiResourceId"
              render={({ field }) => (
                <Select value={field.value ?? ""} onValueChange={field.onChange}>
                  <SelectTrigger aria-label="API resource">
                    <SelectValue placeholder="Select resource" />
                  </SelectTrigger>
                  <SelectContent>
                    {resources.map((r) => (
                      <SelectItem key={r.id} value={r.id}>
                        {r.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </Field>
        )}
      </div>
      {kind === "IDENTITY" && (
        <Controller
          control={control}
          name="claims"
          render={({ field }) => (
            <Field label="Claims released in the ID token" error={e("claims")}>
              <div className="grid grid-cols-2 gap-2">
                {PROFILE_CLAIMS.map((c) => (
                  <Label key={c} className="flex items-center gap-2 font-normal">
                    <Checkbox
                      checked={(field.value ?? []).includes(c)}
                      onCheckedChange={(on) =>
                        field.onChange(on ? [...(field.value ?? []), c] : (field.value ?? []).filter((x) => x !== c))
                      }
                    />
                    <span className="font-mono text-xs">{c}</span>
                  </Label>
                ))}
              </div>
            </Field>
          )}
        />
      )}
      <Controller
        control={control}
        name="showInConsent"
        render={({ field }) => (
          <Label className="flex items-center justify-between rounded-lg border p-3 font-normal">
            <span>Show on consent screen</span>
            <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
          </Label>
        )}
      />
      <DialogFooter>
        <Button type="submit" disabled={formState.isSubmitting}>
          Save scope
        </Button>
      </DialogFooter>
    </form>
  );
}

function ScopesTab() {
  const q = useScopes();
  const resources = useApiResources();
  const save = useSave();
  const createScope = useCreateScope();
  const updateScope = useUpdateScope();
  const deleteScope = useDeleteScope();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  const toInput = (s: ScopeDto): ScopeInput => ({
    name: s.name,
    displayName: s.displayName,
    description: s.description,
    kind: s.kind,
    apiResourceId: s.apiResourceId,
    claims: s.claims as ScopeInput["claims"],
    showInConsent: s.showInConsent,
  });
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">
          OAuth scopes describe delegated access a client may request. Each application lists the scopes it is allowed to request.
        </p>
        <Can perm="scopes:write">
          <FormDialog
            open={open === "new"}
            onOpenChange={(o) => setOpen(o ? "new" : null)}
            title="New scope"
            trigger={
              <Button>
                <Plus className="size-4" /> New scope
              </Button>
            }
          >
            <ScopeForm
              resources={resources.data ?? []}
              initial={{
                name: "",
                displayName: "",
                description: "",
                kind: "RESOURCE",
                apiResourceId: null,
                claims: [],
                showInConsent: true,
              }}
              onSubmit={(v) =>
                save(
                  () => createScope.mutateAsync(v),
                  "Scope created",
                  () => setOpen(null),
                )
              }
            />
          </FormDialog>
        </Can>
      </div>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Scope</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead className="hidden md:table-cell">API resource / claims</TableHead>
              <TableHead>Applications</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.data.map((s) => (
              <TableRow key={s.id}>
                <TableCell>
                  <div className="flex items-center gap-2 font-mono text-sm">
                    {s.name}
                    {s.system && <Lock className="size-3 text-muted-foreground" aria-label="Built-in" />}
                  </div>
                  <div className="text-xs text-muted-foreground">{s.displayName}</div>
                </TableCell>
                <TableCell>
                  <Badge variant="secondary" className="font-normal">
                    {s.kind === "IDENTITY" ? "Identity" : "Resource"}
                  </Badge>
                </TableCell>
                <TableCell className="hidden text-sm md:table-cell">
                  {s.apiResourceName ?? (s.claims.length ? <span className="font-mono text-xs">{s.claims.join(", ")}</span> : "—")}
                </TableCell>
                <TableCell className="text-sm">{s.applicationCount}</TableCell>
                <TableCell>
                  {can("scopes:write") && (
                    <div className="flex justify-end gap-1">
                      <FormDialog
                        open={open === s.id}
                        onOpenChange={(o) => setOpen(o ? s.id : null)}
                        title={`Edit ${s.name}`}
                        trigger={
                          <Button variant="ghost" size="icon" aria-label={`Edit ${s.name}`}>
                            <Pencil className="size-4" />
                          </Button>
                        }
                      >
                        <ScopeForm
                          resources={resources.data ?? []}
                          initial={toInput(s)}
                          onSubmit={(v) =>
                            save(
                              () => updateScope.mutateAsync({ id: s.id, values: v }),
                              "Scope updated",
                              () => setOpen(null),
                            )
                          }
                        />
                      </FormDialog>
                      {!s.system && (
                        <ConfirmAction
                          trigger={
                            <Button variant="ghost" size="icon" aria-label={`Delete ${s.name}`}>
                              <Trash2 className="size-4" />
                            </Button>
                          }
                          title={`Delete ${s.name}?`}
                          description="Scopes assigned to applications cannot be deleted."
                          confirmLabel="Delete"
                          onConfirm={() => save(() => deleteScope.mutateAsync(s.id), "Scope deleted").catch(() => undefined)}
                        />
                      )}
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

// ─────────────────────────────── API resources ───────────────────────────────

function ResourceForm({ initial, onSubmit }: { initial: ApiResourceInput; onSubmit: (v: ApiResourceInput) => Promise<void> }) {
  const form = useForm<ApiResourceInput>({ resolver: zodResolver(apiResourceInputSchema) as never, defaultValues: initial });
  const { register, control, formState } = form;
  const e = (p: string) => errAt(formState.errors, p);
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={form.handleSubmit(async (v) => {
        try {
          await onSubmit(v);
        } catch {
          /* toasted */
        }
      })}
    >
      <Field label="Name" htmlFor="rname" required error={e("name")}>
        <Input id="rname" {...register("name")} placeholder="Customer API" />
      </Field>
      <Field
        label="Audience"
        htmlFor="raud"
        required
        error={e("audience")}
        hint="The `aud` value resource servers validate. https://, api:// or urn: identifier."
      >
        <Input id="raud" className="font-mono text-sm" {...register("audience")} placeholder="https://api.example.com/customer" />
      </Field>
      <Field label="Description" htmlFor="rdesc" error={e("description")}>
        <Textarea id="rdesc" rows={2} {...register("description")} />
      </Field>
      <Controller
        control={control}
        name="enabled"
        render={({ field }) => (
          <Label className="flex items-center justify-between rounded-lg border p-3 font-normal">
            <span>Enabled</span>
            <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
          </Label>
        )}
      />
      <DialogFooter>
        <Button type="submit" disabled={formState.isSubmitting}>
          Save resource
        </Button>
      </DialogFooter>
    </form>
  );
}

function PermissionAdder({ resourceId }: { resourceId: string }) {
  const save = useSave();
  const addPermission = useAddPermission();
  const [name, setName] = useState("");
  return (
    <form
      className="flex gap-2"
      onSubmit={async (ev) => {
        ev.preventDefault();
        if (!name) return;
        await save(
          () => addPermission.mutateAsync({ resourceId, name }),
          "Permission added",
          () => setName(""),
        ).catch(() => undefined);
      }}
    >
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="refund:approve"
        className="h-8 font-mono text-xs"
        aria-label="New permission name"
      />
      <Button size="sm" variant="outline" type="submit">
        <Plus className="size-4" /> Add
      </Button>
    </form>
  );
}

function ResourcesTab() {
  const q = useApiResources();
  const save = useSave();
  const createResource = useCreateApiResource();
  const updateResource = useUpdateApiResource();
  const deleteResource = useDeleteApiResource();
  const removePermission = useRemovePermission();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">
          API resources define audiences. Permissions are application-level entitlements, separate from OAuth scopes.
        </p>
        <Can perm="scopes:write">
          <FormDialog
            open={open === "new"}
            onOpenChange={(o) => setOpen(o ? "new" : null)}
            title="New API resource"
            trigger={
              <Button>
                <Plus className="size-4" /> New resource
              </Button>
            }
          >
            <ResourceForm
              initial={{ name: "", audience: "", description: "", enabled: true }}
              onSubmit={(v) =>
                save(
                  () => createResource.mutateAsync(v),
                  "API resource created",
                  () => setOpen(null),
                )
              }
            />
          </FormDialog>
        </Can>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {q.data.map((r) => (
          <section key={r.id} className="rounded-lg border bg-card">
            <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 font-medium">
                  {r.name} {!r.enabled && <StatusBadge status="DISABLED" />}
                </div>
                <div className="break-all font-mono text-xs text-muted-foreground">{r.audience}</div>
                {r.description && <p className="mt-1 text-xs text-muted-foreground">{r.description}</p>}
              </div>
              {can("scopes:write") && (
                <div className="flex gap-1">
                  <FormDialog
                    open={open === r.id}
                    onOpenChange={(o) => setOpen(o ? r.id : null)}
                    title={`Edit ${r.name}`}
                    trigger={
                      <Button variant="ghost" size="icon" aria-label={`Edit ${r.name}`}>
                        <Pencil className="size-4" />
                      </Button>
                    }
                  >
                    <ResourceForm
                      initial={{ name: r.name, audience: r.audience, description: r.description, enabled: r.enabled }}
                      onSubmit={(v) =>
                        save(
                          () => updateResource.mutateAsync({ id: r.id, values: v }),
                          "API resource updated",
                          () => setOpen(null),
                        )
                      }
                    />
                  </FormDialog>
                  <ConfirmAction
                    trigger={
                      <Button variant="ghost" size="icon" aria-label={`Delete ${r.name}`}>
                        <Trash2 className="size-4" />
                      </Button>
                    }
                    title={`Delete ${r.name}?`}
                    description="Resources with scopes or assigned to applications cannot be deleted."
                    confirmLabel="Delete"
                    onConfirm={() => save(() => deleteResource.mutateAsync(r.id), "API resource deleted").catch(() => undefined)}
                  />
                </div>
              )}
            </div>
            <div className="grid gap-3 px-5 py-4 text-sm">
              <div>
                <span className="text-muted-foreground">Scopes: </span>
                {r.scopes.length
                  ? r.scopes.map((s) => (
                      <Badge key={s.id} variant="secondary" className="mr-1 font-mono font-normal">
                        {s.name}
                      </Badge>
                    ))
                  : "—"}
              </div>
              <div>
                <div className="mb-1.5 text-muted-foreground">Permissions</div>
                <div className="flex flex-wrap gap-1.5">
                  {r.permissions.length === 0 && <span className="text-xs text-muted-foreground">None</span>}
                  {r.permissions.map((p) => (
                    <Badge key={p.id} variant="outline" className="gap-1 font-mono font-normal">
                      {p.name}
                      {can("scopes:write") && (
                        <button
                          type="button"
                          aria-label={`Remove ${p.name}`}
                          className="rounded-sm hover:bg-muted"
                          onClick={() =>
                            save(() => removePermission.mutateAsync({ resourceId: r.id, permissionId: p.id }), "Permission removed").catch(
                              () => undefined,
                            )
                          }
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </Badge>
                  ))}
                </div>
              </div>
              {can("scopes:write") && <PermissionAdder resourceId={r.id} />}
              <div className="text-xs text-muted-foreground">Allowed audience of {r.applicationCount} application(s)</div>
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

// ─────────────────────────────── Token policies ───────────────────────────────

function PolicyForm({ initial, onSubmit }: { initial: TokenPolicyInput; onSubmit: (v: TokenPolicyInput) => Promise<void> }) {
  const form = useForm<TokenPolicyInput>({ resolver: zodResolver(tokenPolicyInputSchema) as never, defaultValues: initial });
  const { register, control, formState } = form;
  const e = (p: string) => errAt(formState.errors, p);
  const minutes = (name: "accessTokenTtl" | "idTokenTtl" | "refreshTokenTtl" | "clientCredentialsTtl", label: string) => (
    <Controller
      control={control}
      name={name}
      render={({ field }) => (
        <Field label={`${label} (minutes)`} htmlFor={name} error={e(name)}>
          <Input
            id={name}
            type="number"
            value={field.value !== undefined ? field.value / 60 : ""}
            onChange={(ev) => field.onChange(Math.round(Number(ev.target.value) * 60))}
          />
        </Field>
      )}
    />
  );
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={form.handleSubmit(async (v) => {
        try {
          await onSubmit(v);
        } catch {
          /* toasted */
        }
      })}
    >
      <Field label="Name" htmlFor="pname" required error={e("name")}>
        <Input id="pname" {...register("name")} />
      </Field>
      <Field label="Description" htmlFor="pdesc" error={e("description")}>
        <Textarea id="pdesc" rows={2} {...register("description")} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        {minutes("accessTokenTtl", "Access token")}
        {minutes("idTokenTtl", "ID token")}
        {minutes("refreshTokenTtl", "Refresh token")}
        {minutes("clientCredentialsTtl", "Client credentials token")}
      </div>
      <Field label="Access token format">
        <Controller
          control={control}
          name="accessTokenStrategy"
          render={({ field }) => (
            <Select value={field.value ?? "opaque"} onValueChange={field.onChange}>
              <SelectTrigger aria-label="Access token format">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="opaque">Opaque</SelectItem>
                <SelectItem value="jwt">JWT</SelectItem>
              </SelectContent>
            </Select>
          )}
        />
      </Field>
      <Controller
        control={control}
        name="issueRefreshToken"
        render={({ field }) => (
          <Label className="flex items-center justify-between rounded-lg border p-3 font-normal">
            <span>Issue refresh tokens</span>
            <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
          </Label>
        )}
      />
      <DialogFooter>
        <Button type="submit" disabled={formState.isSubmitting}>
          Save policy
        </Button>
      </DialogFooter>
    </form>
  );
}

function PoliciesTab() {
  const q = useTokenPolicies();
  const save = useSave();
  const createPolicy = useCreateTokenPolicy();
  const updatePolicy = useUpdateTokenPolicy();
  const deletePolicy = useDeleteTokenPolicy();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  const toInput = (p: TokenPolicyDto): TokenPolicyInput => ({
    name: p.name,
    description: p.description,
    accessTokenTtl: p.accessTokenTtl,
    idTokenTtl: p.idTokenTtl,
    refreshTokenTtl: p.refreshTokenTtl,
    clientCredentialsTtl: p.clientCredentialsTtl,
    issueRefreshToken: p.issueRefreshToken,
    accessTokenStrategy: p.accessTokenStrategy,
  });
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">
          Templates for per-client token lifespans in Hydra. Policy changes apply to an application the next time it is saved.
        </p>
        <Can perm="tokens:manage">
          <FormDialog
            open={open === "new"}
            onOpenChange={(o) => setOpen(o ? "new" : null)}
            title="New token policy"
            trigger={
              <Button>
                <Plus className="size-4" /> New policy
              </Button>
            }
          >
            <PolicyForm
              initial={{
                name: "",
                description: "",
                accessTokenTtl: 3600,
                idTokenTtl: 3600,
                refreshTokenTtl: 2592000,
                clientCredentialsTtl: 3600,
                issueRefreshToken: true,
                accessTokenStrategy: "opaque",
              }}
              onSubmit={(v) =>
                save(
                  () => createPolicy.mutateAsync(v),
                  "Policy created",
                  () => setOpen(null),
                )
              }
            />
          </FormDialog>
        </Can>
      </div>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Policy</TableHead>
              <TableHead>Access</TableHead>
              <TableHead>ID</TableHead>
              <TableHead>Refresh</TableHead>
              <TableHead className="hidden md:table-cell">Client credentials</TableHead>
              <TableHead className="hidden md:table-cell">Format</TableHead>
              <TableHead>Apps</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {q.data.map((p) => (
              <TableRow key={p.id}>
                <TableCell>
                  <div className="font-medium">
                    {p.name}{" "}
                    {p.system && (
                      <Badge variant="secondary" className="ml-1 font-normal">
                        Default
                      </Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">{p.description}</div>
                </TableCell>
                <TableCell className="text-sm">{formatDuration(p.accessTokenTtl)}</TableCell>
                <TableCell className="text-sm">{formatDuration(p.idTokenTtl)}</TableCell>
                <TableCell className="text-sm">{p.issueRefreshToken ? formatDuration(p.refreshTokenTtl) : "Off"}</TableCell>
                <TableCell className="hidden text-sm md:table-cell">{formatDuration(p.clientCredentialsTtl)}</TableCell>
                <TableCell className="hidden text-sm md:table-cell">{p.accessTokenStrategy === "jwt" ? "JWT" : "Opaque"}</TableCell>
                <TableCell className="text-sm">{p.applicationCount}</TableCell>
                <TableCell>
                  {can("tokens:manage") && (
                    <div className="flex justify-end gap-1">
                      <FormDialog
                        open={open === p.id}
                        onOpenChange={(o) => setOpen(o ? p.id : null)}
                        title={`Edit ${p.name}`}
                        description="Applications pick up the change when they are next saved."
                        trigger={
                          <Button variant="ghost" size="icon" aria-label={`Edit ${p.name}`}>
                            <Pencil className="size-4" />
                          </Button>
                        }
                      >
                        <PolicyForm
                          initial={toInput(p)}
                          onSubmit={(v) =>
                            save(
                              async () => {
                                const res = await updatePolicy.mutateAsync({ id: p.id, values: v });
                                if (res.affectedApplications.length)
                                  toast.info(
                                    `Re-save ${res.affectedApplications.length} application(s) to apply the new lifetimes in Hydra`,
                                  );
                              },
                              "Policy updated",
                              () => setOpen(null),
                            )
                          }
                        />
                      </FormDialog>
                      {!p.system && (
                        <ConfirmAction
                          trigger={
                            <Button variant="ghost" size="icon" aria-label={`Delete ${p.name}`}>
                              <Trash2 className="size-4" />
                            </Button>
                          }
                          title={`Delete ${p.name}?`}
                          description="Policies used by applications cannot be deleted."
                          confirmLabel="Delete"
                          onConfirm={() => save(() => deletePolicy.mutateAsync(p.id), "Policy deleted").catch(() => undefined)}
                        />
                      )}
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

export function CatalogView() {
  return (
    <>
      <PageHeader
        title="Scopes & APIs"
        description="OAuth scopes, API resources (audiences), application permissions and token policies."
      />
      <Tabs defaultValue="scopes">
        <TabsList>
          <TabsTrigger value="scopes">Scopes</TabsTrigger>
          <TabsTrigger value="resources">API resources & permissions</TabsTrigger>
          <TabsTrigger value="policies">Token policies</TabsTrigger>
        </TabsList>
        <TabsContent value="scopes" className="mt-6">
          <ScopesTab />
        </TabsContent>
        <TabsContent value="resources" className="mt-6">
          <ResourcesTab />
        </TabsContent>
        <TabsContent value="policies" className="mt-6">
          <PoliciesTab />
        </TabsContent>
      </Tabs>
    </>
  );
}
