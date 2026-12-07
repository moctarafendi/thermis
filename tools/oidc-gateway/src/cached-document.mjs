// A document fetched from Hydra and kept for `ttlMs`: one upstream fetch at a time (concurrent
// callers share it), and a failed refresh keeps serving the previous copy. Used for discovery and JWKS.

/**
 * `load()` produces the value. `ttlMs` <= 0 never stores it (every call loads). `onStale(err)` is
 * called when a refresh failed and the previous copy is served instead. Without a previous copy the
 * error is thrown to the caller.
 */
export function cachedDocument({ ttlMs, load, onStale = () => {} }) {
  let cache = null; // { value, at }
  let inflight = null;
  return async () => {
    if (cache && Date.now() - cache.at < ttlMs) return cache.value;
    inflight ??= load()
      .then((value) => {
        if (ttlMs > 0) cache = { value, at: Date.now() };
        return value;
      })
      .catch((err) => {
        if (!cache) throw err;
        onStale(err);
        return cache.value;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}
