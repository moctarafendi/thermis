// /connect/endsession: Duende parity for a missing/blank id_token_hint (see the header of server.mjs).
import { ENDSESSION_PATH, ROUTES } from "./constants.mjs";
import { json, readBody } from "./http.mjs";

// Parameters Duende ignores when the end-session request carries no usable id_token_hint.
const HINTLESS_LOGOUT_DROP = Object.freeze(["id_token_hint", "post_logout_redirect_uri", "state"]);

/**
 * True when an end-session request has no usable id_token_hint (missing, empty or whitespace only,
 * in the query and in the form body) but carries one of the parameters Hydra refuses without it.
 * `query` and `form` are URLSearchParams (form may be null).
 */
export const isHintlessLogout = (query, form = null) => {
  const lists = [query, form].filter(Boolean);
  const hints = lists.flatMap((p) => p.getAll("id_token_hint"));
  if (hints.some((h) => h.trim() !== "")) return false;
  return lists.some((p) => HINTLESS_LOGOUT_DROP.some((name) => p.has(name)));
};

/** Removes the parameters Duende ignores on a hintless logout. Returns the names that were present. */
export const stripHintlessLogout = (params) => {
  const dropped = HINTLESS_LOGOUT_DROP.filter((name) => params.has(name));
  for (const name of dropped) params.delete(name);
  return dropped;
};

/**
 * A form-encoded POST body is read (max MAX_BODY_BYTES) so its parameters can be checked as well;
 * any other request is forwarded unchanged.
 */
export function createEndSessionHandler({ proxy, log }) {
  return async (req, res, url, origin, bufferedBody) => {
    const query = new URLSearchParams(url.search);
    const contentType = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    let body = bufferedBody;
    let form = null;
    if (req.method === "POST" && contentType === "application/x-www-form-urlencoded") {
      if (body === null) {
        try {
          body = await readBody(req);
        } catch (err) {
          return json(res, err.status ?? 400, { error: "invalid_request", error_description: err.message });
        }
      }
      form = new URLSearchParams(body.toString("utf8"));
    }
    let search = url.search;
    if (isHintlessLogout(query, form)) {
      const dropped = new Set(stripHintlessLogout(query));
      const qs = query.toString();
      search = qs ? `?${qs}` : "";
      if (form) {
        for (const name of stripHintlessLogout(form)) dropped.add(name);
        body = Buffer.from(form.toString(), "utf8");
      }
      log({ level: "info", msg: "end session without id_token_hint: ignored parameters (Duende behaviour)", dropped: [...dropped] });
    }
    if (body !== null) {
      // The body is replayed from memory, possibly rewritten: announce its real length.
      req.headers["content-length"] = String(body.length);
      delete req.headers["transfer-encoding"];
    }
    proxy(req, res, ROUTES[ENDSESSION_PATH], search, origin, body, null);
  };
}
