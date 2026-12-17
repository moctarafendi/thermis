/** Minimal server-side templating with mandatory HTML escaping. */
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };
export const escapeHtml = (v: unknown) => String(v ?? "").replace(/[&<>"'`]/g, (c) => ESC[c]!);

export class Raw {
  constructor(readonly value: string) {}
}
export const raw = (v: string) => new Raw(v);

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => {
    const rendered = Array.isArray(v)
      ? v.map((x) => (x instanceof Raw ? x.value : escapeHtml(x))).join("")
      : v instanceof Raw
        ? v.value
        : v === false || v == null
          ? ""
          : escapeHtml(v);
    out += rendered + strings[i + 1]!;
  });
  return new Raw(out);
}

const ICON = raw(
  `<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M12 2 3.5 5.5v6.1c0 5 3.6 9.6 8.5 10.4 4.9-.8 8.5-5.4 8.5-10.4V5.5L12 2Zm0 2.2 6.5 2.7v4.7c0 4-2.8 7.7-6.5 8.4-3.7-.7-6.5-4.4-6.5-8.4V6.9L12 4.2Zm-1 4.3v4.2l-1.7-1.7-1.4 1.4L12 16.5l4.1-4.1-1.4-1.4-1.7 1.7V8.5h-2Z"/></svg>`,
);

export function layout(
  title: string,
  body: Raw,
  opts: { appName?: string | null; appLogo?: string | null; /** Public path prefix of this app ("" or "/auth"). */ basePath?: string } = {},
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} · Thermis</title>
<link rel="stylesheet" href="${escapeHtml(opts.basePath ?? "")}/static/styles.css">
</head>
<body>
<main class="shell">
  <div class="brand">${ICON.value}<span>Thermis</span></div>
  <section class="card">
    ${opts.appName ? `<div class="app">${opts.appLogo ? `<img src="${escapeHtml(opts.appLogo)}" alt="" width="40" height="40">` : `<div class="app-initial">${escapeHtml(opts.appName.charAt(0).toUpperCase())}</div>`}<div><div class="muted small">Continue to</div><div class="app-name">${escapeHtml(opts.appName)}</div></div></div>` : ""}
    ${body.value}
  </section>
  <footer class="muted small">Protected by your organisation's identity platform</footer>
</main>
</body>
</html>`;
}
