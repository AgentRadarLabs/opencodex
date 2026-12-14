/** Response-header policy for managed Anthropic sends; no account or request payload data. */
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { credentialGeneration, getAccountCredential } from "./store";
import { anthropicModelFamily, type AnthropicModelFamily } from "./anthropic-model-family";
export type AnthropicRateLimitKind = "shared-quota" | "family-quota" | "transient-rate" | "request-scoped-unknown";
export type RateLimitHeaders = Pick<Headers, "get">;
export const ANTHROPIC_SHORT_RETRY_MS = 100;
export const ANTHROPIC_MAX_INLINE_THROTTLE_MS = 1_000;
/**
 * How long a transient pause keeps marking its account as only detoured from (#7813). A detour
 * awaits the alternate's credential and selection commit after the pause is set; a pause that
 * expires during those awaits must not turn the detour into a permanent rebinding.
 */
export const ANTHROPIC_DETOUR_GRACE_MS = 5 * 60_000;

/**
 * A unified refusal whose representative claim is the requested model's own weekly limit
 * (`seven_day_opus` on an Opus request) spends only that family; the shared windows are open.
 */
export function anthropicClaimedFamily(headers: RateLimitHeaders, model?: string): AnthropicModelFamily | undefined {
  const family = anthropicModelFamily(model);
  return family && headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected"
    && headers.get("anthropic-ratelimit-unified-representative-claim")?.trim() === `seven_day_${family.toLowerCase()}` ? family : undefined;
}

export function anthropicRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text || text.length > 128) return undefined;
  const at = /^\d+(?:\.\d+)?$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  return Number.isFinite(new Date(at).getTime()) && at > now ? Math.ceil(at - now) : undefined;
}

