import { runOutsideTurnReplay } from "../lib/turn-replay-gate";
/**
 * AGE-8746: ONE web search on the API key that serves the step, for the raw-search rows of AGENTRADAR_KEY_SEARCH
 * (src/lib/agentradar-native-search.ts) and OpenRouter's web plugin. Modelled on exa-executor.ts: one separate request, a
 * bounded read, a timeout, text plus sources, the key never logged. It is a single plain request: no retry, no other key or account,
 * and nothing here marks a key unhealthy, so a refused search never changes how the step's own calls are served.
 * Never throws; every error string passes redactSecretString with the literal key scrubbed.
 */
import { cancelBodyOnAbort, signalWithTimeout } from "../lib/abort";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { sidecarEnter } from "../lib/sidecar-tracker";
import { redactSecretString } from "../lib/redact";
import { agentRadarKeySearch, type AgentRadarRawKeySearch } from "../lib/agentradar-native-search";
import { resolveProviderApiKey } from "../providers/api-key-resolve";
import type { OcxProviderConfig } from "../types";
import { MAX_SIDECAR_RESPONSE_BYTES, type WebSearchSource } from "./parse";
import type { SidecarOutcome, SidecarSettings } from "./executor";

const RESULTS = 5;
const SNIPPET_CHARS = 1000;
/** Documented range of timeout_seconds on both Moonshot search endpoints is 1..60; the Kimi Code CLI sends 30. */
const vendorTimeoutSeconds = (ms: number) => Math.min(30, Math.max(1, Math.ceil(ms / 1000)));

function isRec(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

interface RawField { list: string; url: string; title: string; text: readonly string[]; date: string }
interface RawRow { label: string; path: string; body: (query: string, timeoutMs: number) => Record<string, unknown>; fields: RawField }

/** Request and answer shapes are the vendors' own pages (see tests/fixtures/external/<provider>/README.md). */
const RAW_ROWS: Record<Exclude<AgentRadarRawKeySearch, "openrouter">, RawRow> = {
  deepseek: { label: "deepseek", path: "/v1/tools/search",
    body: query => ({ query, count: RESULTS, need_content: false }),
    fields: { list: "results", url: "url", title: "title", text: ["summary", "snippet"], date: "date" } },
  moonshot: { label: "moonshot", path: "/v1/tools/search",
    body: (query, ms) => ({ text_query: query, limit: RESULTS, include_content: false, timeout_seconds: vendorTimeoutSeconds(ms) }),
    fields: { list: "search_results", url: "url", title: "title", text: ["snippet"], date: "date" } },
  kimiCode: { label: "kimi-code", path: "/coding/v1/search",
    body: (query, ms) => ({ text_query: query, limit: RESULTS, enable_page_crawling: false, timeout_seconds: vendorTimeoutSeconds(ms) }),
    fields: { list: "search_results", url: "url", title: "title", text: ["snippet"], date: "date" } },
  // search_intent is a required field on the vendor's page.
  zhipu: { label: "zhipu", path: "/api/paas/v4/web_search",
    body: query => ({ search_engine: "search_std", search_query: query, count: RESULTS, search_intent: false }),
    fields: { list: "search_result", url: "link", title: "title", text: ["content"], date: "publish_date" } },
};

/** Map a raw-search answer to a digest the routed model can synthesize from (same layout as the Exa digest). */
export function mapRawSearchResponse(row: Exclude<AgentRadarRawKeySearch, "openrouter">, payload: unknown): SidecarOutcome {
  const { label, fields } = RAW_ROWS[row];
  const list = isRec(payload) ? payload[fields.list] : undefined;
  if (!Array.isArray(list)) return { text: "", sources: [], error: `${label} sidecar returned a non-JSON or shapeless body` };
  const sources: WebSearchSource[] = [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const result of list) {
    const url = isRec(result) ? result[fields.url] : undefined;
    if (!isRec(result) || typeof url !== "string" || url.length === 0 || seen.has(url)) continue;
    seen.add(url);
    const rawTitle = result[fields.title];
    const title = typeof rawTitle === "string" && rawTitle.length > 0 ? rawTitle : url;
    sources.push({ url, ...(title !== url ? { title } : {}) });
    const body = fields.text.map(name => result[name]).find((v): v is string => typeof v === "string" && v.trim().length > 0);
    const date = result[fields.date];
    lines.push(`- ${title}${typeof date === "string" && date ? ` (${date.slice(0, 10)})` : ""}: ${body?.trim().slice(0, SNIPPET_CHARS) || "(no excerpt)"} [${url}]`);
  }
  if (lines.length === 0) return { text: "", sources: [], error: `${label} sidecar returned no results` };
  return { text: `Search results:\n${lines.join("\n")}`, sources };
}

/** Map an OpenRouter chat answer that used the web plugin: the model's text plus the plugin's url_citation annotations. */
export function mapOpenRouterSearchResponse(payload: unknown): SidecarOutcome {
  const choice = isRec(payload) && Array.isArray(payload.choices) ? payload.choices[0] : undefined;
  const message = isRec(choice) && isRec(choice.message) ? choice.message : undefined;
  if (!message) return { text: "", sources: [], error: "openrouter sidecar returned a non-JSON or shapeless body" };
  const sources: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const annotation of Array.isArray(message.annotations) ? message.annotations : []) {
    const cite = isRec(annotation) && annotation.type === "url_citation" && isRec(annotation.url_citation) ? annotation.url_citation : undefined;
    if (!cite || typeof cite.url !== "string" || cite.url.length === 0 || seen.has(cite.url)) continue;
    seen.add(cite.url);
    sources.push({ url: cite.url, ...(typeof cite.title === "string" && cite.title ? { title: cite.title } : {}) });
  }
  const text = typeof message.content === "string" ? message.content.trim() : "";
  if (!text) return { text: "", sources: [], error: "openrouter sidecar returned no results" };
  return { text, sources };
}

