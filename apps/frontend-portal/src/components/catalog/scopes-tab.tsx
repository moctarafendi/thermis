"use client";

import { useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Lock, Pencil, Plus, Trash2 } from "lucide-react";
import { PROFILE_CLAIMS, scopeInputSchema, type ApiResourceDto, type ScopeDto, type ScopeInput } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field, errAt } from "@/components/common/form";
import { ErrorState, LoadingRows } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api";
import { useCreateScope, useDeleteScope, useUpdateScope } from "@/lib/mutations/catalog";
import { useApiResources, useScopes } from "@/lib/queries";
import { FormDialog, useSave } from "./catalog-common";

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

export function ScopesTab() {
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
