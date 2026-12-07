// Upstream concurrency limiter (UPSTREAM_MAX_INFLIGHT, see the header of server.mjs).

/**
 * Concurrency limiter: at most `max` holders at a time, others wait in FIFO order for at most
 * `queueTimeoutMs`. acquire() resolves to a release function, or null when the wait timed out.
 * `max` <= 0 disables it (acquire always succeeds at once).
 */
export function createLimiter(max, queueTimeoutMs) {
  if (!(max > 0)) return { acquire: async () => () => {}, stats: () => ({ active: 0, waiting: 0 }) };
  let active = 0;
  const queue = [];
  const grant = () => {
    active++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active--;
      const next = queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(grant());
      }
    };
  };
  return {
    acquire: () => {
      if (active < max) return Promise.resolve(grant());
      return new Promise((resolve) => {
        const entry = {
          resolve,
          timer: setTimeout(() => {
            const i = queue.indexOf(entry);
            if (i !== -1) queue.splice(i, 1);
            resolve(null);
          }, queueTimeoutMs),
        };
        queue.push(entry);
      });
    },
    stats: () => ({ active, waiting: queue.length }),
  };
}

export const busyError = () => Object.assign(new Error("upstream busy"), { busy: true });

/** Logs limiter rejections at most every 5 s, with the count since the last line. */
export function rejectionReporter(limiter, log) {
  let rejected = 0;
  let lastLog = 0;
  return (what) => {
    rejected++;
    if (Date.now() - lastLog < 5_000) return;
    log({ level: "warn", msg: "upstream busy: requests rejected", what, rejected, ...limiter.stats() });
    rejected = 0;
    lastLog = Date.now();
  };
}
