import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SignInEventsDto, TokenUsageDto } from "@thermis/shared";
import type { AppContext } from "../src/context.js";
import { errorHandler } from "../src/http/middleware.js";
import { dashboardController } from "../src/api/controllers/dashboard.controller.js";
import { DashboardQueryService } from "../src/application/dashboard/dashboard-query.service.js";
import { PrismaDashboardReadModel } from "../src/infrastructure/persistence/prisma-dashboard.read-model.js";

/** Detail endpoints behind the dashboard "Sign-ins" and "Tokens issued" cards, with an in-memory db. */
const NOW = Date.now();
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000);
const events = [
  { id: "e1", type: "LOGIN_SUCCESS", clientId: "app-a", providerId: "p1", subject: "budi@ai.astra.co.id", reason: null, createdAt: iso(5) },
  {
    id: "e2",
    type: "LOGIN_FAILURE",
    clientId: "app-a",
    providerId: "p1",
    subject: "siti@ai.astra.co.id",
    reason: "Upstream sign-in failed",
    createdAt: iso(10),
  },
  {
    id: "e3",
    type: "LOGIN_REJECTED",
    clientId: "app-b",
    providerId: null,
    subject: null,
    reason: "Application is disabled",
    createdAt: iso(20),
  },
  { id: "e4", type: "LOGIN_SUCCESS", clientId: "unknown-client", providerId: null, subject: "x@y.z", reason: null, createdAt: iso(30) },
  {
    id: "e5",
    type: "CONSENT_GRANTED",
    clientId: "app-a",
    providerId: null,
    subject: "budi@ai.astra.co.id",
    reason: null,
    createdAt: iso(4),
  },
  { id: "old", type: "LOGIN_SUCCESS", clientId: "app-a", providerId: null, subject: "old@y.z", reason: null, createdAt: iso(60 * 30) },
];
const stats = [
  { clientId: "app-a", grantType: "authorization_code", bucketStart: new Date(Math.floor(NOW / 3600_000) * 3600_000), count: 5, denied: 1 },
  {
    clientId: "app-a",
    grantType: "authorization_code",
    bucketStart: new Date(Math.floor(NOW / 3600_000) * 3600_000 - 3600_000),
    count: 2,
    denied: 0,
  },
  { clientId: "app-a", grantType: "refresh_token", bucketStart: new Date(Math.floor(NOW / 3600_000) * 3600_000), count: 1, denied: 0 },
  {
    clientId: "app-gone",
    grantType: "client_credentials",
    bucketStart: new Date(Math.floor(NOW / 3600_000) * 3600_000),
    count: 9,
    denied: 3,
  },
];

type W = { createdAt?: { gte: Date }; type?: { in: string[] }; bucketStart?: { gte: Date }; OR?: Record<string, { contains: string }>[] };
const inWindow = (w: W, d: Date) => !w.createdAt || d >= w.createdAt.gte;
const matchEvents = (w: W) =>
  events.filter(
    (e) =>
      inWindow(w, e.createdAt) &&
      (!w.type || w.type.in.includes(e.type)) &&
      (!w.OR ||
        w.OR.some((c) =>
          Object.entries(c).some(([k, v]) =>
            String((e as never)[k] ?? "")
              .toLowerCase()
              .includes(v.contains.toLowerCase()),
          ),
        )),
  );

const db = {
  authEvent: {
    groupBy: async ({ where }: { where: W }) => {
      const m = new Map<string, number>();
      for (const e of matchEvents(where)) m.set(e.type, (m.get(e.type) ?? 0) + 1);
      return [...m].map(([type, _count]) => ({ type, _count }));
    },
    count: async ({ where }: { where: W }) => matchEvents(where).length,
    findMany: async ({ where, skip = 0, take = 100 }: { where: W; skip?: number; take?: number }) =>
      matchEvents(where)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(skip, skip + take),
  },
  oAuthClient: {
    findMany: async ({ where }: { where: { hydraClientId: { in: string[] } } }) =>
      [
        { hydraClientId: "app-a", application: { id: "11111111-1111-1111-1111-111111111111", name: "Circle" } },
        { hydraClientId: "app-b", application: { id: "22222222-2222-2222-2222-222222222222", name: "Portal B" } },
      ].filter((c) => where.hydraClientId.in.includes(c.hydraClientId)),
  },
  identityProvider: { findMany: async () => [{ id: "p1", name: "Azure AD (Astra)" }] },
  tokenIssuanceStat: {
    findMany: async ({ where }: { where: W }) => stats.filter((s) => !where.bucketStart || s.bucketStart >= where.bucketStart.gte),
  },
};

