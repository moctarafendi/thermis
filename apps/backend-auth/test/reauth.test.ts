import { describe, expect, it } from "vitest";
import { reauthenticationUrl } from "../src/domain/reauth.js";

const base =
  "http://localhost:4444/oauth2/auth?response_type=code&client_id=portal&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fcb&scope=openid&state=abc12345xyz";

describe("reauthenticationUrl", () => {
  it("adds prompt=login and keeps every other parameter", () => {
    const out = new URL(reauthenticationUrl(base)!);
    expect(out.searchParams.get("prompt")).toBe("login");
    expect(out.origin + out.pathname).toBe("http://localhost:4444/oauth2/auth");
    expect(out.searchParams.get("client_id")).toBe("portal");
    expect(out.searchParams.get("redirect_uri")).toBe("http://localhost:3000/cb");
    expect(out.searchParams.get("state")).toBe("abc12345xyz");
  });
  it("keeps other prompt values", () => {
    expect(new URL(reauthenticationUrl(`${base}&prompt=consent`)!).searchParams.get("prompt")).toBe("consent login");
  });
  it("does not loop when the request already forces login", () => {
    expect(reauthenticationUrl(`${base}&prompt=login`)).toBeNull();
    expect(reauthenticationUrl(`${base}&prompt=consent%20login`)).toBeNull();
  });
  it("respects prompt=none (the client promised no user interface)", () => {
    expect(reauthenticationUrl(`${base}&prompt=none`)).toBeNull();
  });
  it("only handles Hydra authorization URLs", () => {
    expect(reauthenticationUrl("https://evil.example/phish?x=1")).toBeNull();
    expect(reauthenticationUrl("not a url")).toBeNull();
  });
  it("works when Hydra is served under a path prefix", () => {
    expect(reauthenticationUrl("https://id.example.com/hydra/oauth2/auth?client_id=a")).toBe(
      "https://id.example.com/hydra/oauth2/auth?client_id=a&prompt=login",
    );
  });
});
