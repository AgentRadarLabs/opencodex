import { afterEach, describe, expect, test } from "bun:test";
import { AGENTRADAR_KEY_SEARCH, agentRadarKeySearch } from "../../src/lib/agentradar-native-search";
import { planWebSearch } from "../../src/web-search";
import { runKeyWebSearch } from "../../src/web-search/key-search-executor";
import { parseRequest } from "../../src/responses/parser";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import type { ResolvedOpenAiForwardSidecar } from "../../src/providers/openai-sidecar";

// AGE-8746 part 2: raw-search rows and OpenRouter. Answers come from tests/fixtures/external/<provider>/ (vendor pages named in each README).
const fixture = (path: string) => Bun.file(`${import.meta.dir}/../fixtures/external/${path}`).json() as Promise<any>;
const KEY = "stored-key-sentinel-raw";
const keyed = (baseUrl: string): OcxProviderConfig => ({ adapter: "openai-chat", baseUrl, authMode: "key", apiKey: KEY });
const providers = {
  deepseek: keyed("https://api.deepseek.com"),
  moonshot: keyed("https://api.moonshot.ai/v1"),
  moonshotCn: keyed("https://api.moonshot.cn/v1"),
  kimiCode: keyed("https://api.kimi.com/coding/v1"),
  zhipu: keyed("https://open.bigmodel.cn/api/paas/v4"),
  openrouter: keyed("https://openrouter.ai/api/v1"),
};
const rows = Object.values(AGENTRADAR_KEY_SEARCH).map(row => row.switch);
const ENV = ["OPENCODEX_AGENTRADAR", ...rows];
const saved = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const name of ENV) {
    const value = name in values ? values[name] : undefined;
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
};
const allOn = Object.fromEntries(ENV.map(name => [name, "1"]));
afterEach(() => setEnv(saved));

