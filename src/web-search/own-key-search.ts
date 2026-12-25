/**
 * A search on the step's own API key (src/lib/agentradar-native-search.ts): when it gives nothing, the same query runs once on the
 * plan it replaced, and one log line says what happened. The line never carries the query, the key, an address or answer text.
 */
import type { AgentRadarKeySearch } from "../lib/agentradar-native-search";
import { redactSecretString } from "../lib/redact";
import type { AuxiliaryModelSend } from "../lib/request-execution-budget";
import { runAnthropicWebSearch } from "./anthropic-executor";
import { runWebSearch, type SidecarOutcome } from "./executor";
import { runGeminiWebSearch } from "./gemini-executor";
import type { SidecarPlan } from "./index";
import { runXaiWebSearch } from "./xai-executor";

export interface OwnKeySearchRun {
  row: AgentRadarKeySearch;
  fallback?: SidecarPlan;
  /** The loop's forward headers, used when the replaced plan's sign-in carries none of its own. */
  headers: Headers;
  signal?: AbortSignal;
  dispatchSidecarSend?: AuxiliaryModelSend;
}

type SearchResult = "ok" | "failed" | "empty";

/** The executors report "no results" as an error; both that and an answer with nothing in it are "empty". */
function resultOf(outcome: SidecarOutcome): SearchResult {
  if (outcome.error) return /returned no (results|text|candidates)$|produced no answer$/.test(outcome.error) ? "empty" : "failed";
  return outcome.text.trim() || outcome.sources.length > 0 ? "ok" : "empty";
}

async function neverThrows(search: () => Promise<SidecarOutcome>): Promise<SidecarOutcome> {
  try {
    return await search();
  } catch (e) {
    return { text: "", sources: [], error: `sidecar failed: ${redactSecretString(e instanceof Error ? e.message : String(e))}` };
  }
}

async function runReplacedSearch(query: string, plan: SidecarPlan, run: OwnKeySearchRun): Promise<SidecarOutcome> {
  const { settings } = plan;
  const { signal } = run;
  if (plan.backend === "openai" && plan.forwardSidecar) {
    const { provider, headers, recordOutcome, beforeDispatch } = plan.forwardSidecar;
    return runWebSearch(query, plan.hostedTool, provider, headers ?? run.headers, settings, signal, recordOutcome, beforeDispatch);
  }
  if (plan.backend === "anthropic" && plan.anthropicSidecar) {
    const { providerName, provider, config } = plan.anthropicSidecar;
    return runAnthropicWebSearch(query, providerName, provider, settings, signal, config, run.dispatchSidecarSend);
  }
  if (plan.backend === "xai" && plan.xaiSidecar) {
    return runXaiWebSearch(query, plan.xaiSidecar.providerName, plan.xaiSidecar.provider, settings, plan.xaiSearchOptions ?? {}, signal);
  }
  if (plan.backend === "gemini" && plan.geminiSidecar) {
    return runGeminiWebSearch(query, plan.geminiSidecar.providerName, plan.geminiSidecar.provider, settings, signal);
  }
  return { text: "", sources: [], error: `${plan.backend} backend selected without a resolved sidecar` };
}

export async function runOwnKeySearch(query: string, search: () => Promise<SidecarOutcome>, run: OwnKeySearchRun): Promise<SidecarOutcome> {
  const started = Date.now();
  let outcome = await neverThrows(search);
  const ms = Date.now() - started;
  const result = resultOf(outcome);
  const sources = outcome.sources.length;
  let fallback: SearchResult | "none" = "none";
  if (result !== "ok" && run.fallback && !run.signal?.aborted) {
    const plan = run.fallback;
    outcome = await neverThrows(() => runReplacedSearch(query, plan, run));
    fallback = resultOf(outcome);
  }
  console.warn(`[web-search] ${run.row} own-key search ${result}, ${sources} sources (${ms}ms), fallback ${fallback}`);
  return outcome;
}
