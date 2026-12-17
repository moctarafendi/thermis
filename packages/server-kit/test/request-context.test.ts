import http from "node:http";
import { describe, expect, it } from "vitest";
import { currentRequestId, requestIdFrom, requestIdMiddleware, runWithRequestId, serviceFetch } from "../src/request-context";

describe("request context", () => {
  it("accepts a safe incoming id, replaces anything else", () => {
    expect(requestIdFrom("abc-123_XYZ.9")).toBe("abc-123_XYZ.9");
    for (const bad of [undefined, "", "short", "x".repeat(65), "a b c d e f", "<script>alert</script>"])
      expect(requestIdFrom(bad)).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIdFrom(["first-id-1", "second"])).toBe("first-id-1");
  });

  it("middleware sets req.id, the response header and the context", async () => {
    const req: { headers: Record<string, string>; id?: unknown } = { headers: { "x-request-id": "incoming-id-1" } };
    const headers: Record<string, string> = {};
    let seen: string | undefined;
    await new Promise<void>((done) =>
      requestIdMiddleware()(req, { setHeader: (n: string, v: string) => (headers[n] = v) }, () => {
        setTimeout(() => {
          seen = currentRequestId(); // still there after an async hop
          done();
        }, 1);
      }),
    );
    expect(req.id).toBe("incoming-id-1");
    expect(headers["x-request-id"]).toBe("incoming-id-1");
    expect(seen).toBe("incoming-id-1");
    expect(currentRequestId()).toBeUndefined();
  });

  it("serviceFetch sends the current id and gives up after the timeout", async () => {
    const got: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      got.push(req.headers["x-request-id"] as string | undefined);
      if (req.url === "/slow") return; // never answers
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const f = serviceFetch({ timeoutMs: 200 });
    await runWithRequestId("trace-me-123", () => f(`${base}/fast`));
    await f(`${base}/fast`, { headers: { "x-request-id": "explicit-id-1" } });
    const start = Date.now();
    await expect(f(`${base}/slow`)).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(got.slice(0, 2)).toEqual(["trace-me-123", "explicit-id-1"]);
    server.closeAllConnections();
    server.close();
  });
});
