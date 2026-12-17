// Catalog (scopes, API resources + permissions, token policies) against the real stack.
// Characterization tests: written against the code before the layered refactor, so the refactor
// must keep every status code, message, response shape, history row and audit entry.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, integrationEnabled } from "./harness.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;

const suffix = Date.now().toString(36);

describe.skipIf(!integrationEnabled)("catalog: scopes, API resources, permissions, token policies", () => {
  let h: Harness;
  let admin: Awaited<ReturnType<Harness["sessionFor"]>>;
  let auditor: Awaited<ReturnType<Harness["sessionFor"]>>;
  const apps: string[] = [];
  const scopes: string[] = [];
  const resources: string[] = [];
  const policies: string[] = [];

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.sessionFor("SUPER_ADMIN", "it-super@thermis.test");
    auditor = await h.sessionFor("AUDITOR", "it-auditor@thermis.test");
  });

  afterAll(async () => {
    for (const id of apps) await admin.del(`/api/applications/${id}`);
    for (const id of scopes) await admin.del(`/api/scopes/${id}`);
    for (const id of resources) await admin.del(`/api/api-resources/${id}`);
    for (const id of policies) await admin.del(`/api/token-policies/${id}`);
    await h?.close();
  });

  const lastAudit = (targetId: string, action: string) =>
    h.ctx.db.auditLog.findFirstOrThrow({ where: { targetId, action }, orderBy: { createdAt: "desc" } });
  const history = (entityId: string) => h.ctx.db.configurationHistory.findMany({ where: { entityId }, orderBy: { version: "asc" } });

  // Shared state built up by the tests below (they run in order).
  let resource: { id: string; audience: string };
  let scope: { id: string; name: string };
  let policy: { id: string };
  let app: string;

  it("creates an API resource (raw row), records history and audit, rejects duplicates", async () => {
    const body = { name: `IT Orders ${suffix}`, audience: `https://orders-${suffix}.thermis.test`, description: "" };
    const res = await admin.post("/api/api-resources", body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    resources.push(res.body.id);
    resource = res.body;
    expect(res.body).toMatchObject({ name: body.name, audience: body.audience, description: null, enabled: true });
    expect(Object.keys(res.body).sort()).toEqual(["audience", "createdAt", "description", "enabled", "id", "name", "updatedAt"]);

    const hist = await history(res.body.id);
    expect(hist.map((x) => [x.entityType, x.version, x.changeSummary])).toEqual([["API_RESOURCE", 1, "API resource created"]]);
    expect(hist[0]!.snapshot).toEqual({ ...body, enabled: true });
    expect((await lastAudit(res.body.id, "api_resource.created")).details).toEqual({ ...body, enabled: true });

    const dupName = await admin.post("/api/api-resources", { ...body, audience: `https://other-${suffix}.thermis.test` });
    expect(dupName.status).toBe(409);
    expect(dupName.body.error).toMatchObject({ code: "CONFLICT", message: "An API resource with this name or audience already exists" });
    const dupAudience = await admin.post("/api/api-resources", { ...body, name: `IT Other ${suffix}` });
    expect(dupAudience.status).toBe(409);
  });

  it("adds and removes permissions on a resource", async () => {
    const res = await admin.post(`/api/api-resources/${resource.id}/permissions`, { name: "order:refund", description: "Refund an order" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ apiResourceId: resource.id, name: "order:refund", description: "Refund an order" });
    expect(Object.keys(res.body).sort()).toEqual(["apiResourceId", "createdAt", "description", "id", "name"]);
    const added = await lastAudit(resource.id, "permission.created");
    expect(added.targetName).toBe(`IT Orders ${suffix}`);
    expect(added.details).toEqual({ permission: "order:refund" });

    const second = await admin.post(`/api/api-resources/${resource.id}/permissions`, { name: "order:cancel" });
    expect(second.status).toBe(201);
    expect(second.body.description).toBeNull();

    const dup = await admin.post(`/api/api-resources/${resource.id}/permissions`, { name: "order:refund" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe("Permission 'order:refund' already exists on this resource");

    const unknown = await admin.post(`/api/api-resources/00000000-0000-4000-8000-000000000000/permissions`, { name: "order:x" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({ code: "NOT_FOUND", message: "API resource not found" });

    const wrongResource = await admin.del(`/api/api-resources/00000000-0000-4000-8000-000000000000/permissions/${second.body.id}`);
    expect(wrongResource.status).toBe(404);
    expect(wrongResource.body.error.message).toBe("Permission not found");

    const del = await admin.del(`/api/api-resources/${resource.id}/permissions/${second.body.id}`);
    expect(del.status).toBe(204);
    const removed = await lastAudit(resource.id, "permission.deleted");
    expect(removed.targetName).toBeNull(); // the old code does not set it for permission deletes
    expect(removed.details).toEqual({ permission: "order:cancel" });

    const bad = await admin.post(`/api/api-resources/${resource.id}/permissions`, { name: "Bad Name" });
    expect(bad.status).toBe(422);
  });

  it("creates scopes: validates the resource, rejects duplicates, stores empty description as null", async () => {
    const unknownResource = await admin.post("/api/scopes", {
      name: `it.${suffix}.read`,
      displayName: "Read",
      kind: "RESOURCE",
      apiResourceId: "00000000-0000-4000-8000-000000000000",
    });
    expect(unknownResource.status).toBe(422);
    expect(unknownResource.body.error.details).toEqual([{ path: "apiResourceId", message: "Unknown API resource" }]);

    const body = { name: `it.${suffix}.read`, displayName: "Read orders", kind: "RESOURCE", apiResourceId: resource.id };
    const res = await admin.post("/api/scopes", body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    scopes.push(res.body.id);
    scope = res.body;
    expect(res.body).toMatchObject({ ...body, description: null, claims: [], system: false, showInConsent: true });
    expect(Object.keys(res.body).sort()).toEqual([
      "apiResourceId",
      "claims",
      "createdAt",
      "description",
      "displayName",
      "id",
      "kind",
      "name",
      "showInConsent",
      "system",
      "updatedAt",
    ]);
    const full = { ...body, description: "", claims: [], showInConsent: true };
    expect((await history(res.body.id)).map((x) => [x.entityType, x.version, x.changeSummary, x.snapshot])).toEqual([
      ["SCOPE", 1, "Scope created", full],
    ]);
    expect((await lastAudit(res.body.id, "scope.created")).details).toEqual(full);

    const identity = await admin.post("/api/scopes", {
      name: `it.${suffix}.profile`,
      displayName: "Profile extra",
      description: "Extra",
      kind: "IDENTITY",
      claims: ["email"],
    });
    expect(identity.status).toBe(201);
    scopes.push(identity.body.id);
    expect(identity.body).toMatchObject({ apiResourceId: null, description: "Extra", claims: ["email"] });

    const dup = await admin.post("/api/scopes", body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`Scope '${body.name}' already exists`);
  });

  it("lists scopes and resources as DTOs", async () => {
    const list = await admin.get("/api/scopes");
    expect(list.status).toBe(200);
    const mine = list.body.find((s: { id: string }) => s.id === scope.id);
    expect(mine).toEqual({
      id: scope.id,
      name: scope.name,
      displayName: "Read orders",
      description: "",
      kind: "RESOURCE",
      apiResourceId: resource.id,
      apiResourceName: `IT Orders ${suffix}`,
      claims: [],
      system: false,
      showInConsent: true,
      applicationCount: 0,
    });
    // IDENTITY before RESOURCE, then by name
    const keys = list.body.map((s: { kind: string; name: string }) => `${s.kind === "IDENTITY" ? 0 : 1}|${s.name}`);
    expect(keys).toEqual([...keys].sort());

    const resources = await admin.get("/api/api-resources");
    const r = resources.body.find((x: { id: string }) => x.id === resource.id);
    expect(r).toEqual({
      id: resource.id,
      name: `IT Orders ${suffix}`,
      audience: resource.audience,
      description: "",
      enabled: true,
      scopes: [{ id: scope.id, name: scope.name }],
      permissions: [{ id: expect.any(String), name: "order:refund", description: "Refund an order" }],
      applicationCount: 0,
    });
    const names = resources.body.map((x: { name: string }) => x.name);
    expect(names).toEqual([...names].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("creates token policies and lists them system-first", async () => {
    const body = { name: `IT Policy ${suffix}`, accessTokenTtl: 900, idTokenTtl: 900, refreshTokenTtl: 86400, clientCredentialsTtl: 600 };
    const res = await admin.post("/api/token-policies", body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    policies.push(res.body.id);
    policy = res.body;
    expect(res.body).toMatchObject({ ...body, description: null, issueRefreshToken: true, accessTokenStrategy: "opaque", system: false });
    const full = { ...body, description: "", issueRefreshToken: true, accessTokenStrategy: "opaque" };
    expect((await history(res.body.id)).map((x) => [x.entityType, x.changeSummary, x.snapshot])).toEqual([
      ["TOKEN_POLICY", "Token policy created", full],
    ]);
    expect((await lastAudit(res.body.id, "token_policy.created")).details).toEqual(full);

    const dup = await admin.post("/api/token-policies", body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`Token policy '${body.name}' already exists`);

    const list = await admin.get("/api/token-policies");
    expect(list.status).toBe(200);
    expect(list.body[0].system).toBe(true);
    expect(list.body.find((p: { id: string }) => p.id === policy.id)).toEqual({
      id: policy.id,
      ...full,
      system: false,
      applicationCount: 0,
    });
  });

  it("guards catalog entries that an application uses", async () => {
    const reg = await admin.post("/api/applications", {
      general: { name: `IT Catalog App ${suffix}`, type: "M2M", owner: "QA", businessDomain: "Orders", environment: "DEVELOPMENT" },
      oauth: {
        tokenEndpointAuthMethod: "client_secret_post",
        grantTypes: ["client_credentials"],
        scopes: [scope.name],
        audiences: [resource.id],
      },
      token: { tokenPolicyId: policy.id },
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    app = reg.body.application.id;
    apps.push(app);

    const rename = await admin.put(`/api/scopes/${scope.id}`, {
      name: `it.${suffix}.renamed`,
      displayName: "Read orders",
      kind: "RESOURCE",
      apiResourceId: resource.id,
    });
    expect(rename.status).toBe(409);
    expect(rename.body.error.message).toBe("A scope that is assigned to applications cannot be renamed (clients reference it by name)");

    const delScope = await admin.del(`/api/scopes/${scope.id}`);
    expect(delScope.status).toBe(409);
    expect(delScope.body.error.message).toBe("Scope is allowed for 1 application(s); remove it from them first");

    const audience = await admin.put(`/api/api-resources/${resource.id}`, {
      name: `IT Orders ${suffix}`,
      audience: `https://changed-${suffix}.thermis.test`,
    });
    expect(audience.status).toBe(409);
    expect(audience.body.error.message).toBe(
      "The audience of a resource assigned to applications cannot change (it is part of their Hydra configuration)",
    );

    const delResource = await admin.del(`/api/api-resources/${resource.id}`);
    expect(delResource.status).toBe(409);
    expect(delResource.body.error.message).toBe("Resource is an allowed audience of 1 application(s)");

    const delPolicy = await admin.del(`/api/token-policies/${policy.id}`);
    expect(delPolicy.status).toBe(409);
    expect(delPolicy.body.error.message).toBe("Policy is used by 1 application(s)");
  });

  it("updates a policy and reports the affected applications", async () => {
    const body = {
      name: `IT Policy ${suffix}`,
      description: "Shorter",
      accessTokenTtl: 600,
      idTokenTtl: 900,
      refreshTokenTtl: 86400,
      clientCredentialsTtl: 600,
      accessTokenStrategy: "jwt",
    };
    const res = await admin.put(`/api/token-policies/${policy.id}`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["affectedApplications", "policy"]);
    expect(res.body.policy).toMatchObject({ id: policy.id, description: "Shorter", accessTokenTtl: 600, accessTokenStrategy: "jwt" });
    expect(res.body.affectedApplications).toEqual([{ id: app, name: `IT Catalog App ${suffix}` }]);

    const entry = await lastAudit(policy.id, "authentication_configuration.changed");
    expect(entry.targetType).toBe("token_policy");
    expect((entry.details as { changes: unknown[] }).changes).toEqual([
      { path: "description", from: "", to: "Shorter" },
      { path: "accessTokenTtl", from: 900, to: 600 },
      { path: "accessTokenStrategy", from: "opaque", to: "jwt" },
    ]);
    expect((await history(policy.id)).map((x) => [x.version, x.changeSummary])).toEqual([
      [1, "Token policy created"],
      [2, "Token policy updated"],
    ]);

    const missing = await admin.put(`/api/token-policies/00000000-0000-4000-8000-000000000000`, body);
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe("Token policy not found");
  });

  it("updates a scope and a resource with a field-level audit diff", async () => {
    const res = await admin.put(`/api/scopes/${scope.id}`, {
      name: scope.name,
      displayName: "Read all orders",
      description: "All",
      kind: "RESOURCE",
      apiResourceId: resource.id,
      showInConsent: false,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: scope.id, displayName: "Read all orders", description: "All", showInConsent: false });
    expect((await lastAudit(scope.id, "scope.updated")).details).toEqual({
      changes: [
        { path: "displayName", from: "Read orders", to: "Read all orders" },
        { path: "description", from: "", to: "All" },
        { path: "showInConsent", from: true, to: false },
      ],
    });
    expect((await history(scope.id)).map((x) => x.changeSummary)).toEqual(["Scope created", "Scope updated"]);

    const r = await admin.put(`/api/api-resources/${resource.id}`, {
      name: `IT Orders ${suffix}`,
      audience: resource.audience,
      description: "Orders API",
      enabled: false,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ description: "Orders API", enabled: false });
    expect((await lastAudit(resource.id, "api_resource.updated")).details).toEqual({
      changes: [
        { path: "description", from: "", to: "Orders API" },
        { path: "enabled", from: true, to: false },
      ],
    });
    expect((await history(resource.id)).map((x) => x.changeSummary)).toEqual(["API resource created", "API resource updated"]);

    const missingScope = await admin.put(`/api/scopes/00000000-0000-4000-8000-000000000000`, {
      name: "x.y",
      displayName: "XY",
      kind: "IDENTITY",
    });
    expect(missingScope.status).toBe(404);
    expect(missingScope.body.error.message).toBe("Scope not found");
    const missingResource = await admin.put(`/api/api-resources/00000000-0000-4000-8000-000000000000`, {
      name: "Nope",
      audience: "https://nope.thermis.test",
    });
    expect(missingResource.status).toBe(404);
    expect(missingResource.body.error.message).toBe("API resource not found");

    const taken = await admin.put(`/api/scopes/${scopes[1]}`, { name: scope.name, displayName: "Clash", kind: "IDENTITY" });
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe(`Scope '${scope.name}' already exists`);
  });

  it("protects built-in entries", async () => {
    const openid = await h.ctx.db.scope.findUniqueOrThrow({ where: { name: "openid" } });
    const kind = await admin.put(`/api/scopes/${openid.id}`, {
      name: "openid",
      displayName: openid.displayName,
      kind: "RESOURCE",
      apiResourceId: resource.id,
    });
    expect(kind.status).toBe(409);
    expect(kind.body.error.message).toBe("Built-in OpenID Connect scopes cannot be renamed or change kind");
    const delOpenid = await admin.del(`/api/scopes/${openid.id}`);
    expect(delOpenid.status).toBe(409);
    expect(delOpenid.body.error.message).toBe("Built-in OpenID Connect scopes cannot be deleted");

    const system = await h.ctx.db.tokenPolicy.findFirstOrThrow({ where: { system: true } });
    const delSystem = await admin.del(`/api/token-policies/${system.id}`);
    expect(delSystem.status).toBe(409);
    expect(delSystem.body.error.message).toBe("The default token policy cannot be deleted");
  });

  it("enforces permissions", async () => {
    expect((await auditor.get("/api/scopes")).status).toBe(200);
    expect((await auditor.get("/api/api-resources")).status).toBe(200);
    expect((await auditor.get("/api/token-policies")).status).toBe(200);
    expect((await auditor.post("/api/scopes", { name: "it.nope", displayName: "Nope", kind: "IDENTITY" })).status).toBe(403);
    expect((await auditor.post("/api/api-resources", { name: "Nope", audience: "https://nope.thermis.test" })).status).toBe(403);
    expect((await auditor.del(`/api/token-policies/${policy.id}`)).status).toBe(403);
  });

  it("deletes in dependency order once nothing uses the entries", async () => {
    expect((await admin.del(`/api/applications/${app}`)).status).toBe(204);
    apps.length = 0;

    const blocked = await admin.del(`/api/api-resources/${resource.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe("Delete or reassign the resource's scopes first");

    for (const id of scopes) {
      expect((await admin.del(`/api/scopes/${id}`)).status).toBe(204);
      expect((await lastAudit(id, "scope.deleted")).targetName).toMatch(/^it\./);
    }
    scopes.length = 0;
    expect((await admin.del(`/api/api-resources/${resource.id}`)).status).toBe(204);
    expect(await h.ctx.db.resourcePermission.count({ where: { apiResourceId: resource.id } })).toBe(0);
    expect((await lastAudit(resource.id, "api_resource.deleted")).targetName).toBe(`IT Orders ${suffix}`);
    resources.length = 0;
    expect((await admin.del(`/api/token-policies/${policy.id}`)).status).toBe(204);
    expect((await lastAudit(policy.id, "token_policy.deleted")).targetName).toBe(`IT Policy ${suffix}`);
    policies.length = 0;

    expect((await admin.del(`/api/scopes/${scope.id}`)).status).toBe(404);
    expect((await admin.del(`/api/api-resources/${resource.id}`)).status).toBe(404);
    expect((await admin.del(`/api/token-policies/${policy.id}`)).status).toBe(404);
  });
});
