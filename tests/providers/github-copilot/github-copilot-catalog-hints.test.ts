import { beforeEach, describe, expect, test } from "bun:test";
import { captureProviderGather, type ModelsAuthResolver } from "../../../src/codex/catalog/gather-capture";
import { fetchProviderModelsWithAuth } from "../../../src/codex/catalog/provider-models";
import { clearModelCache } from "../../../src/codex/model-cache";
import { clearCopilotAutoModelsForTests, type CopilotModel } from "../../../src/providers/github-copilot-auto";
import type { OcxProviderConfig } from "../../../src/types";

const auth: ModelsAuthResolver = { kind: "observed",
  /** Resolve a synthetic observed catalog credential without consulting the user account store. */
  resolve: () => ({ apiKey: "synthetic-catalog-key", observed: true }) };
beforeEach(() => { clearModelCache("github-copilot"); clearCopilotAutoModelsForTests(); });

/** Build an account-permission catalog fixture with configured hints and retained selectors; expose discovery counts without making real network calls. */
function fixture(rows: CopilotModel[]) {
  let requests = 0;
  const provider: OcxProviderConfig = {
    adapter: "openai-chat", authMode: "key", baseUrl: "https://api.githubcopilot.com",
    models: ["live-model", "combo-model", "dropped-model"],
    retainModels: ["retained-model"],
    modelDisplayNames: { auto: "Configured Auto", "live-model": "Configured live" },
    modelContextWindows: { auto: 48_000, "live-model": 48_000, "retained-model": 40_000 },
    modelReasoningEfforts: { auto: ["low", "high"], "live-model": ["low", "high"] },
    modelCapabilities: { auto: { inputModalities: ["text", "image"] }, "live-model": { inputModalities: ["text", "image"] } },
    fetch: (async () => { requests++; return Response.json({ data: rows }); }) as typeof fetch,
  } as OcxProviderConfig;
  return { provider, requests: /** Report discovery sends without exposing or resetting fixture state. */ () => requests };
}
/** Gather the fixture through auth capture and combo retention with a fixed context cap, exercising the shared catalog path. */
async function gather(provider: OcxProviderConfig) {
  const captured = captureProviderGather("github-copilot", provider, auth, new Set(["combo-model"]));
  return fetchProviderModelsWithAuth(captured, 60_000, 32_000, auth);
}
/** Assert the projected display, context cap, reasoning, and modality hints on a gathered model. */
function expectHints(model: Awaited<ReturnType<typeof gather>>["models"][number], label: string) {
  expect(model.displayName).toBe(label);
  expect(model.contextWindow).toBe(32_000);
  expect(model.contextCap).toBe(32_000);
  expect(model.contextCapped).toBe(true);
  expect(model.reasoningEfforts).toEqual(["low", "high"]);
  expect(model.inputModalities).toEqual(["text", "image"]);
}

describe("Copilot catalog configuration projection", () => {
  test("static discovery retains configured models without inferring Auto-only permission", async () => {
    const { provider, requests } = fixture([]);
    provider.liveModels = false;
    const result = await gather(provider);
    expect(result.outcome.state).toBe("authoritative");
    expect(result.models.map(model => model.id)).not.toContain("auto");
    expect(requests()).toBe(0);
    expect(provider.models).toEqual(["live-model", "combo-model", "dropped-model"]);
    expect(provider.retainModels).toEqual(["retained-model"]);
  });

  test("detected Auto applies hints while saved retain/combo models stay out of the picker", async () => {
    const { provider, requests } = fixture([{ id: "live-model", model_picker_enabled: false }]);
    const result = await gather(provider);
    expect(result.models.map(model => model.id)).toEqual(["auto"]);
    expectHints(result.models[0]!, "Configured Auto");
    expect(requests()).toBe(1);
  });

  test("manual-capable discovery applies config hints/cap and retains explicit and combo selectors on warm reads", async () => {
      const { provider, requests } = fixture([{ id: "live-model", model_picker_enabled: true,
        context_length: 128_000, capabilities: { vision: false } }]);
      for (let read = 0; read < 2; read++) {
        const result = await gather(provider);
        expect(result.outcome.state).toBe("authoritative");
        expect(result.models.map(model => model.id)).toEqual(["live-model", "combo-model", "retained-model"]);
        expectHints(result.models[0]!, "Configured live");
        expect(result.models.find(model => model.id === "retained-model")?.contextWindow).toBe(32_000);
      }
      expect(requests()).toBe(1);
  });

  test("legacy discovery without permission metadata preserves the shared retention contract", async () => {
    const { provider } = fixture([{ id: "live-model", context_length: 128_000 }]);
    const result = await gather(provider);
    expect(result.models.map(model => model.id)).toEqual(["live-model", "combo-model", "retained-model"]);
    expectHints(result.models[0]!, "Configured live");
  });
});

