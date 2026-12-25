/**
 * AGE-4873: where a session's calls for one held model went. Memory only, bounded and swept like the
 * session binding, which a seat never changes. Callers without a session key (session "") share one
 * seat per model once any model has moved, so the shared active account moving cannot alternate them.
 */
import { AnthropicSessionAffinityStore, anthropicAffinityDigest } from "./anthropic-session-affinity-store";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { getAccountSet } from "./store";

/** Injected by routing, which keeps this module off its import cycle. */
export interface AnthropicModelSeatAccounts {
  exhausted(accountId: string, model: string | undefined): boolean;
  held(accountId: string, model: string | undefined): boolean;
  /** Paused just now or recently for rate, and otherwise still able to serve the model. */
  briefPause(accountId: string, model: string | undefined): boolean;
}

export class AnthropicModelSeatStore extends AnthropicSessionAffinityStore {
  constructor(private readonly seatInstance: AnthropicInstanceId, private readonly accounts: AnthropicModelSeatAccounts) {
    super(seatInstance, undefined, true);
  }

  private keyOf(session: string, model: string | undefined): string {
    return model ? anthropicAffinityDigest(this.seatInstance, `${session}\0${model}`) : "";
  }

  /** The seated account, while it can serve. An unusable seat is kept: the next pick is still a detour, not a new home. */
  pick(session: string, model: string | undefined, set: ReturnType<typeof getAccountSet>, now: number,
    usable: (accountId: string) => boolean): string | undefined {
    const key = this.keyOf(session, model);
    const seat = key && this.size ? this.get(key, set, now) : undefined;
    if (!seat || !usable(seat.accountId) || this.accounts.exhausted(seat.accountId, model)) return undefined;
    this.set(key, { ...seat, lastUsedAt: now }, set);
    return seat.accountId;
  }

  /** Is the account a keyless caller is on (its seat, else the active one) pausing for rate? */
  keylessPaused(model: string | undefined, set: ReturnType<typeof getAccountSet>, now: number, activeId: string): boolean {
    const key = this.keyOf("", model);
    return !!key && this.accounts.briefPause((this.size ? this.get(key, set, now)?.accountId : undefined) ?? activeId, model);
  }

  /**
   * `from` is the session's bound account, or for a keyless caller the previously active one.
   * True when only this model moves (held there, or already seated): the session binding stays.
   */
  commit(session: string, model: string | undefined, accountId: string, from: string | undefined): boolean {
    const key = this.keyOf(session, model);
    if (!key) return false;
    const seat = this.size ? this.get(key) : undefined;
    const left = from !== undefined && from !== accountId && this.accounts.held(from, model);
    const detour = session !== "" && from !== undefined && from !== accountId && (seat !== undefined || left);
    // A transient pause on the seat is no reason to move a session, as for its binding. A keyless caller's
    // binding is the active account, which has already moved, so its seat follows.
    if (session && seat && seat.accountId !== accountId && this.accounts.briefPause(seat.accountId, model)) return detour;
    if (this.size) this.invalidate(); // Expired seats must not keep keyless callers seated.
    if (session ? detour : this.size > 0 || left) this.set(key, { accountId, lastUsedAt: Date.now() });
    else if (seat && from === accountId && !this.accounts.held(accountId, model)) this.delete(key);
    return detour;
  }
}
