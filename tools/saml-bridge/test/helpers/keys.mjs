// Throwaway RSA key pairs + self-signed certificates for tests (openssl, in a temp directory).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "saml-bridge-test-"));
const cache = new Map();

export function keyPair(name) {
  if (cache.has(name)) return cache.get(name);
  const cnf = join(dir, "openssl.cnf");
  // Own minimal config: OPENSSL_CONF may point at a missing file on developer machines.
  writeFileSync(cnf, "[req]\ndistinguished_name = dn\n[dn]\n");
  const key = join(dir, `${name}.key`);
  const crt = join(dir, `${name}.crt`);
  execFileSync(
    "openssl",
    ["req", "-config", cnf, "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${name}`, "-keyout", key, "-out", crt],
    {
      stdio: "ignore",
      env: { ...process.env, MSYS_NO_PATHCONV: "1" }, // Git Bash would turn /CN=... into a path
    },
  );
  const pair = { privateKey: readFileSync(key, "utf8"), signingCert: readFileSync(crt, "utf8"), keyFile: key, certFile: crt };
  cache.set(name, pair);
  return pair;
}

export const tempDir = dir;
