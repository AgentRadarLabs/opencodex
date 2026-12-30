import type { OcxProviderConfig } from "../types";

/**
 * AGE-8746 (Vadym 31570, 12-21: «The same fix for grok must be on all other models and providers»): on an AgentRadar gateway a
 * step's web search runs on the key that served the step, not on another account. One row per provider whose company API key
 * can search the web itself; each search is billed to that key, so each row is off until its own switch is "1". The one sign-in
 * row (kimiSignIn) does the same for a subscription: it searches with the access token that served the step.
 * Routes that need no row: a ChatGPT (Codex) pin and an OpenAI key hand the client's web_search to the provider inside the step's
 * own request; a Claude pin searches on its own account; a Grok pin has OPENCODEX_AGENTRADAR_GROK_SEARCH.
 */
export const AGENTRADAR_KEY_SEARCH = {
  /** Anthropic's web_search tool: $10 per 1,000 searches plus the result tokens. */
  anthropic: { host: "api.anthropic.com", adapter: "anthropic", switch: "OPENCODEX_AGENTRADAR_ANTHROPIC_KEY_SEARCH" },
  /** Gemini's google_search grounding: $14 per 1,000 searches after the free monthly allowance. */
  gemini: { host: "generativelanguage.googleapis.com", adapter: "google", switch: "OPENCODEX_AGENTRADAR_GEMINI_KEY_SEARCH" },
  /** Raw search APIs on the same key (src/web-search/key-search-executor.ts); a search is billed to that key by its vendor. */
  deepseek: { host: "api.deepseek.com", adapter: "openai-chat", switch: "OPENCODEX_AGENTRADAR_DEEPSEEK_KEY_SEARCH" },
  moonshot: { host: "api.moonshot.ai", adapter: "openai-chat", basePath: "/v1", switch: "OPENCODEX_AGENTRADAR_MOONSHOT_KEY_SEARCH" },
  kimiCode: { host: "api.kimi.com", adapter: "openai-chat", basePath: "/coding/v1", switch: "OPENCODEX_AGENTRADAR_KIMI_CODE_KEY_SEARCH" },
  /** AGE-9400: the Kimi Code subscription sign-in, on the same endpoint with the step's OAuth access token and the Kimi client headers,
   * as the vendor's own CLI calls it. No price per call: it is part of the subscription. A `kimi-responses` step keeps the client's
   * web_search inside its own request and never gets here. */
  kimiSignIn: { host: "api.kimi.com", adapter: "openai-chat", basePath: "/coding/v1", signIn: true, switch: "OPENCODEX_AGENTRADAR_KIMI_SIGNIN_SEARCH" },
  /** Pay-as-you-go only: the coding-plan address shares the host but not the base path. */
  zhipu: { host: "open.bigmodel.cn", adapter: "openai-chat", basePath: "/api/paas/v4", switch: "OPENCODEX_AGENTRADAR_ZHIPU_KEY_SEARCH" },
  /** A separate chat call with OpenRouter's web plugin on the Exa engine, on the step's own model. */
  openrouter: { host: "openrouter.ai", adapter: "openai-chat", basePath: "/api/v1", switch: "OPENCODEX_AGENTRADAR_OPENROUTER_KEY_SEARCH" },
  /** Mistral's Conversations API with its web_search tool, one separate call on the step's own model. The vendor pages state no price per call, only connector tokens in the answer's usage. */
  mistral: { host: "api.mistral.ai", adapter: "openai-chat", basePath: "/v1", switch: "OPENCODEX_AGENTRADAR_MISTRAL_KEY_SEARCH" },
  /** Qwen on Alibaba Model Studio pay-as-you-go (never the coding plan or a token plan): the Responses endpoint with its web_search tool.
   * The vendor's web-search page prices a call per workspace scope, not per host, so the switches follow the page's price groups:
   * Singapore $10.00 per 1,000 calls (International scope) or $0.573411 (Global scope); Beijing $0.573411; Global scope regions $0.573411.
   * The host does not tell Singapore's scope: turn that switch on only for a workspace whose scope is known. */
  qwenSingapore: { hostSuffix: ".ap-southeast-1.maas.aliyuncs.com", adapter: "openai-chat", basePath: "/compatible-mode/v1", switch: "OPENCODEX_AGENTRADAR_QWEN_SINGAPORE_KEY_SEARCH" },
  qwenBeijing: { hostSuffix: ".cn-beijing.maas.aliyuncs.com", adapter: "openai-chat", basePath: "/compatible-mode/v1", switch: "OPENCODEX_AGENTRADAR_QWEN_BEIJING_KEY_SEARCH" },
  qwenGlobal: { hostSuffix: [".us-east-1.maas.aliyuncs.com", ".eu-central-1.maas.aliyuncs.com", ".ap-northeast-1.maas.aliyuncs.com", ".cn-hongkong.maas.aliyuncs.com"],
    adapter: "openai-chat", basePath: "/compatible-mode/v1", switch: "OPENCODEX_AGENTRADAR_QWEN_GLOBAL_KEY_SEARCH" },
} as const satisfies Record<string, KeySearchRow>;
/** Rows whose search is one separate request to a raw-search or chat API (everything but the two native executors). */
export type AgentRadarRawKeySearch = Exclude<AgentRadarKeySearch, "anthropic" | "gemini">;
/** A row has exactly one of host (an exact name) or hostSuffix (a region's workspace address, with exactly one workspace label in front of it:
 * only the vendor's documented shape "<WorkspaceId>.<region>.maas.aliyuncs.com", WorkspaceId like "llm-xxx", matches; see WORKSPACE_LABEL). */
