"use client";

import { useMemo, useState } from "react";
import { History } from "lucide-react";
import { toast } from "sonner";
import { type ApplicationDetail } from "@thermis/shared";
import { LoadingRows, Section, StatusBadge } from "@/components/common/page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { errorMessage } from "@/lib/api";
import { useUpdateApplicationPermissions } from "@/lib/mutations/applications";
import { formatDate, humanize } from "@/lib/format";
import { useApiResources, useApplicationActivity, useApplicationHistory } from "@/lib/queries";

export function UriBlock({ title, uris }: { title: string; uris: string[] }) {
  return (
    <div>
      <div className="mb-2 text-sm font-medium">{title}</div>
      {uris.length === 0 ? (
        <p className="text-sm text-muted-foreground">None</p>
      ) : (
        <ul className="grid gap-1.5">
          {uris.map((u) => (
            <li key={u} className="break-all rounded-md border bg-muted/40 px-3 py-1.5 font-mono text-xs">
              {u}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PermissionsSection({ detail, canEdit }: { detail: ApplicationDetail; canEdit: boolean }) {
  const resources = useApiResources();
  const savePermissions = useUpdateApplicationPermissions(detail.id);
  // Remounted (via `key`) whenever the saved permissions change, so local state starts fresh.
  const initial = useMemo(() => new Set(detail.permissions.map((p) => p.id)), [detail.permissions]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initial));
  const [busy, setBusy] = useState(false);
  const dirty = selected.size !== initial.size || [...selected].some((x) => !initial.has(x));
  const withPerms = (resources.data ?? []).filter((r) => r.permissions.length);
  return (
    <Section
      title="Application permissions"
      description="Entitlements of this client inside resource servers — separate from OAuth scopes. Emitted as the `permissions` claim in access tokens by the Hydra token hook."
      actions={
        canEdit ? (
          <Button
            size="sm"
            disabled={!dirty || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await savePermissions.mutateAsync([...selected]);
                toast.success("Permissions updated");
              } catch (err) {
                toast.error(errorMessage(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Save permissions
          </Button>
        ) : undefined
      }
    >
      {withPerms.length === 0 ? (
        <p className="text-sm text-muted-foreground">No permissions are defined on any API resource.</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {withPerms.map((r) => (
            <div key={r.id} className="rounded-lg border p-4">
              <div className="mb-2 text-sm font-medium">{r.name}</div>
              <div className="grid gap-2">
                {r.permissions.map((p) => (
                  <Label key={p.id} className="flex items-start gap-2 font-normal">
                    <Checkbox
                      disabled={!canEdit}
                      checked={selected.has(p.id)}
                      onCheckedChange={(c) => {
                        const n = new Set(selected);
                        if (c) n.add(p.id);
                        else n.delete(p.id);
                        setSelected(n);
                      }}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="font-mono text-xs">{p.name}</span>
                      {p.description && <span className="block text-xs text-muted-foreground">{p.description}</span>}
                    </span>
                  </Label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

export function ActivitySection({ id }: { id: string }) {
  const activity = useApplicationActivity(id);
  const history = useApplicationHistory(id);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <Section title="Configuration history" description="Every change written to Hydra, with a sanitized snapshot.">
        {!history.data ? (
          <LoadingRows rows={3} />
        ) : (
          <ul className="divide-y">
            {history.data.map((h) => (
              <li key={h.id} className="py-3">
                <button
                  type="button"
                  className="flex w-full items-start justify-between gap-3 text-left"
                  onClick={() => setOpen(open === h.id ? null : h.id)}
                  aria-expanded={open === h.id}
                >
                  <span className="flex items-start gap-3">
                    <History className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
                    <span>
                      <span className="block text-sm font-medium">
                        Version {h.version}: {h.changeSummary}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {h.changedByEmail ?? "system"} · {formatDate(h.createdAt)}
                      </span>
                    </span>
                  </span>
                  <span className="text-xs text-primary">{open === h.id ? "Hide" : "Snapshot"}</span>
                </button>
                {open === h.id && (
                  <pre className="mt-3 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(h.snapshot, null, 2)}</pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <div className="grid gap-6 xl:grid-cols-2">
        <Section title="Administrative activity">
          {!activity.data ? (
            <LoadingRows rows={3} />
          ) : activity.data.audit.length === 0 ? (
            <p className="text-sm text-muted-foreground">No activity.</p>
          ) : (
            <ul className="divide-y">
              {activity.data.audit.map((a) => (
                <li key={a.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                  <span>
                    <span className="font-medium">{humanize(a.action)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {a.actorEmail ?? "system"} · {formatDate(a.createdAt)}
                    </span>
                  </span>
                  {a.outcome === "FAILURE" && <StatusBadge status="FAILURE" />}
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Authentication events">
          {!activity.data ? (
            <LoadingRows rows={3} />
          ) : activity.data.authentication.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sign-ins yet.</p>
          ) : (
            <ul className="divide-y">
              {activity.data.authentication.map((e) => (
                <li key={e.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                  <span>
                    <span className="font-medium">{humanize(e.type.toLowerCase())}</span>
                    <span className="block text-xs text-muted-foreground">
                      {e.reason ? `${e.reason} · ` : ""}
                      {formatDate(e.createdAt)}
                    </span>
                  </span>
                  <span className="max-w-32 truncate font-mono text-xs text-muted-foreground" title={e.subject ?? ""}>
                    {e.subject ?? ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}
