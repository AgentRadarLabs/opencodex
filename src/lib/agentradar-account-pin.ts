import type { OcxConfig } from "../types";
import { ADVISOR_INTERNAL_CAPABILITY_HEADER, isInternalCallCapability } from "./local-internal-call-capability";
import { SIDECAR_INTERNAL_CAPABILITY_HEADER } from "../server/advisor-admission-scope";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers-destination";

const ACCOUNT_PIN = Symbol.for("agentradar.accountPin");
/** `pick`: the AgentRadar server chose this account itself (the company's AI order), not a teammate pin (AGE-7734). */
export interface AgentRadarAccountPin { provider: "claude" | "codex" | "grok" | "kimi"; accountId: string; pick?: true }
type PinnedConfig = OcxConfig & { [ACCOUNT_PIN]?: AgentRadarAccountPin };
const servedAccounts = new WeakMap<object, string>();

/** Only the authenticated AgentRadar embedding bridge may supply these headers. */
export function agentRadarAccountPin(headers: Headers): AgentRadarAccountPin | null | undefined {
  const accountId = headers.get("x-agentradar-account-id");
  const provider = headers.get("x-agentradar-account-provider");
  if (accountId === null && provider === null) return undefined;
  if (process.env.OPENCODEX_AGENTRADAR !== "1" || !accountId || !/^[!-~]{1,256}$/.test(accountId)) return null;
  if (provider !== "claude" && provider !== "codex" && provider !== "grok" && provider !== "kimi") return null;
  return headers.get("x-agentradar-account-pick") === "1" ? { provider, accountId, pick: true } : { provider, accountId };
}

/** The paths whose pin the bridge may send. AGE-7846: image generation takes a ChatGPT (codex) pin only. */
export const AGENTRADAR_PIN_PATHS: readonly string[] = ["/v1/messages", "/v1/messages/count_tokens", "/v1/chat/completions", "/v1/responses", "/v1/images/generations"];

/** AGE-7846: with OPENCODEX_AGENTRADAR_PIN_REQUIRED=1 (off by default) a gateway refuses an unpinned POST to the model and image
 * paths the AgentRadar bridge forwards or could forward, so none of those calls picks an account from this copy's own file. Paths on
 * that list that cannot carry a pin are refused outright. */
const PIN_REQUIRED_PATHS: ReadonlySet<string> = new Set(["/v1/messages", "/v1/chat/completions", "/v1/responses", "/v1/responses/compact",
  "/v1/images/generations", "/v1/images/edits"]);
export function agentRadarPinMissing(method: string, pathname: string, headers: Headers): boolean {
  return process.env.OPENCODEX_AGENTRADAR === "1" && process.env.OPENCODEX_AGENTRADAR_PIN_REQUIRED === "1"
    && method === "POST" && PIN_REQUIRED_PATHS.has(pathname) && !headers.has("x-agentradar-account-id");
}

/** The request listener's one pin gate: a pin on a path that cannot honour it, or (pin-required) a call without one. This
 * process's own advisor and sidecar calls are never refused for a missing pin. Undefined = go on. */
export function agentRadarPinRefusal(method: string, pathname: string, headers: Headers): string | undefined {
  // AGE-10587: /v1/responses reads the pin on POST alone; its websocket upgrade (GET) would ignore it.
  if ((headers.has("x-agentradar-account-id") || headers.has("x-agentradar-account-provider"))
    && (!AGENTRADAR_PIN_PATHS.includes(pathname) || (pathname === "/v1/responses" && method !== "POST"))) {
    return "AgentRadar account pin is only honoured on /v1/messages, /v1/messages/count_tokens, /v1/chat/completions, POST /v1/responses and /v1/images/generations";
  }
  if (agentRadarPinMissing(method, pathname, headers) && !isInternalCallCapability(headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER))
    && !isInternalCallCapability(headers.get(SIDECAR_INTERNAL_CAPABILITY_HEADER))) {
    return "This AgentRadar gateway serves only calls pinned to an account";
  }
  return undefined;
}