type KeySearchRow = ({ host: string | readonly string[]; hostSuffix?: never } | { hostSuffix: string | readonly string[]; host?: never })
  & { adapter: string; switch: string; basePath?: string; signIn?: true };
/** The workspace id label the vendor's regions page documents ("llm-xxx"). Every other label (trial, coding, token-plan and the like) is refused. */
const WORKSPACE_LABEL = /^llm-[a-z0-9]+$/;
export type AgentRadarKeySearch = keyof typeof AGENTRADAR_KEY_SEARCH;

function pathOf(baseUrl: string | undefined): string | undefined {
  try { return baseUrl ? new URL(baseUrl).pathname.replace(/\/+$/, "") : undefined; } catch { return undefined; }
}

/** The raw-search and OpenRouter rows send to https on the default port only; a plain-http or ported address never matches them. */
function isPlainHttps(baseUrl: string | undefined): boolean {
  try { if (!baseUrl) return false; const u = new URL(baseUrl); return u.protocol === "https:" && u.port === ""; } catch { return false; }
}

function hostMatches(entry: KeySearchRow, host: string): boolean {
  if (([] as readonly string[]).concat(entry.host ?? []).includes(host)) return true;
  return ([] as readonly string[]).concat(entry.hostSuffix ?? []).some(suffix =>
    host.endsWith(suffix) && WORKSPACE_LABEL.test(host.slice(0, -suffix.length)));
}

function hostOf(baseUrl: string | undefined): string | undefined {
  try { return baseUrl ? new URL(baseUrl).hostname : undefined; } catch { return undefined; }
}

/** The row whose switch is on for a step served by this provider's own API key (or, for a signIn row, its OAuth sign-in), if any. Another provider that speaks the
 * same protocol (an Anthropic-compatible or Gemini-compatible address) never matches: only the provider's own address does.
 * A provider with a pool of two or more keys never matches either: its call may move to another key mid-turn (key failover starts
 * at two, paused keys included), and the search could not follow. A pool of one, which is how a saved key is stored, matches only
 * while that one entry is the key in use and is not paused. A signIn row reads no pool: its token is the one already on the step's
 * provider, and nothing here picks or refreshes an account. */
export function agentRadarKeySearch(provider: OcxProviderConfig): AgentRadarKeySearch | undefined {
  if (process.env.OPENCODEX_AGENTRADAR !== "1" || provider.disabled === true || !provider.apiKey) return undefined;
  const pool = provider.apiKeyPool ?? [];
  const keyMayMove = pool.length > 1 || (pool.length === 1 && (pool[0]!.disabled === true || pool[0]!.key !== provider.apiKey));
  const host = hostOf(provider.baseUrl);
  for (const [row, entry] of Object.entries(AGENTRADAR_KEY_SEARCH) as [AgentRadarKeySearch, KeySearchRow][]) {
    if ((entry.signIn ? provider.authMode !== "oauth" : provider.authMode !== "key" || keyMayMove)
      || provider.adapter !== entry.adapter || !host || !hostMatches(entry, host)
      || (entry.basePath !== undefined && pathOf(provider.baseUrl) !== entry.basePath) || (row === "gemini" && provider.googleMode === "vertex")
      || (row !== "anthropic" && row !== "gemini" && !isPlainHttps(provider.baseUrl))) continue;
    return process.env[entry.switch] === "1" ? row : undefined;
  }
  return undefined;
}
