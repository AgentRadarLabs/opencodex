import { getModelMetadata } from "../generated/model-metadata";
import { modelRecordValue } from "../reasoning-effort";
import type { OcxProviderConfig } from "../types";

export function configuredGithubCopilotContextTier(provider: OcxProviderConfig, modelId: string): "default" | "long_context" | undefined {
  const tier = modelRecordValue(provider.modelContextTiers, modelId);
  return tier === "default" || tier === "long_context" ? tier : undefined;
}

/** Only the routed Copilot provider may receive this nonstandard upstream field. */
export function applyGithubCopilotContextTier(
  body: unknown, provider: OcxProviderConfig, modelId: string, providerName?: string,
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const tier = providerName === "github-copilot" ? configuredGithubCopilotContextTier(provider, modelId) : undefined;
  return tier === undefined ? body : { ...body, contextTier: tier };
}

export function githubCopilotCatalogContextWindow(
  providerName: string, provider: OcxProviderConfig, modelId: string, current: number | undefined,
): number | undefined {
  if (providerName !== "github-copilot" || configuredGithubCopilotContextTier(provider, modelId) !== "long_context") return current;
  // The tier choice alone is not evidence of a larger window. An exact per-model declaration
  // from the operator or captured registry is authoritative; it can also cap a live window.
  const supported = provider.modelContextWindows && Object.hasOwn(provider.modelContextWindows, modelId)
    ? provider.modelContextWindows[modelId] : undefined;
  return typeof supported === "number" && Number.isSafeInteger(supported) && supported > 0 ? supported : current;
}

// Bundled windows for the base model behind a Copilot row. The smallest one wins: this only fills
// a row whose live Copilot list carried no `capabilities.limits.max_context_window_tokens`, and a
// window larger than Copilot really serves would let a client overfill the prompt.
const COPILOT_FALLBACK_METADATA_PROVIDERS = ["openai-codex", "openai", "anthropic", "google", "xai"] as const;

/** Catalog-only fallback window for a Copilot model whose live list gave none (never changes a request). */
export function githubCopilotFallbackContextWindow(providerName: string, modelId: string): number | undefined {
  if (providerName !== "github-copilot" || modelId === "auto") return undefined;
  const base = modelId.slice(modelId.lastIndexOf("/") + 1);
  const windows = COPILOT_FALLBACK_METADATA_PROVIDERS
    .map(provider => getModelMetadata(provider, base)?.contextWindow)
    .filter((window): window is number => typeof window === "number" && Number.isSafeInteger(window) && window > 0);
  return windows.length > 0 ? Math.min(...windows) : undefined;
}

/** `auto` may route to any listed model, so its window is the smallest one the live list carries. */
export function githubCopilotAutoContextWindow(rows: ReadonlyArray<{ id: string; contextWindow?: number }>): number | undefined {
  const windows = rows
    .filter(row => row.id !== "auto" && typeof row.contextWindow === "number" && row.contextWindow > 0)
    .map(row => row.contextWindow!);
  return windows.length > 0 ? Math.min(...windows) : undefined;
}
