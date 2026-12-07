// Use cases for Hydra's signing keys (ID tokens and JWT access tokens).
import type { Actor } from "../../context.js";
import { KEY_SETS } from "../../domain/security/security.js";
import type { PublicJwk } from "../../hydra/hydra-admin.js";
import type { AuditTrail, SigningKeyStore } from "./ports.js";

export class SigningKeyService {
  constructor(
    private readonly keys: SigningKeyStore,
    private readonly auditTrail: AuditTrail,
  ) {}

  /** Every key of each set, the keys published in the JWKS, and where the JWKS is published. */
  async list(): Promise<{ sets: { set: string; keys: PublicJwk[] }[]; published: PublicJwk[]; jwksUri: string }> {
    const [sets, published] = await Promise.all([
      Promise.all(KEY_SETS.map(async (set) => ({ set, keys: await this.keys.getKeySet(set) }))),
      this.keys.publicJwks(),
    ]);
    const discovery = await this.keys.discovery();
    return { sets, published, jwksUri: discovery.jwks_uri };
  }

  /** Adds a new key to the set; Hydra signs with it from now on, older keys stay published. */
  async rotate(set: string, alg: string, actor: Actor): Promise<{ set: string; keys: PublicJwk[] }> {
    const keys = await this.keys.createKey(set, alg);
    await this.auditTrail.record(actor, { action: "signing_key.rotated", targetType: "key_set", targetId: set, targetName: set, details: { alg, kids: keys.map((k) => k.kid) } });
    return { set, keys };
  }
}
