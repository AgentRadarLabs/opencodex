import { wasAccountAutoPaused } from "./account-auto-pause";
import { anthropicModelFamily, anthropicModelQuotaFor } from "./anthropic-model-quota";
/** Narrow pre-output account recovery, fenced to the bearer that physically sent the turn. */
import { readBoundedResponseBody } from "../lib/bounded-body";
import { anthropicClaimedFamily, classifyAnthropic429, anthropicRetryAfterMs, anthropicRatePolicyFor, anthropicAgentRadarShort429WaitMs, describeAnthropic429, ANTHROPIC_SHORT_RETRY_MS, ANTHROPIC_MAX_INLINE_THROTTLE_MS } from "./anthropic-rate-limit-policy";
import { agentRadarAccountLabel } from "../lib/agentradar-account-pin";
import { isNonReplayableResponse, sleepWithAbort } from "../lib/upstream-retry";
import { credentialGeneration, getAccountCredentialWithStatus, markAccountNeedsReauthIfGeneration } from "./store";
import type { OAuthAccessSnapshot } from "./index";
import type { OcxConfig } from "../types";
import type { AnthropicRouteDecision } from "./anthropic-model-routes";
import { anthropicRoutingFor } from "./anthropic-routing";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { readAnthropicExtraUsageRefusal, readAnthropicIdentityRefusal } from "../providers/anthropic-billing-refusal";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { captureAnthropicPhysicalSendOwnership, anthropicPhysicalSendOwnershipIsCurrent,
  type AnthropicPhysicalSendOwnership } from "./anthropic-send-ownership";

const responseCredentials = new WeakMap<Response, AnthropicPhysicalSendOwnership & { providerAccountUuid?: string; checkProviderUuid: boolean }>();
type RetryState = { firstAccountId: string; sameAccount: boolean; detour: boolean };
const retryStatesByInstance = new Map<AnthropicInstanceId, WeakMap<object, RetryState>>();
const verdicts = new WeakMap<Response, Promise<boolean | "org-disabled">>();
const identityVerdicts = new WeakMap<Response, Promise<boolean>>();
/** AgentRadar (Vadym 12-11): requests that already moved once after a revoked token; a second revoked account keeps its 401. */
const revokedTokenMoves = new WeakSet<object>();
/** AgentRadar (Vadym 23379): requests that already took their one same-account retry after a short 429; never a second. */
const shortRetryTaken = new WeakSet<object>();
/** One `[anthropic-429]` line per upstream 429 response, even when several consumers ask about it. */
const loggedRateLimits = new WeakSet<Response>();

/** Legacy compatibility only; physical callers must capture ownership before fetch and use ForSend. */
export function bindAnthropicRefusalCredential(response: Response, snapshot: OAuthAccessSnapshot, providerAccountUuid?: string): void {
  const owner = captureAnthropicPhysicalSendOwnership(snapshot);
  if (!owner) { responseCredentials.delete(response); return; }
  if (arguments.length >= 3) bindAnthropicRefusalCredentialForSend(response, owner, providerAccountUuid);
  else bindAnthropicRefusalCredentialForSend(response, owner);
}

/** Retain the pre-send owner even when stale; binding a returned response cannot renew its authority. */
export function bindAnthropicRefusalCredentialForSend(response: Response, owner: AnthropicPhysicalSendOwnership, providerAccountUuid?: string): void {
  responseCredentials.set(response, Object.freeze({ ...owner, providerAccountUuid, checkProviderUuid: arguments.length >= 3 }));
}

/** Preserve the original send proof across internal error normalization, without renewing it. */
export function carryAnthropicRefusalCredential(source: Response, target: Response): void {
  const sent = responseCredentials.get(source);
  if (sent) responseCredentials.set(target, sent);
}

/** Classify a replay by the credential that sent the refusal, even after store selection moves. */
export function anthropicRefusalCredentialChanged(response: Response, replacement: OAuthAccessSnapshot): boolean {
  const sent = responseCredentials.get(response);
  return !sent || sent.provider !== replacement.provider || sent.accountId !== replacement.accountId
    || sent.generation !== replacement.generation;
}