describe("Copilot catalog context window fallback (AGE-7856)", () => {
  /** Gather one synthetic Copilot list with no configured windows and no context cap, so only the fallback decides. */
  async function gatherUncapped(rows: CopilotModel[], models: string[] = []) {
    const provider = { adapter: "openai-chat", authMode: "key", baseUrl: "https://api.githubcopilot.com", models,
      fetch: (async () => Response.json({ data: rows })) as typeof fetch } as OcxProviderConfig;
    const captured = captureProviderGather("github-copilot", provider, auth, new Set());
    return (await fetchProviderModelsWithAuth(captured, 60_000, undefined, auth)).models;
  }
  const limits = (tokens: number) => ({ limits: { max_context_window_tokens: tokens } });

  test("a live row without the limits field takes the bundled window of its base model, the live field still wins", async () => {
    const models = await gatherUncapped([
      { id: "gpt-5.6-sol", model_picker_enabled: true },
      { id: "gpt-5.3-codex", model_picker_enabled: true, capabilities: limits(200_000) },
      { id: "unknown-copilot-model", model_picker_enabled: true },
    ]);
    expect(models.find(model => model.id === "gpt-5.6-sol")?.contextWindow).toBe(373_000);
    expect(models.find(model => model.id === "gpt-5.3-codex")?.contextWindow).toBe(200_000);
    expect(models.find(model => model.id === "unknown-copilot-model")?.contextWindow).toBeUndefined();
  });

  test("a seed row the live list lacks takes the bundled window", async () => {
    const provider = { adapter: "openai-chat", authMode: "key", baseUrl: "https://api.githubcopilot.com",
      models: ["gpt-5.6-sol"], retainModels: ["gpt-5.6-sol"],
      fetch: (async () => Response.json({ data: [{ id: "gpt-5.3-codex", model_picker_enabled: true }] })) as typeof fetch } as OcxProviderConfig;
    const captured = captureProviderGather("github-copilot", provider, auth, new Set());
    const { models } = await fetchProviderModelsWithAuth(captured, 60_000, undefined, auth);
    expect(models.find(model => model.id === "gpt-5.6-sol")?.contextWindow).toBe(373_000);
  });

  test("Auto takes the smallest window among the listed models, picker-disabled rows included", async () => {
    const models = await gatherUncapped([
      { id: "model-a", model_picker_enabled: false, capabilities: limits(400_000) },
      { id: "model-b", model_picker_enabled: false, capabilities: limits(128_000) },
      { id: "model-c", model_picker_enabled: false },
    ]);
    expect(models.map(model => model.id)).toEqual(["auto"]);
    expect(models[0]?.contextWindow).toBe(128_000);
  });

  test("Auto keeps a configured window and stays windowless when no listed model has one", async () => {
    const none = await gatherUncapped([{ id: "model-c", model_picker_enabled: false }]);
    expect(none[0]?.contextWindow).toBeUndefined();
    const { provider } = fixture([{ id: "model-a", model_picker_enabled: false, capabilities: limits(400_000) }]);
    const captured = captureProviderGather("github-copilot", provider, auth, new Set());
    const configured = (await fetchProviderModelsWithAuth(captured, 60_000, undefined, auth)).models;
    expect(configured[0]?.contextWindow).toBe(48_000);
  });
});

