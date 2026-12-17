"use client";

import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Pencil, Plus, Trash2, X } from "lucide-react";
import { apiResourceInputSchema, type ApiResourceInput } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field, errAt } from "@/components/common/form";
import { ErrorState, LoadingRows, StatusBadge } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  useAddPermission,
  useCreateApiResource,
  useDeleteApiResource,
  useRemovePermission,
  useUpdateApiResource,
} from "@/lib/mutations/catalog";
import { useApiResources } from "@/lib/queries";
import { FormDialog, useSave } from "./catalog-common";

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

export function ResourcesTab() {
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
