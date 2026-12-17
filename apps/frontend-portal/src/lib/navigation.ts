/**
 * Leaving the signed-in app (session gone, signed out) is a full page load on purpose, not
 * router.push: it drops everything the tab holds for the previous session (the React Query cache with
 * its admin data, the CSRF token in memory), so none of it can show for whoever signs in next. It also
 * works outside React (lib/api.ts has no router).
 */
export function leaveApp(url: string, location: Pick<Location, "assign"> = window.location): void {
  location.assign(url);
}

/** To the sign-in page, coming back to the current page and query afterwards. */
export function redirectToLogin(location: Pick<Location, "assign" | "pathname" | "search"> = window.location): void {
  leaveApp(`/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`, location);
}
