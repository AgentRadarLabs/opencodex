import { afterEach, describe, expect, test } from "bun:test";
import { AGENTRADAR_KEY_SEARCH, agentRadarKeySearch } from "../../src/lib/agentradar-native-search";
import { planWebSearch } from "../../src/web-search";
import { runAnthropicWebSearch } from "../../src/web-search/anthropic-executor";
import { runGeminiWebSearch } from "../../src/web-search/gemini-executor";
import { parseRequest } from "../../src/responses/parser";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import type { ResolvedOpenAiForwardSidecar } from "../../src/providers/openai-sidecar";

// AGE-8746: on AgentRadar a step served by a company's own Anthropic or Gemini key searches on that key, each row off until its switch.
const anthropicKey: OcxProviderConfig = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: "stored-key-sentinel-ant" };
const geminiKey: OcxProviderConfig = { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", authMode: "key", apiKey: "stored-key-sentinel-goog" };
const ENV = ["OPENCODEX_AGENTRADAR", ...Object.values(AGENTRADAR_KEY_SEARCH).map(row => row.switch)];
const saved = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const name of ENV) {
    const value = name in values ? values[name] : undefined;
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
};
const allOn = { OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_ANTHROPIC_KEY_SEARCH: "1", OPENCODEX_AGENTRADAR_GEMINI_KEY_SEARCH: "1" };
afterEach(() => setEnv(saved));

