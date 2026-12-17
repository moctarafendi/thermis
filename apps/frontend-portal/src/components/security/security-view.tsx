"use client";

import { useState } from "react";
import { KeyRound, Loader2, RefreshCw, Search, ShieldOff } from "lucide-react";
import { toast } from "sonner";
import type { IdentityDto, SubjectSessionsDto } from "@thermis/shared";
import { ConfirmAction } from "@/components/common/confirm";
import { Field } from "@/components/common/form";
import { ErrorState, KeyValue, LoadingRows, PageHeader, Section, StatusBadge } from "@/components/common/page";
import { Can, useAuth } from "@/components/layout/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import {
  fetchSubjectSessions,
  searchIdentities,
  useIntrospectToken,
  useRevokeSessions,
  useRotateSigningKey,
} from "@/lib/mutations/security";
import { formatDate } from "@/lib/format";
import { useKeys } from "@/lib/queries";

const SET_LABEL: Record<string, string> = {
  "hydra.openid.id-token": "ID token signing keys",
  "hydra.jwt.access-token": "JWT access token signing keys",
};

function KeysTab() {
  const q = useKeys();
  const rotate = useRotateSigningKey();
  if (q.isError) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (!q.data) return <LoadingRows />;
  const published = new Set(q.data.published.map((k) => k.kid));
  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground">
        Keys are generated and held by Hydra. Thermis shows public parameters only; private key material is filtered out before it leaves
        the management API. Hydra signs with the most recently created key and keeps older keys published for verification.
      </p>
      <KeyValue items={[{ label: "Public JWKS", value: q.data.jwksUri, copy: q.data.jwksUri, mono: true }]} />
      {q.data.sets.map((set) => (
        <Section
          key={set.set}
          title={SET_LABEL[set.set] ?? set.set}
          description={<span className="font-mono text-xs">{set.set}</span>}
          actions={
            <Can perm="tokens:manage">
              <ConfirmAction
                destructive={false}
                trigger={
                  <Button variant="outline" size="sm">
                    <RefreshCw className="size-4" /> Rotate key
                  </Button>
                }
                title="Rotate signing key?"
                description={
                  <>
                    <p>
                      Hydra generates a new RS256 key and starts signing new tokens with it. Existing keys stay in the published JWKS so
                      tokens signed earlier remain verifiable.
                    </p>
                    <p>Resource servers that cache the JWKS must refresh it.</p>
                  </>
                }
                confirmLabel="Create new key"
                onConfirm={async () => {
                  try {
                    await rotate.mutateAsync(set.set);
                    toast.success("New signing key created");
                  } catch (err) {
                    toast.error(errorMessage(err));
                  }
                }}
              />
            </Can>
          }
        >
          {set.keys.length === 0 ? (
            <p className="text-sm text-muted-foreground">No keys yet — Hydra creates one on first use.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Key ID</TableHead>
                  <TableHead>Algorithm</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Use</TableHead>
                  <TableHead>Published</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {set.keys.map((k, i) => (
                  <TableRow key={k.kid}>
                    <TableCell className="font-mono text-xs">
                      {k.kid}{" "}
                      {i === 0 && (
                        <Badge variant="secondary" className="ml-2 font-normal">
                          Newest
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{k.alg}</TableCell>
                    <TableCell>
                      {k.kty}
                      {k.n ? ` · ${Math.round((k.n.length * 6) / 8) * 8} bit` : k.crv ? ` · ${k.crv}` : ""}
                    </TableCell>
                    <TableCell>{k.use}</TableCell>
                    <TableCell>
                      {published.has(k.kid) ? <StatusBadge status="ACTIVE" label="Yes" /> : <StatusBadge status="UNKNOWN" label="No" />}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
      ))}
    </div>
  );
}

function IntrospectTab() {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const introspect = useIntrospectToken();
  const { can } = useAuth();
  if (!can("tokens:manage"))
    return <p className="text-sm text-muted-foreground">Token introspection requires the tokens:manage permission.</p>;
  return (
    <Section
      title="Token introspection"
      description="Checks an access or refresh token against Hydra (RFC 7662). The token is sent to the management API only, never stored or logged."
    >
      <form
        className="grid gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setResult(null);
          try {
            setResult(await introspect.mutateAsync(token.trim()));
          } catch (err) {
            toast.error(errorMessage(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="Token" htmlFor="token">
          <Textarea
            id="token"
            rows={4}
            className="font-mono text-xs"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy || token.trim().length < 10}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />} Introspect
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setToken("");
              setResult(null);
            }}
          >
            Clear
          </Button>
        </div>
      </form>
      {result && (
        <div className="mt-6 grid gap-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            Result {result.active ? <StatusBadge status="ACTIVE" /> : <StatusBadge status="FAILED" label="Inactive" />}
          </div>
          {result.active ? (
            <KeyValue
              items={[
                { label: "Client ID", value: String(result.client_id ?? "—"), mono: true },
                { label: "Subject", value: String(result.sub ?? "—"), mono: true },
                { label: "Token use", value: String(result.token_use ?? "—") },
                { label: "Scope", value: String(result.scope ?? "—"), mono: true },
                { label: "Audience", value: Array.isArray(result.aud) ? (result.aud as string[]).join(", ") || "—" : "—", mono: true },
                { label: "Issued", value: formatDate(result.iat ? new Date(Number(result.iat) * 1000).toISOString() : null) },
                { label: "Expires", value: formatDate(result.exp ? new Date(Number(result.exp) * 1000).toISOString() : null) },
              ]}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              The token is expired, revoked, malformed or was not issued by this Hydra instance.
            </p>
          )}
          {Boolean(result.ext) && (
            <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(result.ext, null, 2)}</pre>
          )}
        </div>
      )}
    </Section>
  );
}

function SessionsTab() {
  const [query, setQuery] = useState("");
  const [identities, setIdentities] = useState<IdentityDto[] | null>(null);
  const [data, setData] = useState<SubjectSessionsDto | null>(null);
  const [alsoLogin, setAlsoLogin] = useState(true);
  const revoke = useRevokeSessions();
  const load = async (subject: string) => {
    try {
      setData(await fetchSubjectSessions(subject));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  return (
    <div className="grid gap-6">
      <Section title="Find a user" description="Search federated and local identities by e-mail, name or subject.">
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              setIdentities(await searchIdentities(query));
            } catch (err) {
              toast.error(errorMessage(err));
            }
          }}
        >
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="alice@example.com" aria-label="Search identities" />
          <Button type="submit" variant="outline">
            <Search className="size-4" /> Search
          </Button>
        </form>
        {identities && (
          <ul className="mt-4 divide-y rounded-lg border">
            {identities.length === 0 && <li className="p-3 text-sm text-muted-foreground">No identities found.</li>}
            {identities.map((i) => (
              <li key={i.subject}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 p-3 text-left text-sm hover:bg-muted/50"
                  onClick={() => load(i.subject)}
                >
                  <span>
                    <span className="font-medium">{i.displayName ?? i.email ?? i.subject}</span>
                    <span className="block text-xs text-muted-foreground">
                      {i.email} · {i.provider}
                    </span>
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">{i.subject.slice(0, 8)}…</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {data && (
        <Section
          title={`Consent sessions · ${data.identity?.email ?? data.subject}`}
          description={data.identity ? `${data.identity.provider} · last sign-in ${formatDate(data.identity.lastLoginAt)}` : undefined}
          actions={
            <Can perm="tokens:manage">
              <ConfirmAction
                trigger={
                  <Button variant="outline" size="sm">
                    <ShieldOff className="size-4" /> Revoke all
                  </Button>
                }
                title="Revoke this user's sessions?"
                description={
                  <p>
                    All consent sessions are revoked in Hydra together with the access and refresh tokens issued under them.{" "}
                    {alsoLogin ? "The SSO login session is ended as well, so the user must sign in again." : ""}
                  </p>
                }
                confirmLabel="Revoke"
                onConfirm={async () => {
                  try {
                    await revoke.mutateAsync({ subject: data.subject, revokeLoginSessions: alsoLogin });
                    toast.success("Sessions revoked");
                    await load(data.subject);
                  } catch (err) {
                    toast.error(errorMessage(err));
                  }
                }}
              >
                <Label className="flex items-center gap-2 font-normal">
                  <Switch checked={alsoLogin} onCheckedChange={setAlsoLogin} /> Also end the SSO login session
                </Label>
              </ConfirmAction>
            </Can>
          }
        >
          {data.sessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No active consent sessions.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Application</TableHead>
                  <TableHead>Granted scopes</TableHead>
                  <TableHead>Remembered</TableHead>
                  <TableHead>Granted</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.sessions.map((s, i) => (
                  <TableRow key={`${s.clientId}-${i}`}>
                    <TableCell>
                      <div className="font-medium">{s.clientName ?? "—"}</div>
                      <div className="font-mono text-xs text-muted-foreground">{s.clientId}</div>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{s.grantedScopes.join(" ")}</TableCell>
                    <TableCell>{s.remember ? "Yes" : "No"}</TableCell>
                    <TableCell className="text-sm">{formatDate(s.handledAt)}</TableCell>
                    <TableCell>
                      <Can perm="tokens:manage">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={async () => {
                            try {
                              await revoke.mutateAsync({ subject: data.subject, clientId: s.clientId, revokeLoginSessions: false });
                              toast.success("Consent revoked");
                              await load(data.subject);
                            } catch (err) {
                              toast.error(errorMessage(err));
                            }
                          }}
                        >
                          Revoke
                        </Button>
                      </Can>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
      )}
    </div>
  );
}

export function SecurityView() {
  return (
    <>
      <PageHeader
        title="Tokens & keys"
        description="Signing keys, token diagnostics and session management. Every action here maps to a native Hydra capability and is audited."
      />
      <Tabs defaultValue="keys">
        <TabsList>
          <TabsTrigger value="keys">
            <KeyRound className="size-4" /> Signing keys
          </TabsTrigger>
          <TabsTrigger value="introspect">Introspection</TabsTrigger>
          <TabsTrigger value="sessions">Sessions</TabsTrigger>
        </TabsList>
        <TabsContent value="keys" className="mt-6">
          <KeysTab />
        </TabsContent>
        <TabsContent value="introspect" className="mt-6">
          <IntrospectTab />
        </TabsContent>
        <TabsContent value="sessions" className="mt-6">
          <SessionsTab />
        </TabsContent>
      </Tabs>
    </>
  );
}
