// InternalApi: an expected 409 from the TOTP enrolment is an answer (null), other errors throw.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InternalApi } from "../src/infrastructure/internal-api.js";

let status = 409;
let server: Server;
let api: InternalApi;
beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? JSON.stringify({ secret: "S", otpauthUri: "otpauth://x" }) : JSON.stringify({ error: "x" }));
  }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  api = new InternalApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t".repeat(32), () => undefined, 5_000);
});
afterAll(() => server.close());

describe("InternalApi.mfaEnroll", () => {
  it("returns null when TOTP is already enabled (409)", async () => {
    status = 409;
    expect(await api.mfaEnroll("acc-1")).toBeNull();
  });

  it("returns the enrolment, and still throws on other errors", async () => {
    status = 200;
    expect(await api.mfaEnroll("acc-1")).toEqual({ secret: "S", otpauthUri: "otpauth://x" });
    status = 500;
    await expect(api.mfaEnroll("acc-1")).rejects.toThrow("HTTP 500");
    status = 409;
    await expect(api.mfaConfirm("acc-1", "123456")).rejects.toThrow("HTTP 409");
  });
});
