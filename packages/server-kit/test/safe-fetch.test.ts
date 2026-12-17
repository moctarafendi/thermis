import { describe, expect, it } from "vitest";
import { assertFetchableUrl, isPublicAddress, safeFetch, SafeFetchError } from "../src";

describe("SSRF guard", () => {
  it.each([
    ["127.0.0.1", false],
    ["10.1.2.3", false],
    ["172.16.0.1", false],
    ["192.168.1.1", false],
    ["169.254.169.254", false],
    ["100.64.0.1", false],
    ["0.0.0.0", false],
    ["::1", false],
    ["fd00::1", false],
    ["fe80::1", false],
    ["::ffff:127.0.0.1", false],
    ["224.0.0.1", false],
    ["20.190.160.1", true],
    ["2603:1006::1", true],
  ])("%s public=%s", (ip, ok) => expect(isPublicAddress(ip)).toBe(ok));

  it("rejects non-https, credentials, private IP literals and hosts outside the allow-list", () => {
    const codes = (u: string, o = {}) => {
      try {
        assertFetchableUrl(u, o);
        return "ok";
      } catch (e) {
        return (e as SafeFetchError).code;
      }
    };
    expect(codes("http://example.com")).toBe("SCHEME_NOT_ALLOWED");
    expect(codes("file:///etc/passwd")).toBe("SCHEME_NOT_ALLOWED");
    expect(codes("https://user:pw@example.com")).toBe("INVALID_URL");
    expect(codes("https://169.254.169.254/latest/meta-data")).toBe("ADDRESS_NOT_ALLOWED");
    expect(codes("https://[::1]/")).toBe("ADDRESS_NOT_ALLOWED");
    expect(codes("https://evil.com", { allowedHostSuffixes: ["microsoftonline.com"] })).toBe("HOST_NOT_ALLOWED");
    expect(codes("https://login.microsoftonline.com", { allowedHostSuffixes: ["microsoftonline.com"] })).toBe("ok");
    expect(codes("https://evilmicrosoftonline.com", { allowedHostSuffixes: ["microsoftonline.com"] })).toBe("HOST_NOT_ALLOWED");
    expect(codes("http://localhost:4444", { allowLoopbackHttp: true })).toBe("ok");
  });

  it("refuses hostnames that resolve to loopback at connect time (DNS rebinding)", async () => {
    // localtest.me resolves to 127.0.0.1 but is not an IP literal, so only the connect-time guard catches it.
    await expect(safeFetch("https://localtest.me/")).rejects.toMatchObject({ code: "ADDRESS_NOT_ALLOWED" });
  });
});
