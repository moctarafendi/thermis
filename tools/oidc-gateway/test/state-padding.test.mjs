import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createGateway, padState, restoreState } from "../server.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const redirectUri = "https://circle.example/account/login-callback";

// Fake Hydra: like Fosite it refuses a `state` shorter than 8 characters, otherwise it redirects
// back to the client with the state it received.
const fakeHydra = (seen) =>
  http.createServer((req, res) => {
    const url = new URL(req.url, "http://hydra");
    seen.push(req.url);
    if (url.pathname !== "/oauth2/auth") return res.writeHead(404).end();
    const state = url.searchParams.get("state") ?? "";
    const sep = url.searchParams.get("response_mode") === "fragment" ? "#" : "?";
    const target = new URL(redirectUri);
    const params =
      state.length < 8
        ? new URLSearchParams({ error: "invalid_state", error_description: "too weak", state })
        : new URLSearchParams({ code: "abc123", state });
    res.writeHead(302, { location: sep === "#" ? `${redirectUri}#${params}` : `${target.href}?${params}` });
    res.end();
  });

const call = (base, path) =>
  new Promise((resolve, reject) => {
    http
      .get(base + path, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location }));
      })
      .on("error", reject);
  });

describe("padState / restoreState", () => {
  it("pads a missing or short state to at least 8 characters and leaves a long one alone", () => {
    assert.ok(new URLSearchParams(padState("?client_id=c")).get("state").length >= 8);
    assert.ok(new URLSearchParams(padState("?state=abc&client_id=c")).get("state").startsWith("abc.thermis-pad."));
    assert.equal(padState("?state=abcd1234&client_id=c"), "?state=abcd1234&client_id=c");
    assert.equal(new URLSearchParams(padState("?state=abc&client_id=c")).get("client_id"), "c");
  });

  it("restores the original state, or drops it when the client sent none", () => {
    const padded = new URLSearchParams(padState("?state=abc")).get("state");
    assert.equal(new URL(restoreState(`${redirectUri}?code=1&state=${encodeURIComponent(padded)}`)).searchParams.get("state"), "abc");
    const none = new URLSearchParams(padState("")).get("state");
    const u = new URL(restoreState(`${redirectUri}?code=1&state=${encodeURIComponent(none)}`));
    assert.equal(u.searchParams.has("state"), false);
    assert.equal(u.searchParams.get("code"), "1");
  });

  it("does not touch other redirects", () => {
    assert.equal(restoreState("https://x.example/cb?code=1&state=abcdefgh12"), "https://x.example/cb?code=1&state=abcdefgh12");
    assert.equal(restoreState("/auth/login?login_challenge=abc"), "/auth/login?login_challenge=abc");
  });
});

describe("gateway: authorize request without a usable state (Duende parity)", () => {
  const seen = [];
  let hydra, gateway, strict, base, strictBase;
  before(async () => {
    hydra = fakeHydra(seen);
    const hp = await listen(hydra);
    const cfg = { upstreamUrl: `http://127.0.0.1:${hp}`, adminUrl: "http://127.0.0.1:1", dynamicCors: false, log: () => {} };
    gateway = createGateway(cfg);
    strict = createGateway({ ...cfg, statePadding: false });
    base = `http://127.0.0.1:${await listen(gateway)}`;
    strictBase = `http://127.0.0.1:${await listen(strict)}`;
  });
  after(() => [hydra, gateway, strict].forEach((s) => s.close()));

  const q = (extra = "") =>
    `?redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&client_id=c&scope=openid&code_challenge=x&code_challenge_method=S256${extra}`;

  it("no state: Hydra gets a padded one, the client gets a clean redirect without state", async () => {
    const r = await call(base, `/connect/authorize${q()}`);
    assert.equal(r.status, 302);
    const loc = new URL(r.location);
    assert.equal(loc.searchParams.get("code"), "abc123");
    assert.equal(loc.searchParams.has("state"), false);
    assert.equal(loc.searchParams.has("error"), false);
    assert.ok(new URL(seen.at(-1), "http://h").searchParams.get("state").length >= 8);
  });

  it("empty state= behaves like a missing one", async () => {
    const loc = new URL((await call(base, `/connect/authorize${q("&state=")}`)).location);
    assert.equal(loc.searchParams.get("code"), "abc123");
    assert.equal(loc.searchParams.has("state"), false);
  });

  it("short state: the client gets exactly its own state back", async () => {
    const loc = new URL((await call(base, `/connect/authorize${q("&state=abc")}`)).location);
    assert.equal(loc.searchParams.get("code"), "abc123");
    assert.equal(loc.searchParams.get("state"), "abc");
  });

  it("a state of 8+ characters is forwarded untouched", async () => {
    const loc = new URL((await call(base, `/connect/authorize${q("&state=abcd1234efgh")}`)).location);
    assert.equal(loc.searchParams.get("state"), "abcd1234efgh");
    assert.ok(new URL(seen.at(-1), "http://h").searchParams.get("state") === "abcd1234efgh");
  });

  it("also applies to Hydra's native /oauth2/auth path and to fragment responses", async () => {
    assert.equal(new URL((await call(base, `/oauth2/auth${q("&state=abc")}`)).location).searchParams.get("state"), "abc");
    const frag = new URL((await call(base, `/connect/authorize${q("&response_mode=fragment")}`)).location);
    assert.equal(new URLSearchParams(frag.hash.slice(1)).has("state"), false);
    assert.equal(new URLSearchParams(frag.hash.slice(1)).get("code"), "abc123");
  });

  it("STATE_PADDING=false restores Hydra's strict behaviour (invalid_state)", async () => {
    const loc = new URL((await call(strictBase, `/connect/authorize${q()}`)).location);
    assert.equal(loc.searchParams.get("error"), "invalid_state");
  });
});