let server: Server;
let base: string;
const asAdmin =
  (permissions: string[]): express.RequestHandler =>
  (req, _res, next) => {
    req.admin = {
      id: "a",
      email: "a@x",
      displayName: "A",
      roles: [],
      permissions: new Set(permissions) as never,
      sessionId: "s",
      csrfToken: "c",
    };
    next();
  };
beforeAll(async () => {
  const ctx = { db, logger: { error() {} } } as unknown as AppContext;
  const hydra = { version: async () => null, discovery: async () => ({ issuer: "" }) };
  const dashboardRouter = (c: AppContext) => dashboardController(new DashboardQueryService(new PrismaDashboardReadModel(c.db), hydra));
  const app = express();
  app.use("/ok", asAdmin(["dashboard:read"]), dashboardRouter(ctx));
  app.use("/denied", asAdmin(["audit:read"]), dashboardRouter(ctx));
  app.use("/anon", dashboardRouter(ctx));
  app.use(errorHandler(ctx));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
const get = async <T>(path: string) => (await (await fetch(base + path)).json()) as T;

describe("GET /dashboard/sign-ins", () => {
  it("lists LOGIN_* events of the window, newest first, with application and provider names", async () => {
    const d = await get<SignInEventsDto>("/ok/sign-ins");
    expect(d.items.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e4"]); // no consent event, nothing older than 24h
    expect(d.total).toBe(4);
    expect(d.counts).toEqual({ success: 2, failure: 1, rejected: 1 });
    const [e1, e2, e3, e4] = d.items;
    expect(e1).toMatchObject({
      outcome: "success",
      applicationName: "Circle",
      providerName: "Azure AD (Astra)",
      subject: "budi@ai.astra.co.id",
      reason: null,
    });
    expect(e2).toMatchObject({ outcome: "failure", reason: "Upstream sign-in failed" });
    expect(e3).toMatchObject({ outcome: "rejected", applicationName: "Portal B", providerName: null, reason: "Application is disabled" });
    expect(e4).toMatchObject({ clientId: "unknown-client", applicationName: null });
  });

  it("filters by outcome but keeps the counts of the whole window for the tabs", async () => {
    const d = await get<SignInEventsDto>("/ok/sign-ins?outcome=failure");
    expect(d.items.map((e) => e.id)).toEqual(["e2"]);
    expect(d.total).toBe(1);
    expect(d.counts).toEqual({ success: 2, failure: 1, rejected: 1 });
  });

  it("searches subject, reason and client id, and paginates", async () => {
    expect((await get<SignInEventsDto>("/ok/sign-ins?q=disabled")).items.map((e) => e.id)).toEqual(["e3"]);
    const p = await get<SignInEventsDto>("/ok/sign-ins?pageSize=2&page=2");
    expect(p.items.map((e) => e.id)).toEqual(["e3", "e4"]);
    expect(p.total).toBe(4);
  });

  it("widens the window with ?hours", async () => {
    const d = await get<SignInEventsDto>("/ok/sign-ins?hours=72");
    expect(d.items.map((e) => e.id)).toContain("old");
    expect(d.windowHours).toBe(72);
  });

  it("rejects an out-of-range window", async () => {
    expect((await fetch(`${base}/ok/sign-ins?hours=9999`)).status).toBe(422);
  });
});

describe("GET /dashboard/tokens", () => {
  it("aggregates counters per application and grant type, largest first", async () => {
    const d = await get<TokenUsageDto>("/ok/tokens");
    expect(d.total).toBe(17);
    expect(d.denied).toBe(4);
    expect(d.rows.map((r) => [r.clientId, r.grantType, r.count, r.denied])).toEqual([
      ["app-gone", "client_credentials", 9, 3],
      ["app-a", "authorization_code", 7, 1],
      ["app-a", "refresh_token", 1, 0],
    ]);
    expect(d.rows[0]).toMatchObject({ applicationName: null, applicationId: null });
    expect(d.rows[1]).toMatchObject({ applicationName: "Circle" });
    expect(d.series).toHaveLength(24);
    expect(d.series.reduce((a, s) => a + s.count, 0)).toBe(17);
  });
});

describe("permissions", () => {
  it("require dashboard:read", async () => {
    expect((await fetch(`${base}/denied/sign-ins`)).status).toBe(403);
    expect((await fetch(`${base}/denied/tokens`)).status).toBe(403);
    expect((await fetch(`${base}/anon/sign-ins`)).status).toBe(401);
  });
});