export class AgentRadarPinRouteError extends Error {}

/** A pinned call takes only its own provider's sign-in route, never a combo; a ChatGPT (codex) pin moves the route onto that pool account. */
export function applyAgentRadarPinToRoute(pin: AgentRadarAccountPin, candidate: {
  combo?: unknown; providerName: string; codexAccountMode?: unknown; provider: { authMode?: string };
}): void {
  const allowed = !candidate.combo && (pin.provider === "codex"
    ? candidate.providerName === OPENAI_CODEX_PROVIDER_ID && candidate.codexAccountMode !== undefined && pin.accountId !== "__main__"
    : candidate.provider.authMode === "oauth"
      && candidate.providerName === (pin.provider === "claude" ? "anthropic" : pin.provider === "grok" ? "xai" : "kimi"));
  if (!allowed) throw new AgentRadarPinRouteError("AgentRadar pinned account cannot serve this route");
  if (pin.provider === "codex") Object.assign(candidate, { codexAccountMode: "pool", codexAccountId: pin.accountId, codexAccountNamespace: undefined });
}

export function agentRadarPin(config: OcxConfig): AgentRadarAccountPin | undefined {
  return (config as PinnedConfig)[ACCOUNT_PIN];
}

/**
 * AGE-8746 (Lobster's ruling 12-20 on Vadym's «Why can't we use Grok search for Grok model?»): a Grok pin's web search runs on xAI's
 * own search, on the pinned Grok account only. xAI bills $5 per 1,000 searches, a cost Vadym has not agreed to, so it is off unless
 * OPENCODEX_AGENTRADAR_GROK_SEARCH=1; off, a Grok pin's search is refused as before.
 */
export function agentRadarGrokSearchOn(): boolean {
  return process.env.OPENCODEX_AGENTRADAR_GROK_SEARCH === "1";
}

export function agentRadarPinnedConfig<T extends OcxConfig>(config: T, pin: AgentRadarAccountPin): T {
  return { ...config, [ACCOUNT_PIN]: pin,
    ...(pin.provider === "claude" ? { webSearchSidecar: { ...config.webSearchSidecar, backend: "anthropic" as const, anthropicInstance: "anthropic" as const } } : {}),
    // xAI's default search model, never one set for another backend; web search only: X search is a second paid xAI tool the
    // ruling does not cover, so a global X search setting never rides in, nor another backend's account or key.
    ...(pin.provider === "grok" && agentRadarGrokSearchOn()
      ? { webSearchSidecar: { ...config.webSearchSidecar, backend: "xai" as const, model: undefined, xSearch: undefined, exaApiKey: undefined,
        anthropicInstance: undefined, xaiAccountId: pin.accountId } } : {}) };
}

/** Whether a pinned request's web search plan runs on the pinned account itself (Claude on Anthropic; Grok on xAI when switched on;
 * Kimi on the sign-in search row, the only way a Kimi pin gets the "key" backend: the other rows require an API key). */
export function agentRadarPinSearchesOnItself(pin: AgentRadarAccountPin, backend: string): boolean {
  return (pin.provider === "claude" && backend === "anthropic") || (pin.provider === "kimi" && backend === "key") || (pin.provider === "grok" && backend === "xai" && agentRadarGrokSearchOn());
}

/** Request-local attribution only, never serialized into ordinary request logs. */
export function noteAgentRadarAccountDispatch(context: object, accountId: string, reason?: string, sessionKey?: string | null): void {
  if (process.env.OPENCODEX_AGENTRADAR !== "1") return;
  servedAccounts.set(context, accountId);
  if (reason) {
    const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 8);
    console.error(`[ar-acct] a=${digest(accountId)} r=${reason} s=${sessionKey ? digest(sessionKey) : "none"}`);
  }
}

export function withAgentRadarServedAccount(response: Response, context: object): Response {
  const accountId = servedAccounts.get(context);
  if (!accountId || process.env.OPENCODEX_AGENTRADAR !== "1") return response;
  response.headers.set("x-agentradar-served-account-id", accountId);
  return response;
}
