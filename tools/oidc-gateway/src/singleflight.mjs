// Single-flight: concurrent callers asking for the same key share one call instead of each making
// their own. Used for token lookups (cache store reads, Hydra introspection), so a burst of requests
// for one token after its cache entry expired reaches Valkey or Hydra once, not once per request.

/**
 * `run(key, fn)` returns the promise of the call already in flight for `key`, or starts `fn()`.
 * The key is forgotten as soon as the call settles: nothing is cached here.
 */
export function createSingleFlight({ onCoalesced = () => {} } = {}) {
  const inflight = new Map();
  return {
    run(key, fn) {
      const running = inflight.get(key);
      if (running) {
        onCoalesced();
        return running;
      }
      const call = Promise.resolve()
        .then(fn)
        .finally(() => inflight.delete(key));
      inflight.set(key, call);
      return call;
    },
    get size() {
      return inflight.size;
    },
  };
}
