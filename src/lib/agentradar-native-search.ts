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
} as const;
export type AgentRadarKeySearch = keyof typeof AGENTRADAR_KEY_SEARCH;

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
  for (const [row, entry] of Object.entries(AGENTRADAR_KEY_SEARCH) as [AgentRadarKeySearch, (typeof AGENTRADAR_KEY_SEARCH)[AgentRadarKeySearch]][]) {
    if (provider.adapter !== entry.adapter || host !== entry.host || (row === "gemini" && provider.googleMode === "vertex")) continue;
    return process.env[entry.switch] === "1" ? row : undefined;
  }
  return undefined;
}
