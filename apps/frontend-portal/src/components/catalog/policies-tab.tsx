"use client";

import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { tokenPolicyInputSchema, type TokenPolicyDto, type TokenPolicyInput } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field, errAt } from "@/components/common/form";
import { ErrorState, LoadingRows } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDuration } from "@/lib/format";
import { useCreateTokenPolicy, useDeleteTokenPolicy, useUpdateTokenPolicy } from "@/lib/mutations/catalog";
import { useTokenPolicies } from "@/lib/queries";
import { FormDialog, useSave } from "./catalog-common";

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

export function PoliciesTab() {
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
