"use client";

import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { AtSign, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PROVIDER_TYPE_LABELS, emailDomainInputSchema, type EmailDomainDto, type EmailDomainInput } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field, errAt } from "@/components/common/form";
import { EmptyState, ErrorState, LoadingRows, PageHeader, StatusBadge } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError, errorMessage } from "@/lib/api";
import { useCreateEmailDomain, useDeleteEmailDomain, useUpdateEmailDomain } from "@/lib/mutations/email-domains";
import { useEmailDomains, useProviders } from "@/lib/queries";

const blank: EmailDomainInput = { domain: "", providerId: "", groupLabel: "", isActive: true, description: "" };

function DomainForm({ initial, onSubmit }: { initial: EmailDomainInput; onSubmit: (v: EmailDomainInput) => Promise<void> }) {
  const providers = useProviders();
  const form = useForm<EmailDomainInput>({ resolver: zodResolver(emailDomainInputSchema) as never, defaultValues: initial });
  const { register, control, formState } = form;
  const e = (p: string) => errAt(formState.errors, p);
  const federated = (providers.data ?? []).filter((p) => p.type !== "LOCAL");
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
      <Field
        label="E-mail domain"
        htmlFor="ddomain"
        required
        error={e("domain")}
        hint="Everything after the @, e.g. ai.astra.co.id. Sub-domains must be added separately."
      >
        <Input id="ddomain" className="font-mono text-sm" {...register("domain")} placeholder="ai.astra.co.id" />
      </Field>
      <Field
        label="Identity provider"
        required
        error={e("providerId")}
        hint="Users with this domain are sent to this provider. It must also be assigned to the application."
      >
        <Controller
          control={control}
          name="providerId"
          render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger aria-label="Identity provider">
                <SelectValue placeholder="Select a provider" />
              </SelectTrigger>
              <SelectContent>
                {federated.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} · {PROVIDER_TYPE_LABELS[p.type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </Field>
      <Field label="Group" htmlFor="dgroup" error={e("groupLabel")} hint="Optional label, e.g. AIHO-SO or AFFCO (the Duende domain group).">
        <Input id="dgroup" {...register("groupLabel")} />
      </Field>
      <Field label="Description" htmlFor="ddesc" error={e("description")}>
        <Input id="ddesc" {...register("description")} />
      </Field>
      <Controller
        control={control}
        name="isActive"
        render={({ field }) => (
          <Label className="flex items-center justify-between rounded-lg border p-3 font-normal">
            <span>
              <span className="block">Active</span>
              <span className="block text-xs text-muted-foreground">Inactive domains are refused on the sign-in page.</span>
            </span>
            <Switch checked={field.value ?? true} onCheckedChange={field.onChange} />
          </Label>
        )}
      />
      <DialogFooter>
        <Button type="submit" disabled={formState.isSubmitting}>
          Save domain
        </Button>
      </DialogFooter>
    </form>
  );
}

export function EmailDomainsView() {
  const q = useEmailDomains();
  const createDomain = useCreateEmailDomain();
  const updateDomain = useUpdateEmailDomain();
  const deleteDomain = useDeleteEmailDomain();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);

  const save = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
      setOpen(null);
    } catch (err) {
      toast.error(errorMessage(err));
      throw err;
    }
  };
  const toInput = (d: EmailDomainDto): EmailDomainInput => ({
    domain: d.domain,
    providerId: d.providerId,
    groupLabel: d.groupLabel,
    isActive: d.isActive,
    description: d.description,
  });

  const add = (
    <Can perm="identity-providers:write">
      <Dialog open={open === "new"} onOpenChange={(o) => setOpen(o ? "new" : null)}>
        <DialogTrigger asChild>
          <Button>
            <Plus className="size-4" /> Add domain
          </Button>
        </DialogTrigger>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Add e-mail domain</DialogTitle>
            <DialogDescription>Route users of this domain to an identity provider.</DialogDescription>
          </DialogHeader>
          <DomainForm initial={blank} onSubmit={(v) => save(() => createDomain.mutateAsync(v), "Domain added")} />
        </DialogContent>
      </Dialog>
    </Can>
  );

  return (
    <>
      <PageHeader
        title="E-mail domains"
        description="E-mail-first sign-in (home-realm discovery). The sign-in page asks for the e-mail address and sends the user to the provider that owns its domain — for example ai.astra.co.id to Entra ID and affiliate domains to Azure AD B2C."
        actions={add}
      />
      {q.isError ? (
        <ErrorState error={q.error} retry={() => q.refetch()} />
      ) : !q.data ? (
        <LoadingRows />
      ) : q.data.length === 0 ? (
        <EmptyState
          icon={AtSign}
          title="No e-mail domains yet"
          description="Without domains the sign-in page shows one button per identity provider."
        />
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Domain</TableHead>
                <TableHead>Identity provider</TableHead>
                <TableHead className="hidden md:table-cell">Group</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.map((d) => (
                <TableRow key={d.id}>
                  <TableCell>
                    <div className="font-mono text-sm">{d.domain}</div>
                    {d.description && <div className="text-xs text-muted-foreground">{d.description}</div>}
                  </TableCell>
                  <TableCell>
                    <div className="text-sm">{d.providerName}</div>
                    <div className="text-xs text-muted-foreground">
                      {PROVIDER_TYPE_LABELS[d.providerType]}
                      {d.providerStatus !== "ACTIVE" && ` · provider ${d.providerStatus.toLowerCase()}`}
                    </div>
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    {d.groupLabel ? (
                      <Badge variant="secondary" className="font-normal">
                        {d.groupLabel}
                      </Badge>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={d.isActive ? "ACTIVE" : "DISABLED"} />
                  </TableCell>
                  <TableCell>
                    {can("identity-providers:write") && (
                      <div className="flex justify-end gap-1">
                        <Dialog open={open === d.id} onOpenChange={(o) => setOpen(o ? d.id : null)}>
                          <DialogTrigger asChild>
                            <Button variant="ghost" size="icon" aria-label={`Edit ${d.domain}`}>
                              <Pencil className="size-4" />
                            </Button>
                          </DialogTrigger>
                          <DialogContent className="sm:max-w-lg">
                            <DialogHeader>
                              <DialogTitle>Edit {d.domain}</DialogTitle>
                            </DialogHeader>
                            <DomainForm
                              initial={toInput(d)}
                              onSubmit={(v) => save(() => updateDomain.mutateAsync({ id: d.id, values: v }), "Domain updated")}
                            />
                          </DialogContent>
                        </Dialog>
                        <ConfirmAction
                          trigger={
                            <Button variant="ghost" size="icon" aria-label={`Delete ${d.domain}`}>
                              <Trash2 className="size-4" />
                            </Button>
                          }
                          title={`Delete ${d.domain}?`}
                          description="Users of this domain will no longer be routed by e-mail."
                          confirmLabel="Delete"
                          onConfirm={() => save(() => deleteDomain.mutateAsync(d.id), "Domain deleted").catch(() => undefined)}
                        />
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
