/**
 * The URL that makes Hydra authenticate the user again for the same authorization request.
 *
 * Used when Hydra holds a single sign-on session (`skip: true`) that was established with a sign-in
 * method the requesting application does not accept, for example a user who signed in through
 * Azure AD B2C and then opens the admin portal. Rather than dead-ending on "Access denied", the
 * browser is sent back to the original authorization request with `prompt=login`: Hydra then
 * ignores the existing session and shows this application's own sign-in options.
 *
 * Returns null when re-authentication cannot or must not be forced:
 * - the request already carries `prompt=login`, so asking again would loop;
 * - the client sent `prompt=none` and promised no user interface;
 * - the URL is not a Hydra authorization endpoint URL.
 */
export function reauthenticationUrl(requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (!/\/oauth2\/auth$/.test(url.pathname)) return null;
  const prompts = (url.searchParams.get("prompt") ?? "").split(/\s+/).filter(Boolean);
  if (prompts.includes("login") || prompts.includes("none")) return null;
  url.searchParams.set("prompt", [...prompts, "login"].join(" "));
  return url.href;
}
