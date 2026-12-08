import { test } from "node:test";
import assert from "node:assert/strict";
import { createTransactionStore } from "../src/transaction.mjs";

const cookieOf = (setCookie) => setCookie.split(";")[0];

test("round trip: the data comes back once, for the right state, and the cookie is cleared", () => {
  const store = createTransactionStore({ secret: "s".repeat(32) });
  const { state, setCookie } = store.begin({ sp: "https://sp", requestId: "_1", relayState: "/x" });
  assert.match(setCookie, /HttpOnly; SameSite=Lax; Secure/);
  assert.match(setCookie, /Path=\/saml\/oidc-callback/);
  const { data, clear } = store.finish(state, `other=1; ${cookieOf(setCookie)}`);
  assert.equal(data.requestId, "_1");
  assert.equal(data.relayState, "/x");
  assert.match(clear, /Max-Age=0/);
});

test("rejected: no cookie, another state, tampered value, another secret, expired", () => {
  let t = 0;
  const store = createTransactionStore({ secret: "s".repeat(32), lifetimeMs: 1000, secure: false, now: () => t });
  const { state, setCookie } = store.begin({ sp: "x" });
  assert.doesNotMatch(setCookie, /Secure/);
  assert.equal(store.finish(state, "").reason, "no_cookie");
  assert.equal(store.finish("", cookieOf(setCookie)).reason, "no_state");
  assert.equal(store.finish("another-state-value", cookieOf(setCookie)).data, null);
  const [name, value] = cookieOf(setCookie).split("=");
  const flipped = value.slice(0, -2) + (value.at(-2) === "A" ? "B" : "A") + value.at(-1);
  assert.equal(store.finish(state, `${name}=${flipped}`).reason, "invalid");
  assert.equal(createTransactionStore({ secret: "o".repeat(32), now: () => t }).finish(state, cookieOf(setCookie)).data, null);
  assert.ok(store.finish(state, cookieOf(setCookie)).data);
  t = 1001;
  assert.equal(store.finish(state, cookieOf(setCookie)).reason, "expired");
});

test("two sign-ins in parallel use two cookies", () => {
  const store = createTransactionStore({ secret: "s".repeat(32) });
  const a = store.begin({ n: 1 });
  const b = store.begin({ n: 2 });
  assert.notEqual(cookieOf(a.setCookie).split("=")[0], cookieOf(b.setCookie).split("=")[0]);
  const jar = `${cookieOf(a.setCookie)}; ${cookieOf(b.setCookie)}`;
  assert.equal(store.finish(a.state, jar).data.n, 1);
  assert.equal(store.finish(b.state, jar).data.n, 2);
});