const chatGptHelper = { provider: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex" }, headers: new Headers() } as unknown as ResolvedOpenAiForwardSidecar;
const config = (provider: OcxProviderConfig): OcxConfig => ({ port: 10100, defaultProvider: "p", providers: { p: provider }, webSearchSidecar: { model: "gpt-mini" } });
const parsed = () => parseRequest({ model: "m", input: "search", stream: true, tools: [{ type: "web_search" }] });
const settings = (model: string) => ({ model, reasoning: "low" as const, timeoutMs: 5000, describeImages: false });

describe("the raw key search rows", () => {
  test("off by default and outside AgentRadar; each switch turns on its own row only", () => {
    setEnv({});
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual(Array(6).fill(undefined));
    setEnv({ OPENCODEX_AGENTRADAR_DEEPSEEK_KEY_SEARCH: "1", OPENCODEX_AGENTRADAR_MOONSHOT_KEY_SEARCH: "1" });
    expect(agentRadarKeySearch(providers.deepseek)).toBeUndefined();
    setEnv({ OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_DEEPSEEK_KEY_SEARCH: "1" });
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual(["deepseek", undefined, undefined, undefined, undefined, undefined]);
    setEnv(allOn);
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual(["deepseek", "moonshot", "moonshot", "kimiCode", "zhipu", "openrouter"]);
  });

  test("look-alike hosts, other base paths, key pools of two, sign-ins and other wires never match", () => {
    setEnv(allOn);
    for (const provider of [
      keyed("https://api.deepseek.com.evil.example"), keyed("https://evil-api.deepseek.com"), keyed("https://api.moonshot.ai.evil.example/v1"),
      keyed("https://api.kimi.com.evil.example/coding/v1"), keyed("https://openrouter.ai.evil.example/api/v1"), keyed("https://open.bigmodel.cn.evil.example/api/paas/v4"),
      // The coding plan shares the host but is not pay-as-you-go.
      keyed("https://open.bigmodel.cn/api/coding/paas/v4"), keyed("https://open.bigmodel.cn/api/v1"), keyed("https://openrouter.ai/other"),
      { ...providers.deepseek, adapter: "openai-responses" as const }, { ...providers.kimiCode, authMode: "oauth" as const },
      { ...providers.deepseek, apiKeyPool: [{ id: "k1", key: KEY }, { id: "k2", key: "second" }] },
      { ...providers.openrouter, apiKeyPool: [{ id: "k1", key: KEY }, { id: "k2", key: "second", disabled: true }] },
    ]) expect(agentRadarKeySearch(provider)).toBeUndefined();
    expect(agentRadarKeySearch({ ...providers.deepseek, apiKeyPool: [{ id: "k1", key: KEY }] })).toBe("deepseek");
  });
});

describe("planWebSearch on these keys", () => {
  test("off: the plan is today's, on the ChatGPT login", () => {
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    for (const provider of Object.values(providers)) {
      const plan = planWebSearch(config(provider), parsed(), false, provider, "step-model", chatGptHelper, { providerName: "p" });
      expect([plan?.backend, plan?.forwardSidecar, plan?.keySearchSidecar, plan?.settings.model]).toEqual(["openai", chatGptHelper, undefined, "gpt-mini"]);
    }
  });

  test("on: a planned search moves to the internal key backend on the same provider and the step's model; the request is untouched", () => {
    setEnv(allOn);
    for (const provider of Object.values(providers)) {
      const request = parsed();
      const before = JSON.stringify(request);
      const plan = planWebSearch(config(provider), request, false, provider, "step-model", chatGptHelper, { providerName: "p" });
      expect(plan?.backend).toBe("key");
      expect(plan?.keySearchSidecar).toEqual({ providerName: "p", provider });
      expect(plan?.settings.model).toBe("step-model");
      expect([plan?.forwardSidecar, plan?.anthropicSidecar, plan?.geminiSidecar, plan?.exaConfigured]).toEqual([undefined, undefined, undefined, undefined]);
      expect(JSON.stringify(request)).toBe(before);
    }
  });

  test("on: no planned search stays none; an operator's Exa key stays", () => {
    setEnv(allOn);
    expect(planWebSearch(config(providers.deepseek), parsed(), false, providers.deepseek, "m", undefined, { providerName: "p" })).toBeUndefined();
    const exa = { ...config(providers.deepseek), webSearchSidecar: { backend: "exa" as const, exaApiKey: "payload-sentinel" } };
    expect(planWebSearch(exa, parsed(), false, providers.deepseek, "m", undefined, { providerName: "p" })?.backend).toBe("exa");
  });

  test("the internal id is not a user setting", async () => {
    const { PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS } = await import("../../src/types");
    expect(PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS as readonly string[]).not.toContain("key");
  });
});

describe("the keyed search spends only that key", () => {
  const capture = async (reply: () => Response, run: () => Promise<{ text: string; sources: unknown[]; error?: string }>) => {
    const sent: { url: string; headers: Headers; body: any; redirect?: string }[] = [];
    const realFetch = globalThis.fetch;
    const logs: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)), redirect: init?.redirect });
      return reply();
    }) as typeof fetch;
    try { return { outcome: await run(), sent, logs }; } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
  };
  const search = (provider: OcxProviderConfig, model = "step-model") => runKeyWebSearch("latest news", provider, settings(model));

  test("DeepSeek: POST /v1/tools/search with the key as bearer; digest and sources from the vendor's example", async () => {
    setEnv(allOn);
    const answer = await fixture("deepseek/search-response.json");
    const run = await capture(() => Response.json(answer), () => search(providers.deepseek));
    expect(run.sent.length).toBe(1);
    expect(run.sent[0]!.url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(run.sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(run.sent[0]!.redirect).toBe("manual");
    expect(run.sent[0]!.body).toEqual({ query: "latest news", count: 5, need_content: false });
    expect(run.outcome.sources).toEqual([{ url: "https://example.com/deepseek-v4", title: "DeepSeek V4 model released" }]);
    expect(run.outcome.text).toContain("DeepSeek has released the V4 model");
    expect(run.outcome.text).toContain("(2026-06-01)");
  });

  test("Moonshot (both hosts) and Kimi Code: their own path and body fields", async () => {
    setEnv(allOn);
    const answer = await fixture("moonshot/search-response.json");
    for (const [provider, url, extra] of [
      [providers.moonshot, "https://api.moonshot.ai/v1/tools/search", { include_content: false }],
      [providers.moonshotCn, "https://api.moonshot.cn/v1/tools/search", { include_content: false }],
      [providers.kimiCode, "https://api.kimi.com/coding/v1/search", { enable_page_crawling: false }],
    ] as const) {
      const run = await capture(() => Response.json(answer), () => search(provider));
      expect(run.sent.map(s => s.url)).toEqual([url]);
      expect(run.sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(run.sent[0]!.body).toEqual({ text_query: "latest news", limit: 5, timeout_seconds: 5, ...extra });
      expect(run.outcome.sources).toEqual([{ url: "https://platform.kimi.ai/docs/api/overview", title: "API Overview - Kimi API Open Platform" }]);
      expect(run.outcome.text).toContain("Documentation entry of the Kimi API open platform.");
    }
  });

  test("Zhipu pay-as-you-go: /api/paas/v4/web_search with the documented fields", async () => {
    setEnv(allOn);
    const answer = await fixture("zhipu/search-response-schema.json");
    const run = await capture(() => Response.json(answer), () => search(providers.zhipu));
    expect(run.sent.map(s => s.url)).toEqual(["https://open.bigmodel.cn/api/paas/v4/web_search"]);
    expect(run.sent[0]!.body).toEqual({ search_engine: "search_std", search_query: "latest news", count: 5, search_intent: false });
    expect(run.outcome.sources).toEqual([{ url: "<string>", title: "<string>" }]);
  });

  test("OpenRouter: a separate chat call on the step's model with the Exa web plugin; sources from url_citation", async () => {
    setEnv(allOn);
    const { message } = await fixture("openrouter/message-with-annotations.json");
    const run = await capture(() => Response.json({ choices: [{ message }] }), () => search(providers.openrouter, "vendor/step-model"));
    expect(run.sent.map(s => s.url)).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(run.sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(run.sent[0]!.body).toEqual({ model: "vendor/step-model", messages: [{ role: "user", content: "latest news" }],
      plugins: [{ id: "web", engine: "exa", max_results: 5 }] });
    expect(run.outcome.text).toBe(message.content);
    expect(run.outcome.sources).toEqual([{ url: "https://www.example.com/web-search-result", title: "Title of the web search result" }]);
  });

  test("a failed search gives the step a search-failed result with no key in it, and sends once", async () => {
    setEnv(allOn);
    for (const provider of Object.values(providers)) {
      for (const reply of [
        () => new Response(`denied for ${KEY}`, { status: 401 }),
        () => new Response("busy", { status: 503 }),
        () => new Response("not json", { status: 200 }),
        () => Response.json({ unexpected: true }),
        () => Response.json({ results: [], search_results: [], search_result: [], choices: [{ message: { content: "" } }] }),
      ]) {
        const run = await capture(reply, () => search(provider));
        expect(run.sent.length).toBe(1);
        expect(run.outcome.text).toBe("");
        expect(run.outcome.sources).toEqual([]);
        expect(run.outcome.error).toBeTruthy();
        expect(`${run.outcome.error}${run.logs.join("")}`).not.toContain(KEY);
      }
    }
    const realFetch = globalThis.fetch;
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    globalThis.fetch = (async () => { throw new Error(`connect failed for ${KEY}`); }) as typeof fetch;
    try {
      const outcome = await search(providers.deepseek);
      expect(outcome.error).toBeTruthy();
      expect(`${outcome.error}${warnings.join("")}`).not.toContain(KEY);
    } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
  });

  test("a row whose switch is off sends nothing", async () => {
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    const run = await capture(() => Response.json({}), () => search(providers.deepseek));
    expect(run.sent.length).toBe(0);
    expect(run.outcome.error).toBeTruthy();
  });
});

