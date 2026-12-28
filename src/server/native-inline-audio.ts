import { nativeInputModalities } from "../codex/catalog/metadata";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import type { OcxProviderConfig } from "../types";

/**
 * AgentRadar (AGE-8509): a Chat request may carry an inline `input_audio` part to a plain native
 * ChatGPT Codex route only when the model's own pinned roster row lists audio (gpt-6.3-astra lists
 * text, image and audio). The part is forwarded in the Responses `input_audio` form codex-rs uses.
 * Every other route keeps the explicit refusal: a combo has its own union rule, a policy route
 * resolves its target later, and other Responses-wire providers never declared audio here.
 */
export function nativeRouteAcceptsInlineAudio(
  route: { combo?: unknown; routeKind?: string; provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "baseUrl">; modelId: string } | null | undefined,
): boolean {
  if (!route || route.combo !== undefined || route.routeKind === "policy") return false;
  if (!isCanonicalOpenAiForwardProvider(route.provider)) return false;
  return nativeInputModalities(route.modelId).includes("audio");
}
