// Minimal client for Redis (or any server speaking the Redis protocol, RESP2): one connection,
// pipelined commands, AUTH/SELECT from the URL, TLS with rediss://. Only what the token cache needs:
// it is a cache, so there is no retry, no cluster and no pub/sub. Zero dependencies.
import net from "node:net";
import tls from "node:tls";

export class RespError extends Error {}

/** Encodes one command as a RESP array of bulk strings. */
export function encodeCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const a of args) {
    const s = String(a);
    out += `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  }
  return out;
}

/**
 * Parses one reply starting at `offset`. Returns { value, next } or null when `buf` does not yet
 * hold the whole reply. Error replies are returned as RespError values.
 */
export function parseReply(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd < 0) return null;
  const type = String.fromCharCode(buf[offset]);
  const line = buf.toString("utf8", offset + 1, lineEnd);
  const next = lineEnd + 2;
  switch (type) {
    case "+":
      return { value: line, next };
    case "-":
      return { value: new RespError(line), next };
    case ":":
      return { value: Number(line), next };
    case "$": {
      const len = Number(line);
      if (len < 0) return { value: null, next };
      if (buf.length < next + len + 2) return null;
      return { value: buf.toString("utf8", next, next + len), next: next + len + 2 };
    }
    case "*": {
      const count = Number(line);
      if (count < 0) return { value: null, next };
      const items = [];
      let at = next;
      for (let i = 0; i < count; i++) {
        const item = parseReply(buf, at);
        if (!item) return null;
        items.push(item.value);
        at = item.next;
      }
      return { value: items, next: at };
    }
    default:
      throw new RespError(`unexpected reply type ${JSON.stringify(type)}`);
  }
}

/** Connection settings from redis://[user:password@]host[:port][/db] (rediss:// = TLS). */
export function parseStoreUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") throw new Error("CACHE_STORE_URL must start with redis:// or rediss://");
  const db = Number((u.pathname || "/0").slice(1) || 0);
  return {
    tls: u.protocol === "rediss:",
    host: u.hostname,
    port: Number(u.port || 6379),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    db: Number.isInteger(db) && db >= 0 ? db : 0,
  };
}

/**
 * `command(...args)` resolves with the reply (rejects on an error reply, a timeout or a dropped
 * connection). The connection is opened on first use and again after it dropped.
 *
 * Timeouts are told apart from a busy event loop: when this process was blocked (CPU saturated),
 * Node runs due timers before it reads sockets, so a reply that already arrived would look late.
 * A timer therefore checks once more after the pending I/O was read (setImmediate) before it
 * rejects. A command that really timed out is *abandoned*, not dropped: it stays in the queue so
 * its late reply is still matched to it (and discarded), and the other commands on the connection
 * carry on. Only a reply missing after `hardTimeoutMs`, or more than `maxAbandoned` abandoned
 * commands, drops the connection. Every command failed by one drop is rejected with the SAME error
 * object, so a caller can count a drop once (token-cache.mjs does). Opening the connection (and
 * AUTH/SELECT) counts against a command's own timeout, and an error before the connection was
 * established carries `connectFailed: true`: the store cannot be reached at all.
 */
export function createRespClient({
  url,
  timeoutMs = 100,
  hardTimeoutMs = 2_000,
  maxAbandoned = 1_000,
  connectTimeoutMs = 1_000,
  tlsOptions = {},
}) {
  const settings = parseStoreUrl(url);
  let socket = null;
  let buffer = Buffer.alloc(0);
  const pending = []; // { resolve, reject, timer, hardTimer, settled, abandoned }
  let abandoned = 0;

  const failAll = (err) => {
    while (pending.length) {
      const p = pending.shift();
      clearTimeout(p.timer);
      clearTimeout(p.hardTimer);
      if (!p.settled) {
        p.settled = true;
        p.reject(err);
      }
    }
    abandoned = 0;
  };

  const drop = (err) => {
    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      socket = null;
    }
    buffer = Buffer.alloc(0);
    failAll(err);
  };

  const onData = (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    let offset = 0;
    try {
      for (;;) {
        const reply = parseReply(buffer, offset);
        if (!reply) break;
        offset = reply.next;
        const p = pending.shift();
        if (!p) continue;
        clearTimeout(p.timer);
        clearTimeout(p.hardTimer);
        if (p.abandoned) {
          abandoned--; // its caller already got the timeout: the late reply is discarded
          continue;
        }
        p.settled = true;
        if (reply.value instanceof RespError) p.reject(reply.value);
        else p.resolve(reply.value);
      }
    } catch (err) {
      return drop(err);
    }
    buffer = offset >= buffer.length ? Buffer.alloc(0) : buffer.subarray(offset);
  };

  const send = (args, timeout) =>
    new Promise((resolve, reject) => {
      const p = { resolve, reject, timer: null, hardTimer: null, settled: false, abandoned: false };
      p.timer = setTimeout(() => {
        // Read whatever already arrived (poll phase) before calling this a timeout (check phase).
        setImmediate(() => {
          if (p.settled) return;
          p.settled = true;
          p.abandoned = true;
          abandoned++;
          reject(Object.assign(new Error(`cache store timed out after ${timeout} ms`), { timeout: true }));
          if (abandoned > maxAbandoned) return drop(new Error(`cache store not answering (${abandoned} commands without reply)`));
          p.hardTimer = setTimeout(
            () => drop(new Error(`cache store did not answer within ${hardTimeoutMs} ms`)),
            Math.max(0, hardTimeoutMs - timeout),
          );
        });
      }, timeout);
      pending.push(p);
      socket.write(encodeCommand(args));
    });

  const connect = () => {
    const s = settings.tls
      ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host, ...tlsOptions })
      : net.connect({ host: settings.host, port: settings.port });
    s.setNoDelay(true);
    let established = false;
    s.once(settings.tls ? "secureConnect" : "connect", () => (established = true));
    s.on("data", onData);
    s.on("error", (err) => {
      if (socket !== s) return;
      if (!established) err.connectFailed = true;
      drop(err);
    });
    s.on("close", () => socket === s && drop(new Error("cache store connection closed")));
    socket = s;
    // Queued first, so they run before any command of the caller.
    const setup = [];
    if (settings.password)
      setup.push(send(settings.username ? ["AUTH", settings.username, settings.password] : ["AUTH", settings.password], connectTimeoutMs));
    if (settings.db) setup.push(send(["SELECT", settings.db], connectTimeoutMs));
    // A refused AUTH must not leave an unauthenticated connection behind for the next command.
    return Promise.all(setup).catch((err) => {
      if (socket === s) drop(err);
      if (err && typeof err === "object") err.connectFailed = true; // no usable connection was made
      throw err;
    });
  };

  let connecting = null;
  const ensure = async () => {
    if (socket && !socket.destroyed && !connecting) return;
    if (!connecting) {
      connecting = connect().finally(() => {
        connecting = null;
      });
    }
    await connecting;
  };

  return {
    async command(...args) {
      if (!socket || socket.destroyed || connecting) {
        // A caller never waits longer than its timeout for a connection being (re)opened.
        let timer;
        try {
          await Promise.race([
            ensure(),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(Object.assign(new Error(`cache store timed out after ${timeoutMs} ms (connecting)`), { timeout: true })),
                timeoutMs,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!socket) throw new Error("cache store connection closed");
      return send(args, timeoutMs);
    },
    close() {
      drop(new Error("cache store client closed"));
    },
  };
}