/** Recheck after body consumption: a late refusal cannot acquire a replacement login's authority. */
export function anthropicRefusalCredentialIsCurrent(response: Response, instance: AnthropicInstanceId, accountId: string): boolean {
  const sent = responseCredentials.get(response);
  if (!sent || sent.provider !== instance || sent.accountId !== accountId
    || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return false;
  const row = getAccountCredentialWithStatus(instance, accountId);
  return !!row && !row.paused && !row.needsReauth
    && (!sent.checkProviderUuid || row.credential.accountId === sent.providerAccountUuid);
}

async function isRevokedOAuthToken(response: Response, signal?: AbortSignal): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal, fatalUtf8: true });
    if (!body.displaySafe || body.truncated) return false;
    const payload: unknown = JSON.parse(body.text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || !("type" in payload) || payload.type !== "error" || !("error" in payload)) return false;
    const error = payload.error;
    return !!error && typeof error === "object" && !Array.isArray(error)
      && "type" in error && error.type === "authentication_error"
      && "message" in error && error.message === "OAuth access token has been revoked."
      && (!("code" in error) || error.code == null);
  } catch { return false; }
}

/** True for an account-scoped refusal; "org-disabled" when the organization turned subscription access off. */
async function isAccountRefusal(response: Response, signal?: AbortSignal): Promise<boolean | "org-disabled"> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    if (!body.displaySafe || body.truncated) return false;
    const payload: unknown = JSON.parse(body.text);
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("error" in payload)) return false;
    const error = payload.error;
    if (!error || typeof error !== "object" || Array.isArray(error) || !("type" in error) || !("message" in error)
      || typeof error.message !== "string") return false;
    // Whole-message patterns: request-policy/model/resource refusals and quoted diagnostics
    // must not acquire account authority merely by containing entitlement keywords.
    if ("code" in error && error.code != null
      && (typeof error.code !== "string" || !["subscription_required", "insufficient_quota", "permission_denied", "oauth_org_not_allowed"].includes(error.code))) return false;
    // The organization disabled subscription access: an account-scoped verdict, cooled like its siblings.
    if (error.type === "oauth_org_not_allowed" || ("code" in error && error.code === "oauth_org_not_allowed")) return "org-disabled";
    const message = error.message.trim();
    if (error.type === "permission_error" && /^(?:Your|This) organization has disabled Claude subscription access for Claude Code(?:\. Use an Anthropic API key instead, or ask your admin to enable access)?[.!]?$/i.test(message)) return "org-disabled";
    if (error.type === "permission_error" && /^(?:Your account does not have access to Claude Code|Your (?:Claude )?subscription (?:has expired|is (?:expired|inactive))|Your account does not have an active subscription)[.!]?$/i.test(message)) return true;
    return (error.type === "billing_error" || error.type === "permission_error")
      && /^Your credit balance is too low to access the Anthropic API\.(?: Please go to Plans & Billing to upgrade or purchase credits\.)?$/i.test(message);
  } catch {
    // Malformed, over-limit, interrupted and unreadable error bodies are never authority.
    return false;
  }
}

type RotateOptions = {
  config: OcxConfig;
  accountId: string;
  model?: string;
  sessionKey?: string | null;
  decision?: AnthropicRouteDecision | null;
  signal?: AbortSignal;
  canRetry: boolean;
  /** Shared by main, continuation and sidecar consumers of one logical request. */
  requestKey?: object;
  allow429Recovery?: boolean;
  allowAccountRefusal?: boolean;
  /** AgentRadar terminal re-ask (.27): of the account refusals only an org-disabled 403 rotates; no 401. */
  orgDisabledRefusalOnly?: boolean;
  /** Applies to alternate ranking only; the shared same-account throttle remains allowed. */
  excludedAccountIds?: ReadonlySet<string>;
  /** Native dispatch re-reads operator policy after asynchronous classification/waits. */
  currentDecision?: () => AnthropicRouteDecision | null;
};

/**
 * Values only from response headers, never body text; accounts are the 8-hex `[ar-acct]` labels.
 * AgentRadar gateways only: one line per upstream 429 that this account's own send received.
 */
