import { randomBytes } from "node:crypto";

/**
 * Helpers that reproduce how ASP.NET Core (the Duende host) shapes requests and responses, so that
 * callers of the Duende-compatible endpoints (/api/PasswordHistory, /Account/*) see no difference.
 */

/** ASP.NET model binding and Request.Query[] ignore the case of names. */
export function pickCaseInsensitive(source: unknown, name: string): unknown {
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(source)) if (key.toLowerCase() === wanted) return value;
  return undefined;
}

/** Request.Query["name"].ToString(): the value as a string ("" when absent). */
export function queryValue(query: unknown, name: string): string {
  const v = pickCaseInsensitive(query, name);
  if (Array.isArray(v)) return v.map(String).join(",");
  return typeof v === "string" ? v : "";
}

/**
 * System.Text.Json output for a DateTime of kind Local (Duende used DateTime.Now): local time of
 * this process (TZ) with its UTC offset, fractional seconds without trailing zeros,
 * e.g. 2026-12-03T15:33:00.12+07:00.
 */
export function dotnetLocalIso(date: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  const ms = date.getMilliseconds();
  const fraction = ms ? `.${p(ms, 3).replace(/0+$/, "")}` : "";
  return (
    `${p(date.getFullYear(), 4)}-${p(date.getMonth() + 1)}-${p(date.getDate())}` +
    `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}${fraction}` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}

/** Stand-in for HttpContext.TraceIdentifier ("<connection id>:<request number>"). */
export const traceIdentifier = () => `${randomBytes(6).toString("hex").toUpperCase()}:00000001`;

/** Duende `ErrorMessageClass` (property order as declared). */
export const errorMessage = (status: number, userMessage: string, code: string, requestId: string) => ({
  version: "1.0.0",
  status,
  userMessage,
  code,
  requestId,
});

/** ProblemDetails that [ApiController] produces for a bare status code result (e.g. Unauthorized()). */
export function problemDetails(status: 400 | 401 | 415 | 500, traceId: string) {
  const known = {
    400: ["https://tools.ietf.org/html/rfc7231#section-6.5.1", "Bad Request"],
    401: ["https://tools.ietf.org/html/rfc7235#section-3.1", "Unauthorized"],
    415: ["https://tools.ietf.org/html/rfc7231#section-6.5.13", "Unsupported Media Type"],
    500: ["https://tools.ietf.org/html/rfc7231#section-6.6.1", "An error occurred while processing your request."],
  } as const;
  const [type, title] = known[status];
  return { type, title, status, traceId };
}
