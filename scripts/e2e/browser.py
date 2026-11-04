"""Tiny cookie-aware HTTP client that follows redirects manually, for end-to-end checks
of the OAuth2/OIDC flows without a real browser. Development tooling only."""
import http.cookiejar, re, urllib.parse, urllib.request, html

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None

class Browser:
    def __init__(self, rewrite=None):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar), NoRedirect)
        self.rewrite = rewrite or {}
        self.trail = []

    def _fix(self, url):
        for a, b in self.rewrite.items():
            if url.startswith(a):
                return b + url[len(a):]
        return url

    def request(self, url, data=None, method=None):
        url = self._fix(url)
        body = urllib.parse.urlencode(data).encode() if data is not None else None
        req = urllib.request.Request(url, data=body, method=method or ("POST" if body else "GET"))
        try:
            r = self.opener.open(req)
            return r.status, r.headers, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read().decode()

    def go(self, url, data=None, max_hops=15, stop=None):
        status, headers, body = self.request(url, data)
        hops = 0
        while status in (301, 302, 303, 307) and hops < max_hops:
            loc = urllib.parse.urljoin(self._fix(url), headers["Location"])
            self.trail.append((status, loc.split("?")[0]))
            if stop and stop(loc):
                return status, loc, body
            url = loc
            status, headers, body = self.request(url)
            hops += 1
        return status, url, body

def form_fields(page):
    fields = dict(re.findall(r'<input type="hidden" name="([^"]+)" value="([^"]*)"', page))
    return {k: html.unescape(v) for k, v in fields.items()}

def text(page):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", page)).strip()