async function runKeySearchInHelperScope(
  query: string,
  provider: OcxProviderConfig,
  settings: SidecarSettings,
  abortSignal?: AbortSignal,
): Promise<SidecarOutcome> {
  const row = agentRadarKeySearch(provider);
  const key = resolveProviderApiKey(provider.apiKey);
  if (!row || row === "anthropic" || row === "gemini" || !key) return { text: "", sources: [], error: "key search is unavailable" };
  const label = row === "openrouter" ? "openrouter" : RAW_ROWS[row].label;
  // The executor KNOWS the secret: scrub the literal value before the pattern-based redaction.
  const scrub = (s: string) => redactSecretString(s.split(key).join("[redacted-key]"));
  // The host already matched the row's own address; the path is fixed per row, never taken from the saved address.
  let origin: string;
  try { origin = `https://${new URL(provider.baseUrl).hostname}`; } catch { return { text: "", sources: [], error: "key search is unavailable" }; }
  const url = row === "openrouter" ? `${origin}/api/v1/chat/completions` : `${origin}${RAW_ROWS[row].path}`;
  // The helper call is capped: one short answer, no stream, so a search cannot bill a long completion on the key.
  const body = row === "openrouter"
    ? { model: settings.model, messages: [{ role: "user", content: query }], max_tokens: 1024, stream: false,
      plugins: [{ id: "web", engine: "exa", max_results: RESULTS }] }
    : RAW_ROWS[row].body(query, settings.timeoutMs);
  const linkedSignal = signalWithTimeout(settings.timeoutMs, abortSignal);
  const sidecarExit = sidecarEnter("web-search");
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: linkedSignal.signal,
      redirect: "manual",
    });
    const detachBodyGuard = cancelBodyOnAbort(res.body, linkedSignal.signal);
    try {
      let bounded: Awaited<ReturnType<typeof readBoundedResponseBytes>> | null = null;
      try {
        bounded = await readBoundedResponseBytes(res, { maxBytes: MAX_SIDECAR_RESPONSE_BYTES, signal: linkedSignal.signal });
      } catch (e) {
        // A timeout or a caller abort ends the search; any other read error falls through to the shapeless-body outcome.
        if (linkedSignal.signal.aborted) throw linkedSignal.signal.reason instanceof Error ? linkedSignal.signal.reason : e;
      }
      if (bounded?.oversized) {
        return { text: "", sources: [], error: `${label} sidecar ${res.ok ? "response" : `HTTP ${res.status} response`} exceeded byte bound` };
      }
      const text = bounded ? new TextDecoder().decode(bounded.bytes) : "";
      // Scrub BEFORE truncating so a slice cannot leave a key prefix behind.
      if (!res.ok) return { text: "", sources: [], error: `${label} sidecar HTTP ${res.status}: ${scrub(text).slice(0, 200)}` };
      let payload: unknown = null;
      try { payload = JSON.parse(text); } catch { /* the mapper owns the stable malformed-body outcome */ }
      return row === "openrouter" ? mapOpenRouterSearchResponse(payload) : mapRawSearchResponse(row, payload);
    } finally {
      detachBodyGuard();
    }
  } catch (e) {
    const kind = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "connect_error";
    console.warn(`[web-search] ${label} key sidecar ${kind} (${Date.now() - t0}ms)`);
    return { text: "", sources: [], error: scrub(e instanceof Error ? e.message : String(e)) };
  } finally {
    sidecarExit();
    linkedSignal.cleanup();
  }
}

/** A search sidecar is a separate request: its refusals never seal the caller's turn (src/lib/turn-replay-gate.ts). */
export function runKeyWebSearch(...args: Parameters<typeof runKeySearchInHelperScope>): ReturnType<typeof runKeySearchInHelperScope> {
  return runOutsideTurnReplay(() => runKeySearchInHelperScope(...args));
}