// The search the gateway would run on another account: the default backend on a ChatGPT login (any resolved ChatGPT helper). The
// settings set for that backend (its model) never ride into the keyed search.
const chatGptHelper = { provider: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex" }, headers: new Headers() } as unknown as ResolvedOpenAiForwardSidecar;
const config = (): OcxConfig => ({ port: 10100, defaultProvider: "anthropic-apikey", providers: { "anthropic-apikey": anthropicKey, google: geminiKey },
  webSearchSidecar: { model: "gpt-mini" } });
const parsed = () => parseRequest({ model: "m", input: "search", stream: true, tools: [{ type: "web_search" }] });

describe("the key search table", () => {
  test("every row is off by default and outside AgentRadar; each switch turns on its own row only", () => {
    setEnv({});
    expect(agentRadarKeySearch(anthropicKey)).toBeUndefined();
    setEnv({ OPENCODEX_AGENTRADAR_ANTHROPIC_KEY_SEARCH: "1", OPENCODEX_AGENTRADAR_GEMINI_KEY_SEARCH: "1" });
    expect(agentRadarKeySearch(anthropicKey)).toBeUndefined();
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    expect([agentRadarKeySearch(anthropicKey), agentRadarKeySearch(geminiKey)]).toEqual([undefined, undefined]);
    setEnv({ OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_ANTHROPIC_KEY_SEARCH: "1" });
    expect([agentRadarKeySearch(anthropicKey), agentRadarKeySearch(geminiKey)]).toEqual(["anthropic", undefined]);
    setEnv({ OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_GEMINI_KEY_SEARCH: "1" });
    expect([agentRadarKeySearch(anthropicKey), agentRadarKeySearch(geminiKey)]).toEqual([undefined, "gemini"]);
  });

  test("only the provider's own single key at its own address: sign-ins, compatible addresses, Vertex, key pools, disabled or keyless rows never match", () => {
    setEnv(allOn);
    for (const provider of [
      { ...anthropicKey, authMode: "oauth" as const },
      { ...anthropicKey, baseUrl: "https://api.minimax.io/anthropic" },
      { ...anthropicKey, adapter: "openai-chat" as const },
      { ...anthropicKey, disabled: true },
      { ...anthropicKey, apiKey: undefined },
      { ...anthropicKey, apiKeyPool: [{ id: "k1", key: "stored-key-sentinel-ant" }, { id: "k2", key: "stored-key-sentinel-ant-2" }] },
      { ...geminiKey, googleMode: "vertex" as const },
      { ...geminiKey, baseUrl: "https://opencode.ai/zen" },
    ]) expect(agentRadarKeySearch(provider)).toBeUndefined();
    // A saved key is a pool of one: it matches while that entry is the key in use and not paused. Any second key, even a paused
    // one, can take the call (key failover), so it never matches.
    expect(agentRadarKeySearch({ ...anthropicKey, apiKeyPool: [{ id: "k1", key: "stored-key-sentinel-ant" }] })).toBe("anthropic");
    for (const apiKeyPool of [[{ id: "k1", key: "stored-key-sentinel-ant", disabled: true }], [{ id: "k1", key: "stored-key-sentinel-ant-2" }],
      [{ id: "k1", key: "stored-key-sentinel-ant" }, { id: "k2", key: "stored-key-sentinel-ant-2", disabled: true }]]) {
      expect(agentRadarKeySearch({ ...anthropicKey, apiKeyPool })).toBeUndefined();
    }
  });
});

describe("planWebSearch on a company key", () => {
  test("off: the plan is today's, on the ChatGPT login", () => {
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    const plan = planWebSearch(config(), parsed(), false, anthropicKey, "claude-opus-5", chatGptHelper, { providerName: "anthropic-apikey" });
    expect(plan?.backend).toBe("openai");
    expect(plan?.forwardSidecar).toBe(chatGptHelper);
    expect(plan?.settings.model).toBe("gpt-mini");
  });

  test("on: an Anthropic key replaces that search with Anthropic's on the same key, on the Claude helper search model", () => {
    setEnv(allOn);
    const plan = planWebSearch(config(), parsed(), false, anthropicKey, "claude-opus-5", chatGptHelper, { providerName: "anthropic-apikey" });
    expect(plan?.backend).toBe("anthropic");
    expect(plan?.anthropicSidecar?.providerName).toBe("anthropic-apikey");
    expect(plan?.anthropicSidecar?.provider).toBe(anthropicKey);
    expect(plan?.settings.model).toBe("claude-sonnet-5");
    expect([plan?.exaConfigured, plan?.xaiSearchOptions, plan?.forwardSidecar]).toEqual([undefined, undefined, undefined]);
  });

  test("on: a Gemini key replaces it with Gemini's on the same key and the step's model", () => {
    setEnv(allOn);
    const plan = planWebSearch(config(), parsed(), false, geminiKey, "gemini-3-pro", chatGptHelper, { providerName: "google" });
    expect(plan?.backend).toBe("gemini");
    expect(plan?.geminiSidecar).toEqual({ providerName: "google", provider: geminiKey });
    expect(plan?.settings.model).toBe("gemini-3-pro");
  });

  test("on: without a ChatGPT sign-in the key searches alone, unless its own server search already rides the request", () => {
    setEnv(allOn);
    const plan = planWebSearch(config(), parsed(), false, anthropicKey, "claude-opus-5", undefined, { providerName: "anthropic-apikey" });
    expect([plan?.backend, plan?.ownKeyRow, plan?.fallback, plan?.forwardSidecar]).toEqual(["anthropic", "anthropic", undefined, undefined]);
    const typed = parsed();
    typed._anthropicServerTools = [{ type: "web_search_20250305", name: "web_search" }];
    expect(planWebSearch(config(), typed, false, anthropicKey, "claude-opus-5", undefined, { providerName: "anthropic-apikey" })).toBeUndefined();
    expect(planWebSearch({ ...config(), webSearchSidecar: { enabled: false } }, parsed(), false, geminiKey, "gemini-3-pro", undefined)).toBeUndefined();
  });
});

test("on: an operator's own Exa key keeps its search; it is not another account's", () => {
  setEnv(allOn);
  const exa = { ...config(), webSearchSidecar: { backend: "exa" as const, exaApiKey: "payload-sentinel" } };
  expect(planWebSearch(exa, parsed(), false, anthropicKey, "claude-opus-5", undefined, { providerName: "anthropic-apikey" })?.backend).toBe("exa");
});

describe("the keyed search spends only that key", () => {
  const settings = (model: string) => ({ model, reasoning: "low" as const, timeoutMs: 5000, describeImages: false });
  const capture = async (reply: () => Response, run: () => Promise<unknown>) => {
    const sent: { url: string; headers: Headers; body: any }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return reply();
    }) as typeof fetch;
    try { return { outcome: await run() as { text: string; sources: unknown[]; error?: string }, sent }; } finally { globalThis.fetch = realFetch; }
  };

  test("Anthropic: x-api-key at Anthropic's address with its web_search tool; no sign-in token, beta or Claude Code identity", async () => {
    setEnv(allOn);
    const frames = [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-sonnet-5", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "found it" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ];
    const { outcome, sent } = await capture(
      () => new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }),
      () => runAnthropicWebSearch("q", "anthropic-apikey", anthropicKey, settings("claude-sonnet-5"), undefined, config()),
    );
    expect(outcome.text).toContain("found it");
    expect(sent.length).toBe(1);
    expect(sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0]!.headers.get("x-api-key")).toBe("stored-key-sentinel-ant");
    expect(sent[0]!.headers.get("authorization")).toBeNull();
    expect(sent[0]!.headers.get("anthropic-beta")).toBeNull();
    expect(sent[0]!.body.model).toBe("claude-sonnet-5");
    expect(sent[0]!.body.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: expect.any(Number) }]);
    expect(sent[0]!.body.system.length).toBe(1);
  });

  test("Gemini: x-goog-api-key at AI Studio with google_search on the step's model", async () => {
    setEnv(allOn);
    const { outcome, sent } = await capture(
      () => Response.json({ candidates: [{ content: { parts: [{ text: "grounded" }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/a", title: "A" } }] } }] }),
      () => runGeminiWebSearch("q", "google", geminiKey, settings("gemini-3-pro")),
    );
    expect(outcome).toEqual({ text: "grounded", sources: [{ url: "https://example.com/a", title: "A" }] });
    expect(sent.length).toBe(1);
    expect(sent[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:generateContent");
    expect(sent[0]!.headers.get("x-goog-api-key")).toBe("stored-key-sentinel-goog");
    expect(sent[0]!.headers.get("authorization")).toBeNull();
    expect(sent[0]!.body.tools).toEqual([{ google_search: {} }]);
    // A current Flash goes out under the same wire id as the step's own AI Studio call.
    const flash = await capture(() => Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      () => runGeminiWebSearch("q", "google", geminiKey, settings("gemini-3.7-flash")));
    expect(flash.sent[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.7-flash-tiered:generateContent");
  });
});
