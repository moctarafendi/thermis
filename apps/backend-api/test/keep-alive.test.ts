import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { INTERNAL_KEEP_ALIVE_MS, outlastClientKeepAlive } from "../src/lib/keep-alive.js";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))));

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

const request = "POST /internal/v1/hooks/token HTTP/1.1\r\nHost: api\r\nContent-Length: 2\r\n\r\n{}";

/** Writes one request on the socket and resolves with the status line, or "closed" if the server hung up. */
function send(socket: Socket): Promise<string> {
  return new Promise((resolve) => {
    const onData = (b: Buffer) => done(b.toString().split("\r\n")[0] ?? "");
    const done = (v: string) => {
      socket.off("data", onData).off("close", onClose).off("error", onClose);
      resolve(v);
    };
    const onClose = () => done("closed");
    socket.on("data", onData).once("close", onClose).once("error", onClose);
    if (socket.writable) socket.write(request);
    else done("closed");
  });
}

/**
 * A client like Hydra's (Go): reuses the idle connection after `idleMs`, without looking at the
 * server's Keep-Alive hint.
 */
async function reuseAfterIdle(server: Server, idleMs: number): Promise<[string, string]> {
  const port = await listen(server);
  const socket = connect(port, "127.0.0.1");
  await new Promise((r) => socket.once("connect", r));
  const first = await send(socket);
  await new Promise((r) => setTimeout(r, idleMs));
  const second = await send(socket);
  socket.destroy();
  return [first, second];
}

const app = () => createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end("{}"));

describe("internal listener keep-alive", () => {
  it("outlasts Hydra's Go HTTP client, which keeps idle connections for 90 s", () => {
    expect(INTERNAL_KEEP_ALIVE_MS).toBeGreaterThan(90_000);
    const server = outlastClientKeepAlive(app());
    servers.push(server);
    expect(server.keepAliveTimeout).toBe(INTERNAL_KEEP_ALIVE_MS);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });

  it("without it, a client idle longer than the server finds the connection closed (the token hook fails)", async () => {
    const server = app();
    // Stands in for Node's default 5 s. Node closes the socket at keepAliveTimeout plus
    // keepAliveTimeoutBuffer (1 s by default in recent Node versions), so idle well past both.
    server.keepAliveTimeout = 200;
    server.keepAliveTimeoutBuffer = 0;
    expect(await reuseAfterIdle(server, 800)).toEqual(["HTTP/1.1 200 OK", "closed"]);
  });

  it("with it, the same idle connection still answers", async () => {
    const server = outlastClientKeepAlive(app(), 2_000);
    server.keepAliveTimeoutBuffer = 0;
    expect(await reuseAfterIdle(server, 800)).toEqual(["HTTP/1.1 200 OK", "HTTP/1.1 200 OK"]);
  });
});
