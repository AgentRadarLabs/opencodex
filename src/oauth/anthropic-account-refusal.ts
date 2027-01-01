import { wasAccountAutoPaused } from "./account-auto-pause";
import { anthropicModelFamily, anthropicModelQuotaFor } from "./anthropic-model-quota";
/** Narrow pre-output account recovery, fenced to the bearer that physically sent the turn. */
import { readBoundedResponseBody } from "../lib/bounded-body";
import { anthropicClaimedFamily, classifyAnthropic429, anthropicRetryAfterMs, anthropicRatePolicyFor, agentRadarShortPauseMs, ANTHROPIC_SHORT_RETRY_MS, ANTHROPIC_MAX_INLINE_THROTTLE_MS } from "./anthropic-rate-limit-policy";
import { isAutomaticReplayBlocked, isNonReplayableResponse, sleepWithAbort } from "../lib/upstream-retry";
import { logAnthropic429Kind } from "../lib/upstream-refusal-log";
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
/** AGE-10110: requests that took their one more try after a short pause, with the account they took it on; any later 429 is a limit. */
const shortPauseTaken = new WeakMap<object, string>();
/** AGE-10110: when the waiting calls of an account try again. No two share a second, as long as a second is free. */
const shortPauseTries = new Map<string, number[]>();
const SHORT_PAUSE_SPACING_MS = 1_000;
/** How much longer than its pause a call waits at most for a free second; with more calls than that, the rest take a random moment in it. */
const SHORT_PAUSE_LINE_MS = 10_000;

/** Whether a recovery spends one of the request's account moves: on an AgentRadar gateway one more try on the same account does not. */
export function countsAsAccountMove(from: string, to: string): boolean {
  return process.env.OPENCODEX_AGENTRADAR !== "1" || from !== to;
}

/** Waits for the pause and this call's own second after it. */
async function waitShortPause(account: string, pauseMs: number, now: number, signal?: AbortSignal): Promise<void> {
  const taken = (shortPauseTries.get(account) ?? []).filter(at => at + SHORT_PAUSE_SPACING_MS > now);
  const free = (at: number) => taken.every(other => Math.abs(other - at) >= SHORT_PAUSE_SPACING_MS);
  let at = now + pauseMs;
  for (const next of taken.map(other => other + SHORT_PAUSE_SPACING_MS).sort((a, b) => a - b)) if (!free(at) && next > at) at = next;
  if (at > now + pauseMs + SHORT_PAUSE_LINE_MS) at = now + pauseMs + Math.floor(Math.random() * SHORT_PAUSE_LINE_MS);
  shortPauseTries.set(account, [...taken, at]);
  try { await sleepWithAbort(at - now, signal); }
  finally {
    const left = (shortPauseTries.get(account) ?? []).filter(other => other + SHORT_PAUSE_SPACING_MS > Date.now());
    if (signal?.aborted && left.includes(at)) left.splice(left.indexOf(at), 1);
    if (left.length) shortPauseTries.set(account, left); else shortPauseTries.delete(account);
  }
}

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

/** Anthropic refusing one model for want of usage credits. The same code carries other sentences. */
async function isModelCreditsRefusal(response: Response, signal?: AbortSignal): Promise<boolean> {
  try {
    const body = await readBoundedResponseBody(response.clone(), { signal });
    if (!body.displaySafe || body.truncated) return false;
    const { error } = JSON.parse(body.text);
    return error.details.error_code === "credits_required"
      && /^Usage credits are required for this model[.!]?$/i.test(error.message.trim());
  } catch {
    return false;
  }
}

