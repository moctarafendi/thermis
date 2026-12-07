// `state` padding: Duende accepts an authorize request without `state`, Hydra rejects a `state`
// shorter than 8 characters. A missing/short state is padded before Hydra sees it and the padding
// is taken off again in the redirect back to the client (see the header of server.mjs).
import { randomBytes } from "node:crypto";

// Hydra (Fosite) minimum length of the `state` parameter.
const MIN_STATE_LENGTH = 8;
// Marks the padding appended to a short/missing state; unlikely to occur in a real state value.
const STATE_PAD_SEP = ".thermis-pad.";

/** Query string of an authorize request with a missing/short `state` padded up to Hydra's minimum. */
export const padState = (search) => {
  const params = new URLSearchParams(search);
  const state = params.get("state") ?? "";
  if (state.length >= MIN_STATE_LENGTH) return search;
  params.set("state", `${state}${STATE_PAD_SEP}${randomBytes(8).toString("hex")}`);
  return `?${params.toString()}`;
};

const unpad = (value) => {
  const i = value.indexOf(STATE_PAD_SEP);
  return i === -1 ? null : value.slice(0, i);
};

/** Removes the padding from the `state` of a redirect Location (query and fragment). */
export const restoreState = (location) => {
  if (typeof location !== "string" || !location.includes(STATE_PAD_SEP)) return location;
  let url;
  try {
    url = new URL(location);
  } catch {
    return location; // relative redirect (e.g. to the login app): carries no client state
  }
  const fix = (raw) => {
    const params = new URLSearchParams(raw);
    const original = unpad(params.get("state") ?? "");
    if (original === null) return null;
    if (original === "") params.delete("state");
    else params.set("state", original);
    return params.toString();
  };
  const q = fix(url.search);
  if (q !== null) url.search = q;
  const h = fix(url.hash.replace(/^#/, ""));
  if (h !== null) url.hash = h;
  return url.href;
};
