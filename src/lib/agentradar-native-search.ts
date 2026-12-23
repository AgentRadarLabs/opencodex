import type { OcxProviderConfig } from "../types";

/**
 * AGE-8746 (Vadym 31570, 12-21: «The same fix for grok must be on all other models and providers»): on an AgentRadar gateway a
 * step's web search runs on the key that served the step, not on another account. One row per provider whose company API key
 * can search the web itself; each search is billed to that key, so each row is off until its own switch is "1".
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
  /** Pay-as-you-go only: the coding-plan address shares the host but not the base path. */
  zhipu: { host: "open.bigmodel.cn", adapter: "openai-chat", basePath: "/api/paas/v4", switch: "OPENCODEX_AGENTRADAR_ZHIPU_KEY_SEARCH" },
  /** A separate chat call with OpenRouter's web plugin on the Exa engine, on the step's own model. */
  openrouter: { host: "openrouter.ai", adapter: "openai-chat", basePath: "/api/v1", switch: "OPENCODEX_AGENTRADAR_OPENROUTER_KEY_SEARCH" },
} as const;
/** Rows whose search is one separate request to a raw-search or chat API (everything but the two native executors). */
export type AgentRadarRawKeySearch = Exclude<AgentRadarKeySearch, "anthropic" | "gemini">;
interface KeySearchRow { host: string | readonly string[]; adapter: string; switch: string; basePath?: string }
export type AgentRadarKeySearch = keyof typeof AGENTRADAR_KEY_SEARCH;

function pathOf(baseUrl: string | undefined): string | undefined {
  try { return baseUrl ? new URL(baseUrl).pathname.replace(/\/+$/, "") : undefined; } catch { return undefined; }
}

/** The raw-search and OpenRouter rows send to https on the default port only; a plain-http or ported address never matches them. */
function isPlainHttps(baseUrl: string | undefined): boolean {
  try { if (!baseUrl) return false; const u = new URL(baseUrl); return u.protocol === "https:" && u.port === ""; } catch { return false; }
}

function hostOf(baseUrl: string | undefined): string | undefined {
  try { return baseUrl ? new URL(baseUrl).hostname : undefined; } catch { return undefined; }
}

/** The row whose switch is on for a step served by this provider's own API key, if any. Another provider that speaks the
 * same protocol (an Anthropic-compatible or Gemini-compatible address) never matches: only the provider's own address does.
 * A provider with a pool of two or more keys never matches either: its call may move to another key mid-turn (key failover starts
 * at two, paused keys included), and the search could not follow. A pool of one, which is how a saved key is stored, matches only
 * while that one entry is the key in use and is not paused. */
export function agentRadarKeySearch(provider: OcxProviderConfig): AgentRadarKeySearch | undefined {
  if (process.env.OPENCODEX_AGENTRADAR !== "1" || provider.authMode !== "key" || provider.disabled === true || !provider.apiKey) return undefined;
  const pool = provider.apiKeyPool ?? [];
  if (pool.length > 1 || (pool.length === 1 && (pool[0]!.disabled === true || pool[0]!.key !== provider.apiKey))) return undefined;
  const host = hostOf(provider.baseUrl);
  for (const [row, entry] of Object.entries(AGENTRADAR_KEY_SEARCH) as [AgentRadarKeySearch, KeySearchRow][]) {
    if (provider.adapter !== entry.adapter || !host || !([] as readonly string[]).concat(entry.host).includes(host)
      || (entry.basePath !== undefined && pathOf(provider.baseUrl) !== entry.basePath) || (row === "gemini" && provider.googleMode === "vertex")
      || (row !== "anthropic" && row !== "gemini" && !isPlainHttps(provider.baseUrl))) continue;
    return process.env[entry.switch] === "1" ? row : undefined;
  }
  return undefined;
}
