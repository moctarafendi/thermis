import { describe, expect, it, vi } from "vitest";
import { leaveApp, redirectToLogin } from "./navigation";

const fakeLocation = (pathname: string, search = "") => ({ pathname, search, assign: vi.fn() });

describe("navigation", () => {
  it("redirectToLogin: a full page load to /login that comes back to the current page and query", () => {
    const location = fakeLocation("/applications/abc", "?tab=permissions&q=a b");
    redirectToLogin(location);
    expect(location.assign).toHaveBeenCalledWith("/login?returnTo=%2Fapplications%2Fabc%3Ftab%3Dpermissions%26q%3Da%20b");
  });

  it("leaveApp: a full page load to the given address", () => {
    const location = fakeLocation("/");
    leaveApp("/login", location);
    expect(location.assign).toHaveBeenCalledWith("/login");
  });
});