export async function rotateAnthropicAccountOnResponseForInstance(
  instance: AnthropicInstanceId,
  response: Response,
  options: {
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
  },
): Promise<string | null> {
  if (options.signal?.aborted
    || configuredAnthropicInstance(options.config, instance) !== instance) return null;
  const replayBlocked = isAutomaticReplayBlocked(response);
  if (replayBlocked && response.status !== 401 && (response.status !== 429 || isNonReplayableResponse(response))) return null;
  const sent = responseCredentials.get(response);
  if (!sent || sent.provider !== instance || sent.accountId !== options.accountId) return null;
  const routing = anthropicRoutingFor(instance);
  const { pauseAnthropicRateAdmission, anthropicRatePauseUntil } = anthropicRatePolicyFor(instance);
  const { recordAnthropicAccountRefusal, rotateAnthropicAccountOnRefusal,
    hasAnthropicFailoverQuorum, isAnthropicAccountPoolEnabled, pickAlternateAnthropicAccount } = routing;
  if (!replayBlocked && wasAccountAutoPaused(response)) {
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
  let onlyModel: string | undefined;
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
    if (replayBlocked || !options.canRetry || options.signal?.aborted) return null;
    const once = process.env.OPENCODEX_AGENTRADAR === "1";
    if (once && (!options.requestKey || revokedTokenMoves.has(options.requestKey))) return null;
    const decision = options.currentDecision ? options.currentDecision() : options.decision ?? null;
    const next = pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), decision, options.model, options.excludedAccountIds);
    if (once && next !== null && options.requestKey) revokedTokenMoves.add(options.requestKey);
    return next;
  }
  if (response.status === 429) {
    let current = ownedCurrent();
    if (!current) return null;
    if (options.model && classifyAnthropic429(response.headers, Date.now(), options.model) === "shared-quota"
      && await isModelCreditsRefusal(response, options.signal)) {
      // A credential replaced while the body was read gets no hold.
      current = ownedCurrent();
      if (options.signal?.aborted || !current) return null;
      onlyModel = options.model;
    }
    if (replayBlocked) {
      logAnthropic429Kind(classifyAnthropic429(response.headers, Date.now(), options.model), response.headers, { model: options.model, replayBlocked: true });
      // A genuine 429 can update its sending account without consulting recovery routing.
      recordAnthropicAccountRefusal(options.config, sent.accountId, 429,
        response.headers.get("retry-after"), Date.now(), response.headers, onlyModel);
      return null;
    }
    options.currentDecision?.();
    const kind = classifyAnthropic429(response.headers, Date.now(), options.model);
    const pauseMs = onlyModel ? undefined : agentRadarShortPauseMs(response.headers, kind, Date.now());
    const triedAgainOn = options.requestKey && shortPauseTaken.get(options.requestKey);
    const waits = pauseMs !== undefined && !triedAgainOn && !!options.requestKey && options.canRetry && options.allow429Recovery !== false
      && !current.paused;
    logAnthropic429Kind(kind, response.headers, { model: options.model, waitMs: waits ? pauseMs : undefined, again: triedAgainOn === sent.accountId });
    if (waits) {
      shortPauseTaken.set(options.requestKey!, sent.accountId);
      try { await waitShortPause(`${instance}\0${sent.accountId}`, pauseMs, Date.now(), options.signal); } catch { return null; }
      // The access token may have been renewed during the wait; the account must still be the same one.
      const live = getAccountCredentialWithStatus(instance, sent.accountId);
      if (!live || live.paused || live.needsReauth || live.credential.accountId !== current.credential.accountId
        || configuredAnthropicInstance(options.config, instance) !== instance || options.signal?.aborted) return null;
      const decision = options.currentDecision ? options.currentDecision() : options.decision ?? null;
      if (routing.getEligibleAnthropicAccounts(Date.now(), options.model).includes(sent.accountId)) return sent.accountId;
      // Another call's try showed a limit meanwhile, and that one is on record: nothing of this older refusal is written over it.
      return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), decision, options.model, options.excludedAccountIds);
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
      if (!state.sameAccount && !(kind === "request-scoped-unknown" && state.detour)
        && wait <= ANTHROPIC_MAX_INLINE_THROTTLE_MS && !current.paused && process.env.OPENCODEX_AGENTRADAR !== "1") {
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
      // AgentRadar gateways do not take upstream's detour on a 429 of unknown kind: it is no proof against the account (Vadym 23379).
      if ((kind === "transient-rate" || (kind === "request-scoped-unknown" && process.env.OPENCODEX_AGENTRADAR !== "1")) && !state.detour) {
        state.detour = true;
        if (kind === "request-scoped-unknown") state.sameAccount = true;
        return pickAlternateAnthropicAccount(options.config, sent.accountId, Date.now(), (options.currentDecision ? options.currentDecision() : options.decision ?? null), options.model, options.excludedAccountIds);
      }
      return null;
    }
    if (options.allow429Recovery === false) {
      options.currentDecision?.();
      recordAnthropicAccountRefusal(options.config, options.accountId, 429, response.headers.get("retry-after"), Date.now(), response.headers, onlyModel);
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
      response.headers.get("retry-after"), options.sessionKey, Date.now(), response.headers, decision, options.model, options.excludedAccountIds, onlyModel)
    : (recordAnthropicAccountRefusal(options.config, options.accountId, status,
      response.headers.get("retry-after"), Date.now(), response.headers, onlyModel), null);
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
