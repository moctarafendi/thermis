// Hydra's token hook: called for every token Hydra issues (decision in domain/token-hook).
import { decideToken, type ClientPolicy, type HookSession, type TokenHookDecision } from "../../domain/token-hook/token-hook.js";
import type { LoginSupportRepository, TokenStatsRecorder } from "./ports.js";

/** Application settings change rarely; a change (e.g. disabling it) takes effect within this time. */
const POLICY_CACHE_MS = 5_000;

export class TokenHookService {
  private readonly policyCache = new Map<string, { at: number; value: ClientPolicy | null }>();

  constructor(
    private readonly repository: LoginSupportRepository,
    private readonly stats: TokenStatsRecorder,
  ) {}

  /** Decides on one token and counts it for the dashboard (denied or issued). */
  async decide(
    clientId: string,
    grantType: string,
    session: HookSession,
  ): Promise<{ decision: TokenHookDecision; policy: ClientPolicy | null }> {
    const policy = await this.policy(clientId);
    const decision = decideToken(policy, grantType, session);
    this.stats.record(clientId, grantType, decision.kind === "deny");
    return { decision, policy };
  }

  private async policy(clientId: string): Promise<ClientPolicy | null> {
    const hit = this.policyCache.get(clientId);
    if (hit && Date.now() - hit.at < POLICY_CACHE_MS) return hit.value;
    const value = await this.repository.findClientPolicy(clientId);
    this.policyCache.set(clientId, { at: Date.now(), value });
    return value;
  }
}
