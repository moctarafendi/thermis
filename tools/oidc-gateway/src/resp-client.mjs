// Minimal client for Valkey (or any server speaking the Redis protocol, RESP2): one connection,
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
 * connection). The connection is opened on first use and again after it dropped; a timed-out
 * command drops it, so replies can never be matched to the wrong command.
 */
export function createRespClient({ url, timeoutMs = 100, connectTimeoutMs = 1_000, tlsOptions = {} }) {
  const settings = parseStoreUrl(url);
  let socket = null;
  let buffer = Buffer.alloc(0);
  const pending = []; // { resolve, reject, timer }

  const failAll = (err) => {
    while (pending.length) {
      const p = pending.shift();
      clearTimeout(p.timer);
      p.reject(err);
    }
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
      const timer = setTimeout(() => drop(new Error(`cache store timed out after ${timeout} ms`)), timeout);
      pending.push({ resolve, reject, timer });
      socket.write(encodeCommand(args));
    });

  const connect = () => {
    const s = settings.tls
      ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host, ...tlsOptions })
      : net.connect({ host: settings.host, port: settings.port });
    s.setNoDelay(true);
    s.on("data", onData);
    s.on("error", (err) => socket === s && drop(err));
    s.on("close", () => socket === s && drop(new Error("cache store connection closed")));
    socket = s;
    // Queued first, so they run before any command of the caller.
    const setup = [];
    if (settings.password) setup.push(send(settings.username ? ["AUTH", settings.username, settings.password] : ["AUTH", settings.password], connectTimeoutMs));
    if (settings.db) setup.push(send(["SELECT", settings.db], connectTimeoutMs));
    // A refused AUTH must not leave an unauthenticated connection behind for the next command.
    return Promise.all(setup).catch((err) => {
      if (socket === s) drop(err);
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
      await ensure();
      if (!socket) throw new Error("cache store connection closed");
      return send(args, timeoutMs);
    },
    close() {
      drop(new Error("cache store client closed"));
    },
  };
}
