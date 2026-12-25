/**
 * AGE-4873: where a session's calls for one held model went. Memory only, bounded and swept like the
 * session binding, which a seat never changes.
 */
import { AnthropicSessionAffinityStore, anthropicAffinityDigest } from "./anthropic-session-affinity-store";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { getAccountSet } from "./store";

/** Injected by routing, which keeps this module off its import cycle. */
export interface AnthropicModelSeatAccounts {
  exhausted(accountId: string, model: string | undefined): boolean;
  held(accountId: string, model: string | undefined): boolean;
  ratePaused(accountId: string): boolean;
}

export class AnthropicModelSeatStore extends AnthropicSessionAffinityStore {
  constructor(private readonly seatInstance: AnthropicInstanceId, private readonly accounts: AnthropicModelSeatAccounts) {
    super(seatInstance, undefined, true);
  }

  private keyOf(session: string, model: string | undefined): string {
    return session && model ? anthropicAffinityDigest(this.seatInstance, `${session}\0${model}`) : "";
  }

  /** The seated account, while it can serve. An unusable seat is kept: the next pick is still a detour, not a new home. */
  pick(session: string, model: string | undefined, set: ReturnType<typeof getAccountSet>, now: number,
    usable: (accountId: string) => boolean): string | undefined {
    const key = this.keyOf(session, model);
    const seat = key ? this.get(key, set, now) : undefined;
    if (!seat || !usable(seat.accountId) || this.accounts.exhausted(seat.accountId, model)) return undefined;
    this.set(key, { ...seat, lastUsedAt: now }, set);
    return seat.accountId;
  }

  /** True when only this model moves (held on the bound account, or already seated): the session binding stays. */
  commit(session: string, model: string | undefined, accountId: string, boundAccountId: string | undefined): boolean {
    const key = this.keyOf(session, model);
    if (!key) return false;
    const seat = this.get(key);
    const detour = boundAccountId !== undefined && boundAccountId !== accountId
      && (seat !== undefined || this.accounts.held(boundAccountId, model));
    // A transient pause on the seat is no reason to move it, as for the session binding.
    if (seat && seat.accountId !== accountId && this.accounts.ratePaused(seat.accountId)) return detour;
    if (detour) this.set(key, { accountId, lastUsedAt: Date.now() });
    else if (seat && boundAccountId === accountId) this.delete(key);
    return detour;
  }
}