export function classifyAnthropic429(headers: RateLimitHeaders, now = Date.now(), model?: string): AnthropicRateLimitKind {
  const rejected = (window: string) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected";
  if (rejected("5h") || rejected("7d")) return "shared-quota";
  if (rejected("7d_oi") || anthropicClaimedFamily(headers, model)) return "family-quota";
  if (headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") return "shared-quota";
  // AgentRadar gateways keep the hosted contract: with no unified status at all, a 429 cools the
  // account (Retry-After, else the default) and rotates, rather than a same-account retry.
  if (process.env.OPENCODEX_AGENTRADAR === "1" && headers.get("anthropic-ratelimit-unified-status") === null) return "shared-quota";
  // Retry-After is an account-local admission pause, not proof of spent subscription quota.
  if (anthropicRetryAfterMs(headers.get("retry-after"), now) !== undefined
    || headers.get("anthropic-ratelimit-unified-status")?.trim() === "allowed") return "transient-rate";
  return "request-scoped-unknown";
}

/**
 * AgentRadar gateways only (Vadym 23379, "retry once on the same account+model"): the wait in ms for the
 * one same-account retry of a SHORT 429, else undefined. Short means no unified status (or "allowed"), no
 * rejected 5h/7d/7d_oi window, no claimed model family and no Retry-After above the inline throttle cap.
 * A rejected window, a long Retry-After or a rejected status keeps the hold-and-move path.
 */
export function anthropicAgentRadarShort429WaitMs(headers: RateLimitHeaders, now = Date.now(), model?: string): number | undefined {
  if (process.env.OPENCODEX_AGENTRADAR !== "1") return undefined;
  const unified = headers.get("anthropic-ratelimit-unified-status");
  if (unified !== null && unified.trim() !== "allowed") return undefined;
  const rejected = (window: string) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected";
  if (rejected("5h") || rejected("7d") || rejected("7d_oi") || anthropicClaimedFamily(headers, model)) return undefined;
  const retryAfter = anthropicRetryAfterMs(headers.get("retry-after"), now);
  if (retryAfter !== undefined && retryAfter > ANTHROPIC_MAX_INLINE_THROTTLE_MS) return undefined;
  return retryAfter ?? ANTHROPIC_SHORT_RETRY_MS;
}

/** Header-only facts of one 429 for the `[anthropic-429]` log line; no body text, only whitelisted values. */
export function describeAnthropic429(headers: RateLimitHeaders, now = Date.now(), model?: string): {
  kind: AnthropicRateLimitKind; unified: string; window: string; retryAfterS: string;
} {
  const rawUnified = headers.get("anthropic-ratelimit-unified-status")?.trim();
  const unified = rawUnified === undefined ? "none"
    : ["allowed", "allowed_warning", "rejected"].includes(rawUnified) ? rawUnified : "other";
  const rejected = (window: string) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected";
  const claim = headers.get("anthropic-ratelimit-unified-representative-claim")?.trim();
  const window = rejected("5h") ? "5h" : rejected("7d") ? "7d" : rejected("7d_oi") || anthropicClaimedFamily(headers, model) ? "family"
    : unified !== "rejected" ? "none" : claim === "five_hour" ? "5h" : claim === "seven_day" ? "7d" : claim?.startsWith("seven_day_") ? "family" : "none";
  const retryAfter = anthropicRetryAfterMs(headers.get("retry-after"), now);
  return { kind: classifyAnthropic429(headers, now, model), unified, window,
    retryAfterS: retryAfter === undefined ? "none" : String(Math.ceil(retryAfter / 1000)) };
}

function createAnthropicRatePolicy(instance: AnthropicInstanceId) {
  let pauses: Map<string, { until: number; generation: string }> | undefined;
  // Accounts paused within the detour grace window, by credential generation. Bounded by the
  // stored account set (one row per account) and pruned with the pauses.
  let recent: Map<string, { at: number; generation: string }> | undefined;
  function pauseAnthropicRateAdmission(accountId: string, until: number): void {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return;
    const now = Date.now();
    const generation = credentialGeneration(credential);
    const rows = pauses ??= new Map();
    for (const [id, pause] of rows) if (pause.until <= now) rows.delete(id);
    const previous = rows.get(accountId);
    rows.set(accountId, { until: Math.max(previous?.generation === generation ? previous.until : 0, until), generation });
    const marks = recent ??= new Map();
    for (const [id, mark] of marks) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) marks.delete(id);
    marks.set(accountId, { at: now, generation });
  }
  function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
    const pause = pauses?.get(accountId);
    if (!pause) return undefined;
    const credential = getAccountCredential(instance, accountId);
    if (pause.until <= now || !credential || credentialGeneration(credential) !== pause.generation) {
      pauses!.delete(accountId); return undefined;
    }
    return pause.until;
  }
  /** True while the account's latest transient pause is younger than the detour grace window. */
  function anthropicRatePausedRecently(accountId: string, now = Date.now()): boolean {
    const mark = recent?.get(accountId);
    if (!mark) return false;
    const credential = getAccountCredential(instance, accountId);
    if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS || !credential || credentialGeneration(credential) !== mark.generation) {
      recent!.delete(accountId); return false;
    }
    return true;
  }
  function clearAnthropicRatePauses(): void { pauses = undefined; recent = undefined; }
  function reconcileAnthropicRatePauses(context: GenerationContext): number {
    let removed = 0;
    for (const id of pauses?.keys() ?? []) {
      if (context.oauthAccountKeys.has(`${instance}\0${id}`)) continue;
      pauses!.delete(id); removed++;
    }
    for (const id of recent?.keys() ?? []) if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) recent!.delete(id);
    return removed;
  }
  function sweepExpiredAnthropicRatePauses(now = Date.now()): number {
    let removed = 0;
    for (const [id, pause] of pauses ?? []) if (pause.until <= now) { pauses!.delete(id); removed++; }
    for (const [id, mark] of recent ?? []) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) recent!.delete(id);
    return removed;
  }
  return Object.freeze({ instance, pauseAnthropicRateAdmission, anthropicRatePauseUntil, anthropicRatePausedRecently,
    clearAnthropicRatePauses, reconcileAnthropicRatePauses, sweepExpiredAnthropicRatePauses });
}
export type AnthropicRatePolicy = ReturnType<typeof createAnthropicRatePolicy>;
const instances = new Map<AnthropicInstanceId, AnthropicRatePolicy>();
export function anthropicRatePolicyFor(instance: AnthropicInstanceId): AnthropicRatePolicy {
  let facade = instances.get(instance);
  if (!facade) { facade = createAnthropicRatePolicy(instance); instances.set(instance, facade); }
  return facade;
}
export function reconcileAllAnthropicRatePauses(context: GenerationContext): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.reconcileAnthropicRatePauses(context);
  return removed;
}
export function sweepExpiredAllAnthropicRatePauses(now = Date.now()): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.sweepExpiredAnthropicRatePauses(now);
  return removed;
}
export function clearAllAnthropicRatePauses(): void {
  for (const facade of instances.values()) facade.clearAnthropicRatePauses();
}
export function pauseAnthropicRateAdmission(accountId: string, until: number): void {
  anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(accountId, until);
}
export function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
  return anthropicRatePolicyFor("anthropic").anthropicRatePauseUntil(accountId, now);
}
export function clearAnthropicRatePauses(): void { anthropicRatePolicyFor("anthropic").clearAnthropicRatePauses(); }