function logAnthropic429(response: Response, sent: { accountId: string }, model: string | undefined, next: string | null): void {
  if (process.env.OPENCODEX_AGENTRADAR !== "1" || loggedRateLimits.has(response)) return;
  loggedRateLimits.add(response);
  const d = describeAnthropic429(response.headers, Date.now(), model);
  const action = next === null ? "return" : next === sent.accountId ? "retry-same" : "move";
  console.warn(`[anthropic-429] acct=${agentRadarAccountLabel(sent.accountId)} kind=${d.kind} unified=${d.unified} window=${d.window} retryAfterS=${d.retryAfterS} action=${action}`);
}

export async function rotateAnthropicAccountOnResponseForInstance(
  instance: AnthropicInstanceId,
  response: Response,
  options: RotateOptions,
): Promise<string | null> {
  const next = await rotateAnthropicAccountOnResponseInner(instance, response, options);
  if (response.status === 429 && !isNonReplayableResponse(response) && !wasAccountAutoPaused(response)) {
    const sent = responseCredentials.get(response);
    if (sent && sent.provider === instance && sent.accountId === options.accountId) logAnthropic429(response, sent, options.model, next);
  }
  return next;
}

async function rotateAnthropicAccountOnResponseInner(
  instance: AnthropicInstanceId,
  response: Response,
  options: RotateOptions,
): Promise<string | null> {
  if (options.signal?.aborted || isNonReplayableResponse(response)
    || configuredAnthropicInstance(options.config, instance) !== instance) return null;
  const sent = responseCredentials.get(response);
  if (!sent || sent.provider !== instance || sent.accountId !== options.accountId) return null;
  const routing = anthropicRoutingFor(instance);
  const { pauseAnthropicRateAdmission, anthropicRatePauseUntil } = anthropicRatePolicyFor(instance);
  const { recordAnthropicAccountRefusal, rotateAnthropicAccountOnRefusal,
    hasAnthropicFailoverQuorum, isAnthropicAccountPoolEnabled, pickAlternateAnthropicAccount } = routing;
  if (wasAccountAutoPaused(response)) {
    routing.clearAnthropicSessionAffinityForAccount(sent.accountId);
    if (!options.canRetry || options.signal?.aborted) return null;
    return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(),
      options.currentDecision ? options.currentDecision() : options.decision ?? null, options.model, options.excludedAccountIds);
  }
  const ownedCurrent = () => {
    if (configuredAnthropicInstance(options.config, instance) !== instance
      || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return undefined;
    const row = getAccountCredentialWithStatus(instance, sent.accountId);
    return row && !row.needsReauth && row.credential.access === sent.accessToken
      && credentialGeneration(row.credential) === sent.generation
      && (!sent.checkProviderUuid || row.credential.accountId === sent.providerAccountUuid) ? row : undefined;
  };
  let orgDisabled = false;
  if (response.status === 401) {
    if (options.allowAccountRefusal === false || options.orgDisabledRefusalOnly) return null;
    let verdict = verdicts.get(response);
    if (!verdict) { verdict = isRevokedOAuthToken(response, options.signal); verdicts.set(response, verdict); }
    if (!await verdict || options.signal?.aborted || !ownedCurrent()) return null;
    options.currentDecision?.();
    let marked: boolean;
    try {
      marked = await markAccountNeedsReauthIfGeneration(instance, sent.accountId, sent.generation, undefined, undefined, store => {
        const row = store[instance]?.accounts.find(account => account.id === sent.accountId);
        return !options.signal?.aborted && configuredAnthropicInstance(options.config, instance) === instance
          && anthropicPhysicalSendOwnershipIsCurrent(sent, store)
          && (!sent.checkProviderUuid || row?.credential.accountId === sent.providerAccountUuid);
      });
    } catch { return null; }
    if (!marked || configuredAnthropicInstance(options.config, instance) !== instance
      || !anthropicPhysicalSendOwnershipIsCurrent(sent)) return null;
    routing.clearAnthropicSessionAffinityForAccount(sent.accountId);
    if (!options.canRetry || options.signal?.aborted) return null;
    const once = process.env.OPENCODEX_AGENTRADAR === "1";
    if (once && (!options.requestKey || revokedTokenMoves.has(options.requestKey))) return null;
    const decision = options.currentDecision ? options.currentDecision() : options.decision ?? null;
    const next = pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), decision, options.model, options.excludedAccountIds);
    if (once && next !== null && options.requestKey) revokedTokenMoves.add(options.requestKey);
    return next;
  }
  if (response.status === 429) {
    const current = ownedCurrent();
    if (!current) return null;
    options.currentDecision?.();
    const kind = classifyAnthropic429(response.headers, Date.now(), options.model);
    // AgentRadar (Vadym 23379): a short 429 (no unified status or "allowed", no rejected window, no Retry-After
    // above the inline cap) is retried ONCE on the same account and model before any hold or move: a move is a cold cache.
    const shortWaitMs = anthropicAgentRadarShort429WaitMs(response.headers, Date.now(), options.model);
    if (shortWaitMs !== undefined && options.requestKey && !shortRetryTaken.has(options.requestKey)
      && options.canRetry && options.allow429Recovery !== false && !current.paused
      && (isAnthropicAccountPoolEnabled(options.config) || hasAnthropicFailoverQuorum())) {
      shortRetryTaken.add(options.requestKey);
      try { await sleepWithAbort(shortWaitMs, options.signal); } catch { return null; }
      const live = ownedCurrent();
      if (!live || live.paused || live.needsReauth || options.signal?.aborted
        || credentialGeneration(live.credential) !== sent.generation
        || sent.checkProviderUuid && live.credential.accountId !== sent.providerAccountUuid) return null;
      options.currentDecision?.();
      return sent.accountId;
    }
    if (kind === "family-quota") {
      // A claimed family has no 7d_oi header for the response recorder: record its exclusion here.
      const claimed = anthropicClaimedFamily(response.headers, options.model);
      if (claimed) {
        const reset = Number(response.headers.get("anthropic-ratelimit-unified-reset"));
        anthropicModelQuotaFor(instance).observeAnthropicFamilyQuota(sent.accountId, [{ label: claimed, scope: "model", percent: 100,
          rejected: true, passiveObservedAt: Date.now(), ...(reset > 0 && Number.isFinite(reset) ? { resetAt: reset * 1000 } : {}) }], Date.now());
      }
      if ((!claimed && anthropicModelFamily(options.model) !== "Fable") || !options.canRetry || options.allow429Recovery === false) return null;
      return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), (options.currentDecision ? options.currentDecision() : options.decision ?? null), options.model, options.excludedAccountIds);
    }
    if (kind !== "shared-quota") {
      if (!isAnthropicAccountPoolEnabled(options.config) && !hasAnthropicFailoverQuorum() && !current.paused) return null;
      const now = Date.now();
      const delay = anthropicRetryAfterMs(response.headers.get("retry-after"), now) ?? ANTHROPIC_SHORT_RETRY_MS;
      if (kind === "transient-rate") pauseAnthropicRateAdmission(sent.accountId, now + delay);
      if (!options.canRetry || options.allow429Recovery === false || !options.requestKey) return null;
      let retryStates = retryStatesByInstance.get(instance);
      if (!retryStates) { retryStates = new WeakMap(); retryStatesByInstance.set(instance, retryStates); }
      let state = retryStates.get(options.requestKey);
      if (!state) { state = { firstAccountId: sent.accountId, sameAccount: false, detour: false }; retryStates.set(options.requestKey, state); }
      // A concurrent committed selection may have moved the same-account proposal.
      if (state.firstAccountId !== sent.accountId) state.detour = true;
      const wait = Math.max(delay, (anthropicRatePauseUntil(sent.accountId) ?? now) - now);
      // AgentRadar gateways fail over at once, as the hosted contract did, instead of waiting in place.
      if (!state.sameAccount && wait <= ANTHROPIC_MAX_INLINE_THROTTLE_MS && !current.paused && process.env.OPENCODEX_AGENTRADAR !== "1") {
        state.sameAccount = true;
        // Millisecond rounding can wake just before this deadline; later extensions still bind.
        const retryAt = now + wait;
        try { await sleepWithAbort(wait, options.signal); } catch { return null; }
        const live = ownedCurrent();
        if (!live || live.paused || live.needsReauth || options.signal?.aborted
          || credentialGeneration(live.credential) !== sent.generation
          || sent.checkProviderUuid && live.credential.accountId !== sent.providerAccountUuid
          || anthropicRatePauseUntil(sent.accountId, Math.max(Date.now(), retryAt))) return null;
        options.currentDecision?.();
        return sent.accountId;
      }
      if (kind === "transient-rate" && !state.detour) {
        state.detour = true;
        return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), (options.currentDecision ? options.currentDecision() : options.decision ?? null), options.model, options.excludedAccountIds);
      }
      return null;
    }
    if (options.allow429Recovery === false) {
      options.currentDecision?.();
      recordAnthropicAccountRefusal(options.config, options.accountId, 429, response.headers.get("retry-after"), Date.now(), response.headers);
      return null;
    }
  } else {
    if (response.status === 400) {
      // Identity verification: mark the account for sign-in and pass the 400 through; marking is no
      // resend, so no alternate is picked and no second upstream call is made.
      let identity = identityVerdicts.get(response);
      if (!identity) { identity = readAnthropicIdentityRefusal(response, options.signal); identityVerdicts.set(response, identity); }
      if (await identity) {
        if (options.signal?.aborted || !ownedCurrent()) return null;
        try {
          if (await markAccountNeedsReauthIfGeneration(instance, sent.accountId, sent.generation, undefined, "verify_account", store => {
            const row = store[instance]?.accounts.find(account => account.id === sent.accountId);
            return !options.signal?.aborted && configuredAnthropicInstance(options.config, instance) === instance
              && anthropicPhysicalSendOwnershipIsCurrent(sent, store)
              && (!sent.checkProviderUuid || row?.credential.accountId === sent.providerAccountUuid);
          })) routing.clearAnthropicSessionAffinityForAccount(sent.accountId);
        } catch { /* the 400 still reaches the client */ }
        return null;
      }
    }
    // A 400 is otherwise account evidence only as Anthropic's exact spent-extra-usage envelope; any other
    // 400 is the request's own fault and would fail the same way on every account.
    if (response.status === 400 ? options.allow429Recovery === false : response.status !== 403 || options.allowAccountRefusal === false) return null;
    let verdict = verdicts.get(response);
    if (!verdict) {
      verdict = response.status === 400 ? readAnthropicExtraUsageRefusal(response, options.signal) : isAccountRefusal(response, options.signal);
      verdicts.set(response, verdict);
    }
    const refusal = await verdict;
    if (!refusal || options.signal?.aborted) return null;
    if (options.orgDisabledRefusalOnly && response.status === 403 && refusal !== "org-disabled") return null;
    // A late refusal must not cool a new credential stored while its body was being read.
    const current = ownedCurrent();
    if (!current || current.paused || current.needsReauth || credentialGeneration(current.credential) !== sent.generation
      || sent.checkProviderUuid && current.credential.accountId !== sent.providerAccountUuid) return null;
    orgDisabled = refusal === "org-disabled" && process.env.OPENCODEX_AGENTRADAR === "1";
  }
  const decision = options.currentDecision ? options.currentDecision() : options.decision;
  const status = response.status === 429 ? 429 : response.status === 400 ? 400 : 403;
  const next = options.canRetry
    ? rotateAnthropicAccountOnRefusal(options.config, options.accountId, status,
      response.headers.get("retry-after"), options.sessionKey, Date.now(), response.headers, decision, options.model, options.excludedAccountIds)
    : (recordAnthropicAccountRefusal(options.config, options.accountId, status,
      response.headers.get("retry-after"), Date.now(), response.headers), null);
  // AgentRadar gateways keep the hosted contract: an organization that turned subscription access off
  // will not come back by waiting, so after rotating the account needs a new login, not a retry per cooldown.
  if (orgDisabled) {
    try {
      await markAccountNeedsReauthIfGeneration(instance, sent.accountId, sent.generation, undefined, undefined,
        store => anthropicPhysicalSendOwnershipIsCurrent(sent, store));
    } catch { /* the cooldown above still applies */ }
  }
  return next;
}

/** Compatibility entrypoint: legacy consumers always recover inside the primary pool. */
export function rotateAnthropicAccountOnResponse(
  response: Response,
  options: Parameters<typeof rotateAnthropicAccountOnResponseForInstance>[2],
): Promise<string | null> {
  return rotateAnthropicAccountOnResponseForInstance("anthropic", response, options);
}
