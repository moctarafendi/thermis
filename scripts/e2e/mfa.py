"""TOTP step of a local sign-in for the E2E scripts (stdlib only). Development tooling only.

After POST /login/local the login app answers with the MFA page. First time: enrol (the secret is read
from the page and kept in scripts/e2e/.totp-secret, git-ignored). Afterwards: answer with a code."""
import base64, hashlib, hmac, os, re, struct, time

SECRET_FILE = os.path.join(os.path.dirname(__file__), ".totp-secret")
LOGIN = "http://localhost:3001"

def totp(secret, at=None):
    """RFC 6238: HMAC-SHA1, 6 digits, 30 s step."""
    s = secret.replace(" ", "").upper()
    key = base64.b32decode(s + "=" * (-len(s) % 8))
    counter = struct.pack(">Q", int((time.time() if at is None else at) // 30))
    h = hmac.new(key, counter, hashlib.sha1).digest()
    o = h[-1] & 0x0F
    return f"{(struct.unpack('>I', h[o:o + 4])[0] & 0x7FFFFFFF) % 1000000:06d}"

def complete_mfa(b, status, url, page, form_fields):
    """Takes the result of the password POST; returns the result after the MFA step (or unchanged if none)."""
    if "/login/mfa" not in url:
        return status, url, page
    m = re.search(r'<code class="secret">([^<]+)</code>', page)
    if m:  # enrolment
        secret = m.group(1).replace(" ", "")
        with open(SECRET_FILE, "w") as f:
            f.write(secret)
        status, url, page = b.go(f"{LOGIN}/login/mfa/enroll", {**form_fields(page), "code": totp(secret)})
        assert "recovery codes" in page.lower(), (status, url)
        return b.go(f"{LOGIN}/login/mfa/continue", form_fields(page))
    with open(SECRET_FILE) as f:  # verify
        secret = f.read().strip()
    result = b.go(f"{LOGIN}/login/mfa/verify", {**form_fields(page), "code": totp(secret)})
    if result[0] == 401:
        # A code is accepted once: right after enrolment (or a previous sign-in) the current 30 s step is
        # spent, so wait for the next one and try again.
        time.sleep(30 - time.time() % 30 + 1)
        result = b.go(f"{LOGIN}/login/mfa/verify", {**form_fields(result[2]), "code": totp(secret)})
    return result
