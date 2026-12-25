import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTRADAR_KEY_SEARCH, agentRadarKeySearch } from "../../src/lib/agentradar-native-search";
import { planWebSearch, searchesWithoutOwnKey, type SidecarPlan } from "../../src/web-search";
import { agentRadarPinnedConfig } from "../../src/lib/agentradar-account-pin";
import { runWithWebSearch } from "../../src/web-search/loop";
import { runTurnWebSearchLoop } from "../../src/web-search/run-turn-loop";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import type { ProviderAdapter } from "../../src/adapters/base";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../src/types";
import { runKeyWebSearch } from "../../src/web-search/key-search-executor";
import { parseRequest } from "../../src/responses/parser";
import { handleResponses } from "../../src/server/responses/core";
import type { RequestLogContext } from "../../src/server/request-log";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearCodexUpstreamHealth, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import type { ResolvedOpenAiForwardSidecar } from "../../src/providers/openai-sidecar";

// AGE-8746 part 3: Mistral and Qwen rows. Answers come from tests/fixtures/external/{mistral,qwen}/ (vendor pages named in each README).
const fixture = (path: string) => Bun.file(`${import.meta.dir}/../fixtures/external/${path}`).json() as Promise<any>;
const KEY = "stored-key-sentinel-llm";
const keyed = (baseUrl: string): OcxProviderConfig => ({ adapter: "openai-chat", baseUrl, authMode: "key", apiKey: KEY });
const providers = {
  mistral: keyed("https://api.mistral.ai/v1"),
  qwenSingapore: keyed("https://llm-ws1.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
  qwenBeijing: keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
  qwenGlobal: keyed("https://llm-ws1.us-east-1.maas.aliyuncs.com/compatible-mode/v1"),
};
const ENV = ["OPENCODEX_AGENTRADAR", ...Object.values(AGENTRADAR_KEY_SEARCH).map(row => row.switch)];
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

describe("the Mistral and Qwen rows", () => {
  test("off by default and outside AgentRadar; each switch turns on its own row only", () => {
    setEnv({});
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual(Array(4).fill(undefined));
    setEnv({ OPENCODEX_AGENTRADAR_MISTRAL_KEY_SEARCH: "1", OPENCODEX_AGENTRADAR_QWEN_GLOBAL_KEY_SEARCH: "1" });
    expect(agentRadarKeySearch(providers.mistral)).toBeUndefined();
    setEnv({ OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_QWEN_BEIJING_KEY_SEARCH: "1" });
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual([undefined, undefined, "qwenBeijing", undefined]);
    setEnv(allOn);
    expect(Object.values(providers).map(agentRadarKeySearch)).toEqual(["mistral", "qwenSingapore", "qwenBeijing", "qwenGlobal"]);
  });

  test("every Global-scope region matches its group, others do not", () => {
    setEnv(allOn);
    for (const region of ["us-east-1", "eu-central-1", "ap-northeast-1", "cn-hongkong"]) {
      expect(agentRadarKeySearch(keyed(`https://llm-abc123.${region}.maas.aliyuncs.com/compatible-mode/v1`))).toBe("qwenGlobal");
    }
    expect(agentRadarKeySearch(keyed("https://llm-abc.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/"))).toBe("qwenSingapore");
  });

  test("only the documented workspace label shape matches: other labels under a real suffix are refused", () => {
    setEnv(allOn);
    for (const region of ["ap-southeast-1", "cn-beijing", "us-east-1"]) {
      for (const label of ["coding", "coding-intl", "token-plan", "token-plan-x", "trial", "ws1", "llm-", "llm-a-b", "xn--llm-abc", "x.llm-abc"]) {
        expect(agentRadarKeySearch(keyed(`https://${label}.${region}.maas.aliyuncs.com/compatible-mode/v1`))).toBeUndefined();
      }
    }
  });

  test("upper case, trailing dot, internationalised names and user:pass@ hosts", async () => {
    setEnv(allOn);
    expect(agentRadarKeySearch(keyed("https://LLM-ABC123.CN-BEIJING.MAAS.ALIYUNCS.COM/compatible-mode/v1"))).toBe("qwenBeijing");
    expect(agentRadarKeySearch(keyed("https://llm-abc123.cn-beijing.maas.aliyuncs.com./compatible-mode/v1"))).toBeUndefined();
    expect(agentRadarKeySearch(keyed("https://m\u00fcnchen.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"))).toBeUndefined();
    expect(agentRadarKeySearch(keyed("https://xn--mnchen-3ya.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"))).toBeUndefined();
    const withUser = keyed(`https://${["user:pass", "llm-abc123.cn-beijing.maas.aliyuncs.com"].join("@")}/compatible-mode/v1`);
    expect(agentRadarKeySearch(withUser)).toBe("qwenBeijing");
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => { sent.push(String(input)); return Response.json({ output: [] }); }) as typeof fetch;
    try { await runKeyWebSearch("q", withUser, settings("m")); } finally { globalThis.fetch = realFetch; }
    expect(sent).toEqual(["https://llm-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/responses"]);
  });

  test("the Anthropic, Gemini and part-2 rows match exactly as before", () => {
    setEnv(allOn);
    const cases: [string, OcxProviderConfig, string | undefined][] = [
      ["anthropic", { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: KEY }, "anthropic"],
      ["gemini", { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", authMode: "key", apiKey: KEY }, "gemini"],
      ["deepseek", keyed("https://api.deepseek.com"), "deepseek"],
      ["moonshot", keyed("https://api.moonshot.ai/v1"), "moonshot"],
      ["kimiCode", keyed("https://api.kimi.com/coding/v1"), "kimiCode"],
      ["zhipu", keyed("https://open.bigmodel.cn/api/paas/v4"), "zhipu"],
      ["openrouter", keyed("https://openrouter.ai/api/v1"), "openrouter"],
      ["anthropic look-alike", { adapter: "anthropic", baseUrl: "https://api.anthropic.com.evil.example", authMode: "key", apiKey: KEY }, undefined],
      ["deepseek subdomain", keyed("https://x.api.deepseek.com"), undefined],
      ["zhipu coding plan path", keyed("https://open.bigmodel.cn/api/coding/paas/v4"), undefined],
    ];
    for (const [name, provider, expected] of cases) expect([name, agentRadarKeySearch(provider)]).toEqual([name, expected]);
  });

  test("look-alike hosts, the coding plan, token plan and DashScope hosts, other paths, ports, http, pools of two never match", () => {
    setEnv(allOn);
    for (const provider of [
      keyed("https://api.mistral.ai.evil.example/v1"), keyed("https://evil-api.mistral.ai/v1"), keyed("https://api.mistral.ai/v1/other"), keyed("https://api.mistral.ai"),
      keyed("http://api.mistral.ai/v1"), keyed("https://api.mistral.ai:8443/v1"), keyed("https://codestral.mistral.ai/v1"),
      keyed("https://llm-ws1.ap-southeast-1.maas.aliyuncs.com.evil.example/compatible-mode/v1"), keyed("https://ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
      keyed("https://a.b.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"), keyed("https://trial.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
      keyed("https://-x.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"), keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com/apps/anthropic"),
      keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com/api/v1"), keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com"),
      keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com:8443/compatible-mode/v1"), keyed("http://llm-ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
      // Hosts the vendor page does not document for the Responses search, and the coding and token plans.
      keyed("https://dashscope.aliyuncs.com/compatible-mode/v1"), keyed("https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
      keyed("https://coding-intl.dashscope.aliyuncs.com/v1"), keyed("https://token-plan.maas.qwencloudapi.com/compatible-mode/v1"),
      keyed("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
      { ...providers.mistral, adapter: "openai-responses" as const }, { ...providers.qwenBeijing, authMode: "oauth" as const },
      { ...providers.mistral, apiKeyPool: [{ id: "k1", key: KEY }, { id: "k2", key: "second" }] },
      { ...providers.qwenGlobal, apiKeyPool: [{ id: "k1", key: KEY }, { id: "k2", key: "second", disabled: true }] },
    ]) expect(agentRadarKeySearch(provider)).toBeUndefined();
    expect(agentRadarKeySearch({ ...providers.mistral, apiKeyPool: [{ id: "k1", key: KEY }] })).toBe("mistral");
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

  test("on: a planned search moves to the key backend on the same provider and the step's model; no plan stays none", () => {
    setEnv(allOn);
    for (const provider of Object.values(providers)) {
      const request = parsed();
      const before = JSON.stringify(request);
      const plan = planWebSearch(config(provider), request, false, provider, "step-model", chatGptHelper, { providerName: "p" });
      expect([plan?.backend, plan?.settings.model]).toEqual(["key", "step-model"]);
      expect(plan?.keySearchSidecar).toEqual({ providerName: "p", provider });
      expect(JSON.stringify(request)).toBe(before);
      expect(plan?.fallback?.forwardSidecar).toBe(chatGptHelper);
    }
  });

  test("the bytes sent to the step's provider are identical with the switches on and off", async () => {
    const { createOpenAIChatAdapter } = await import("../../src/adapters/openai-chat");
    const sentBytes = async (env: Record<string, string | undefined>, provider: OcxProviderConfig) => {
      setEnv(env);
      const request = parsed();
      planWebSearch(config(provider), request, false, provider, "step-model", chatGptHelper, { providerName: "p" });
      const built = await createOpenAIChatAdapter(provider).buildRequest(request, { headers: new Headers() } as any);
      return JSON.stringify({ url: built.url, method: built.method, headers: built.headers, body: built.body });
    };
    for (const provider of Object.values(providers)) {
      const off = await sentBytes({ OPENCODEX_AGENTRADAR: "1" }, provider);
      const on = await sentBytes(allOn, provider);
      expect(on).toBe(off);
      expect(on).toContain("search");
    }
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

  test("Mistral: POST /v1/conversations on the step's model, capped, not stored; text and tool_reference sources from the vendor's example", async () => {
    setEnv(allOn);
    const answer = await fixture("mistral/conversation-response.json");
    const run = await capture(() => Response.json(answer), () => search(providers.mistral));
    expect(run.sent.length).toBe(1);
    expect(run.sent[0]!.url).toBe("https://api.mistral.ai/v1/conversations");
    expect(run.sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(run.sent[0]!.redirect).toBe("manual");
    expect(run.sent[0]!.body).toEqual({ model: "step-model", inputs: "latest news", tools: [{ type: "web_search" }], store: false, stream: false,
      completion_args: { max_tokens: 1024 } });
    expect(run.outcome.text).toContain("The last winner of the European Football Cup was Spain");
    expect(run.outcome.sources.length).toBe(3);
    expect(run.outcome.sources[0]).toEqual({ url: "https://www.marca.com/en/football/uefa-euro/winners.html", title: "UEFA Euro Winners List from 1960 to today - MARCA in English" });
  });

  test("Qwen: POST <own host>/compatible-mode/v1/responses on each region group, capped; text and sources from the vendor's example", async () => {
    setEnv(allOn);
    const answer = await fixture("qwen/responses-web-search-response.json");
    for (const provider of [providers.qwenSingapore, providers.qwenBeijing, providers.qwenGlobal]) {
      const run = await capture(() => Response.json(answer), () => search(provider));
      expect(run.sent.length).toBe(1);
      expect(run.sent[0]!.url).toBe(`https://${new URL(provider.baseUrl).hostname}/compatible-mode/v1/responses`);
      expect(run.sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(run.sent[0]!.redirect).toBe("manual");
      expect(run.sent[0]!.body).toEqual({ model: "step-model", input: "latest news", tools: [{ type: "web_search" }], max_output_tokens: 2500 });
      expect(run.outcome.text).toContain("Weather now (Mon 30 Nov)");
      expect(run.outcome.sources).toEqual([{ url: "https://www.accuweather.com/en/sg/singapore/300597/november-weather/300597" }]);
    }
  });

  test("a failed search gives a search-failed result with no key in it, and sends once", async () => {
    setEnv(allOn);
    for (const provider of Object.values(providers)) {
      for (const reply of [
        () => new Response(`denied for ${KEY}`, { status: 401 }),
        () => new Response("busy", { status: 503 }),
        () => new Response("not json", { status: 200 }),
        () => Response.json({ unexpected: true }),
        () => Response.json({ outputs: [], output: [] }),
        () => Response.json({ error: { message: `quota ${KEY}`, code: 1 } }),
        () => Response.json({ outputs: [null, { type: "message.output", content: null }], output: [null, { type: "message", content: null }, { type: "web_search_call", action: null }] }),
      ]) {
        const run = await capture(reply, () => search(provider));
        expect(run.sent.length).toBe(1);
        expect(run.outcome.text).toBe("");
        expect(run.outcome.sources).toEqual([]);
        expect(run.outcome.error).toBeTruthy();
        expect(JSON.stringify(run.outcome) + run.logs.join("")).not.toContain(KEY);
      }
    }
  });

  test("null fields and odd entries give clean outcomes", async () => {
    setEnv(allOn);
    const mistral = await capture(() => Response.json({ outputs: [null, "x", { type: "message.output", content: [null, { type: "text", text: null }, { type: "text", text: "Hello" },
      { type: "tool_reference", url: null, title: null }, { type: "tool_reference", url: "https://a.example/x", title: null }, { type: "tool_reference", url: "https://a.example/x", title: "dup" }] }] }), () => search(providers.mistral));
    expect(mistral.outcome).toEqual({ text: "Hello", sources: [{ url: "https://a.example/x" }] });
    const text = await capture(() => Response.json({ outputs: [{ type: "message.output", content: "plain string" }] }), () => search(providers.mistral));
    expect(text.outcome.text).toBe("plain string");
    const qwen = await capture(() => Response.json({ output: [null, "x", { type: "web_search_call", action: { sources: [null, "... (omitted)", { url: null }, { type: "url", url: "https://b.example/y" }, { url: "https://b.example/y" }] } },
      { type: "message", content: [null, { type: "output_text", text: null }, { type: "output_text", text: "Answer" }] }] }), () => search(providers.qwenBeijing));
    expect(qwen.outcome).toEqual({ text: "Answer", sources: [{ url: "https://b.example/y" }] });
  });

  test("a cut-off answer with reasoning and no message text is the ordinary no-results outcome", async () => {
    setEnv(allOn);
    const run = await capture(() => Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [
      { type: "reasoning", content: [{ type: "reasoning_text", text: "thinking" }] }, { type: "web_search_call", action: { sources: [] } }] }), () => search(providers.qwenBeijing));
    expect(run.sent.length).toBe(1);
    expect(run.outcome).toEqual({ text: "", sources: [], error: "qwen sidecar returned no results" });
  });

  test("Mistral text chunks are joined exactly as sent", async () => {
    setEnv(allOn);
    const run = await capture(() => Response.json({ outputs: [{ type: "message.output", content: [{ type: "text", text: "a b" }, { type: "text", text: "c\nd " }, { type: "text", text: "e" }] }] }), () => search(providers.mistral));
    expect(run.outcome.text).toBe("a bc\nd e");
  });

  test("a search that outlasts its timeout ends with an error and no results", async () => {
    setEnv(allOn);
    const realFetch = globalThis.fetch;
    const realWarn = console.warn;
    console.warn = () => {};
    globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(init.signal!.reason));
    })) as typeof fetch;
    try {
      for (const provider of [providers.mistral, providers.qwenBeijing]) {
        const outcome = await runKeyWebSearch("q", provider, { ...settings("m"), timeoutMs: 50 });
        expect(outcome.text).toBe("");
        expect(outcome.sources).toEqual([]);
        expect(outcome.error).toBeTruthy();
      }
    } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
  });

  test("a row whose switch is off sends nothing", async () => {
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    for (const provider of Object.values(providers)) {
      const run = await capture(() => Response.json({}), () => search(provider));
      expect(run.sent.length).toBe(0);
      expect(run.outcome.error).toBeTruthy();
    }
  });
});

describe("the keyed search refuses unsafe answers and addresses", () => {
  const sendOnce = async (provider: OcxProviderConfig, reply: () => Response, signal?: AbortSignal) => {
    const sent: { url: string; redirect?: string }[] = [];
    const realFetch = globalThis.fetch;
    const realWarn = console.warn;
    console.warn = () => {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { sent.push({ url: String(input), redirect: init?.redirect }); return reply(); }) as typeof fetch;
    try { return { outcome: await runKeyWebSearch("q", provider, settings("m"), signal), sent }; } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
  };

  test("a redirect is not followed and the key goes nowhere else", async () => {
    setEnv(allOn);
    for (const provider of [providers.mistral, providers.qwenGlobal]) {
      const run = await sendOnce(provider, () => new Response("", { status: 302, headers: { Location: "https://evil.example/steal" } }));
      expect(run.sent.length).toBe(1);
      expect(run.sent[0]!.redirect).toBe("manual");
      expect(run.sent[0]!.url).not.toContain("evil.example");
      expect(run.outcome.text).toBe("");
      expect(run.outcome.error).toBeTruthy();
    }
  });

  test("an oversized body is refused", async () => {
    setEnv(allOn);
    for (const provider of [providers.mistral, providers.qwenSingapore]) {
      const run = await sendOnce(provider, () => new Response("x".repeat(70 * 1024), { status: 200 }));
      expect(run.outcome.text).toBe("");
      expect(run.outcome.error).toContain("exceeded byte bound");
    }
  });

  test("a caller abort in the middle of the body ends the search with an error and no results", async () => {
    setEnv(allOn);
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('{"outputs":')); setTimeout(() => controller.abort(new Error("caller gone")), 20); },
    });
    const run = await sendOnce(providers.mistral, () => new Response(body, { status: 200 }), controller.signal);
    expect(run.outcome.text).toBe("");
    expect(run.outcome.sources).toEqual([]);
    expect(run.outcome.error).toContain("caller gone");
    expect(run.outcome.error).not.toContain("shapeless");
  });

  test("an http, ported or look-alike base address sends nothing", async () => {
    setEnv(allOn);
    for (const provider of [keyed("http://api.mistral.ai/v1"), keyed("https://api.mistral.ai:8443/v1"), keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com:8443/compatible-mode/v1"),
      keyed("https://llm-ws1.cn-beijing.maas.aliyuncs.com.evil.example/compatible-mode/v1"), keyed("not a url")]) {
      const run = await sendOnce(provider, () => Response.json({}));
      expect(run.sent.length).toBe(0);
      expect(run.outcome.error).toBeTruthy();
    }
  });

  test("the key inside a 200 or an error body is not leaked", async () => {
    setEnv(allOn);
    const run = await sendOnce(providers.qwenGlobal, () => Response.json({ error: { message: `bad key ${KEY}` } }));
    expect(JSON.stringify(run.outcome)).not.toContain(KEY);
    const echoed = await sendOnce(providers.mistral, () => Response.json({ outputs: [{ type: "message.output", content: [{ type: "text", text: "answer" }] }], echo: KEY }));
    expect(echoed.outcome.text).toBe("answer");
    const bad = await sendOnce(providers.mistral, () => new Response(`oops ${KEY}`, { status: 500 }));
    expect(JSON.stringify(bad.outcome)).not.toContain(KEY);
  });
});

// AGE-8509: an own-key search that gives nothing runs once more on the plan it replaced. The ChatGPT helper answers with the
// recorded Responses answer of tests/fixtures/external/qwen/ (the same wire format), sent as its final stream event.
const QUERY = "query-sentinel latest news";
type Reply = () => Response | Promise<Response>;
const searchPass = (queries: string[]): AdapterEvent[] => [
  { type: "tool_call_start", id: "s1", name: "web_search" },
  { type: "tool_call_delta", arguments: JSON.stringify(queries.length > 1 ? { queries } : { query: queries[0] }) },
  { type: "tool_call_end" }, { type: "done" },
];
const answerPass: AdapterEvent[] = [{ type: "text_delta", text: "answer" }, { type: "done" }];

async function helperAnswer(): Promise<Response> {
  const response = await fixture("qwen/responses-web-search-response.json");
  return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
    { headers: { "content-type": "text/event-stream" } });
}

/** The toolResult the routed model is handed on its second pass. */
async function runLoop(kind: "http" | "runTurn", plan: SidecarPlan, queries: string[], signal?: AbortSignal): Promise<string | undefined> {
  const request: OcxParsedRequest = { modelId: "fixture", stream: true, options: {}, context: { messages: [{ role: "user", content: "search", timestamp: 0 }], tools: [] } };
  let seen: OcxMessage[] | undefined;
  if (kind === "runTurn") {
    async function* stream(events: AdapterEvent[]) { yield* events; }
    for await (const _ of runTurnWebSearchLoop(stream(searchPass(queries)), {
      parsed: request, plan, forwardProvider: plan.forwardSidecar?.provider, forwardHeaders: plan.forwardSidecar?.headers ?? new Headers(),
      recordSidecarOutcome: plan.forwardSidecar?.recordOutcome, abortSignal: signal,
      dispatch: next => { seen = next.context.messages; return stream(answerPass); },
    })) { /* drain */ }
  } else {
    const passes = [searchPass(queries), answerPass];
    let events: AdapterEvent[] = [];
    let iteration = 0;
    const adapter: ProviderAdapter = {
      name: "fixture",
      buildRequest(next) {
        if (iteration > 0) seen = structuredClone(next.context.messages);
        events = passes[iteration++]!;
        return { url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" };
      },
      fetchResponse: async (_req, ctx) => { ctx?.onPhysicalSend?.({ ordinal: 1 }); return new Response("wire"); },
      async *parseStream() { yield* events; },
    };
    const response = await runWithWebSearch({
      parsed: request, adapter, backend: plan.backend, ownKeyRow: plan.ownKeyRow, fallback: plan.fallback, keySearchSidecar: plan.keySearchSidecar, anthropicSidecar: plan.anthropicSidecar,
      forwardProvider: plan.forwardSidecar?.provider, hostedTool: plan.hostedTool, selectedForwardHeaders: plan.forwardSidecar?.headers ?? new Headers(),
      settings: plan.settings, maxSearches: plan.maxSearches, recordSidecarOutcome: plan.forwardSidecar?.recordOutcome, abortSignal: signal,
      incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
    });
    await response.text();
  }
  const result = seen?.find(message => message.role === "toolResult");
  return result?.role === "toolResult" ? String(result.content) : undefined;
}

async function withWire<T>(own: Reply, helper: Reply, run: () => Promise<T>) {
  const sent: { to: "own" | "chatgpt"; body: any }[] = [];
  const logs: string[] = [];
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const to = new URL(String(input)).hostname === "chatgpt.com" ? "chatgpt" as const : "own" as const;
    sent.push({ to, body: JSON.parse(String(init?.body)) });
    return to === "own" ? own() : helper();
  }) as typeof fetch;
  try {
    const value = await run();
    return { value, sent, to: sent.map(s => s.to), lines: logs.filter(line => line.includes("own-key search")) };
  } finally { globalThis.fetch = realFetch; console.warn = realWarn; }
}

const planFor = (helper: ResolvedOpenAiForwardSidecar | undefined, base = config(providers.mistral)) =>
  planWebSearch(base, parsed(), false, providers.mistral, "step-model", helper, { providerName: "p" });

for (const kind of ["http", "runTurn"] as const) describe(`the own-key search and its fallback (${kind} loop)`, () => {
  const good: Reply = async () => Response.json(await fixture("mistral/conversation-response.json"));
  const broken: Reply = () => new Response("busy", { status: 503 });
  const nothing: Reply = () => Response.json({ outputs: [] });

  test("a good own search never calls ChatGPT", async () => {
    setEnv(allOn);
    const run = await withWire(good, helperAnswer, () => runLoop(kind, planFor(chatGptHelper)!, [QUERY]));
    expect(run.to).toEqual(["own"]);
    expect(run.value).toContain("The last winner of the European Football Cup was Spain");
    expect(run.lines).toEqual([expect.stringMatching(/^\[web-search\] mistral own-key search ok, 3 sources \(\d+ms\), fallback none$/)]);
  });

  for (const [name, own, result] of [["an HTTP error", broken, "failed"], ["an empty answer", nothing, "empty"]] as const) {
    test(`${name} runs the same query once on ChatGPT, with the replaced plan's settings and hooks`, async () => {
      setEnv(allOn);
      const events: string[] = [];
      const helper = { ...chatGptHelper, beforeDispatch: () => { events.push("before"); }, recordOutcome: (status: unknown) => { events.push(String(status)); } } as ResolvedOpenAiForwardSidecar;
      const run = await withWire(own, helperAnswer, () => runLoop(kind, planFor(helper)!, [QUERY]));
      expect(run.to).toEqual(["own", "chatgpt"]);
      expect([run.sent[1]!.body.model, run.sent[1]!.body.input[0].content[0].text]).toEqual(["gpt-mini", QUERY]);
      expect(events).toEqual(["before", "200"]);
      expect(run.value).toContain("Weather now (Mon 30 Nov)");
      expect(run.value).not.toContain("mistral sidecar");
      expect(run.lines).toEqual([expect.stringMatching(new RegExp(`^\\[web-search\\] mistral own-key search ${result}, 0 sources \\(\\d+ms\\), fallback ok$`))]);
      expect(run.lines.join("")).not.toContain("query-sentinel");
      expect(run.lines.join("")).not.toContain(KEY);
    });
  }

  test("when both fail the model gets the fallback's error", async () => {
    setEnv(allOn);
    const run = await withWire(broken, () => new Response("no", { status: 400 }), () => runLoop(kind, planFor(chatGptHelper)!, [QUERY]));
    expect(run.to).toEqual(["own", "chatgpt"]);
    expect(run.value).toContain("sidecar HTTP 400");
    expect(run.value).not.toContain("mistral");
    expect(run.lines).toEqual([expect.stringContaining("search failed, 0 sources")]);
    expect(run.lines[0]).toEndWith("fallback failed");
  });

  test("a query with a fallback counts once against the search limit", async () => {
    setEnv(allOn);
    const run = await withWire(broken, helperAnswer, () => runLoop(kind, { ...planFor(chatGptHelper)!, maxSearches: 2 }, ["one", "two", "three"]));
    expect(run.to).toEqual(["own", "chatgpt", "own", "chatgpt"]);
    expect(run.value).toContain("web search limit reached");
  });

  test("a client abort during the own search never falls back", async () => {
    setEnv(allOn);
    const controller = new AbortController();
    const run = await withWire(() => { controller.abort(); throw controller.signal.reason; }, helperAnswer,
      () => runLoop(kind, planFor(chatGptHelper)!, [QUERY], controller.signal).catch(() => undefined));
    expect(run.to).toEqual(["own"]);
  });

  test("without a ChatGPT sign-in the own key searches alone", async () => {
    setEnv(allOn);
    const plan = planFor(undefined)!;
    expect([plan.backend, plan.ownKeyRow, plan.fallback, plan.forwardSidecar]).toEqual(["key", "mistral", undefined, undefined]);
    const ok = await withWire(good, helperAnswer, () => runLoop(kind, plan, [QUERY]));
    expect(ok.to).toEqual(["own"]);
    expect(ok.value).toContain("The last winner of the European Football Cup was Spain");
    const failed = await withWire(broken, helperAnswer, () => runLoop(kind, plan, [QUERY]));
    expect(failed.to).toEqual(["own"]);
    expect(failed.value).toContain("mistral sidecar HTTP 503");
    expect(failed.lines[0]).toEndWith("fallback none");
  });

  test("a pinned step searches without a fallback", async () => {
    setEnv(allOn);
    const plan = planFor(chatGptHelper, agentRadarPinnedConfig(config(providers.mistral), { provider: "codex", accountId: "pinned" }))!;
    expect([plan.ownKeyRow, plan.fallback]).toEqual(["mistral", undefined]);
    const run = await withWire(broken, helperAnswer, () => runLoop(kind, plan, [QUERY]));
    expect(run.to).toEqual(["own"]);
  });
});

const signedIn = (base: OcxConfig): OcxConfig => ({ ...base, codexAccounts: [{ id: "acc1", email: "a@example.test", isMain: false }] });

describe("the log lines of a failed search", () => {
  test("never carry the query or the key, whichever executors ran", async () => {
    setEnv(allOn);
    const anthropicKey: OcxProviderConfig = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: KEY };
    const refused: Reply = () => new Response(`no ${KEY}`, { status: 400 });
    const dropped: Reply = () => { throw new Error("connection dropped"); };
    for (const provider of [providers.mistral, anthropicKey]) {
      for (const reply of [refused, dropped]) {
        const logs: string[] = [];
        const real = { log: console.log, warn: console.warn, error: console.error };
        const plan = planWebSearch(config(provider), parsed(), false, provider, "step-model", chatGptHelper, { providerName: "p" })!;
        const realFetch = globalThis.fetch;
        console.log = console.warn = console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
        let sends = 0;
        globalThis.fetch = (async () => { sends++; return reply(); }) as unknown as typeof fetch;
        try { await runLoop("http", plan, [QUERY]); } finally { globalThis.fetch = realFetch; Object.assign(console, real); }
        expect(sends).toBe(2);
        expect(logs.join("\n")).toContain("fallback failed");
        expect(logs.join("\n")).not.toContain("query-sentinel");
        expect(logs.join("\n")).not.toContain(KEY);
      }
    }
  });
});

describe("the request the step's provider receives", () => {
  const forward: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
  const server = (extra: Partial<OcxConfig>): OcxConfig => ({ port: 10100, defaultProvider: "p",
    providers: { p: providers.mistral, openai: forward, xai: keyed("https://api.x.ai/v1") }, ...extra });
  const account = { codexAccounts: [{ id: "acc1", email: "a@example.test", isMain: false }], activeCodexAccountId: "acc1" };

  /** The bytes of the one call to the step's provider. */
  async function sentToProvider(cfg: OcxConfig, tools: unknown[]): Promise<{ body: string; names: string[] }> {
    const bodies: string[] = [];
    const realFetch = globalThis.fetch;
    const realWarn = console.warn;
    console.warn = () => {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).hostname !== "api.mistral.ai") return new Response("unexpected", { status: 500 });
      bodies.push(String(init?.body));
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "p/step-model", stream: true, input: "search", tools }) }), cfg, { model: "", provider: "" } as RequestLogContext, {});
      expect(response.status).toBe(200);
      await response.text();
    } finally { release(); globalThis.fetch = realFetch; console.warn = realWarn; }
    expect(bodies.length).toBe(1);
    const body = JSON.parse(bodies[0]!);
    return { body: bodies[0]!, names: (body.tools ?? []).map((tool: any) => tool.function.name) };
  }

  for (const [bridge, images, tool, name] of [
    ["video", { videoBridgeEnabled: true }, [], "video_gen"],
    ["image", { bridgeEnabled: true }, [{ type: "image_generation" }], "image_gen"],
  ] as const) {
    test(`without a ChatGPT sign-in the ${bridge} bridge stays and no key-only search is planned`, async () => {
      const tools = [{ type: "web_search" }, ...tool];
      setEnv({ OPENCODEX_AGENTRADAR: "1" });
      const today = await sentToProvider(server({ images }), tools);
      setEnv(allOn);
      const on = await sentToProvider(server({ images }), tools);
      expect(on.body).toBe(today.body);
      expect(on.names).toContain(name);
      expect(on.names).not.toContain("web_search");
      // Without the bridge the same company does get the key-only search.
      expect((await sentToProvider(server({}), tools)).names).toContain("web_search");
    });

    test(`a signed-in company keeps its search over the ${bridge} bridge`, async () => {
      setEnv(allOn);
      saveCodexAccountCredential("acc1", { accessToken: "access-acc1", refreshToken: "refresh-acc1", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "chatgpt-acc1" });
      clearCodexUpstreamHealth();
      const tools = [{ type: "web_search" }, ...tool];
      setEnv({ OPENCODEX_AGENTRADAR: "1" });
      const today = await sentToProvider(server({ images, ...account }), tools);
      setEnv(allOn);
      const on = await sentToProvider(server({ images, ...account }), tools);
      expect(on.body).toBe(today.body);
      expect(on.names).toContain("web_search");
    });
  }

  test("a cooling ChatGPT sign-in is not signed out: the request is today's, byte for byte", async () => {
    saveCodexAccountCredential("acc1", { accessToken: "access-acc1", refreshToken: "refresh-acc1", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "chatgpt-acc1" });
    clearCodexUpstreamHealth();
    const cfg = server(account);
    const tools = [{ type: "web_search" }];
    setEnv(allOn);
    expect((await sentToProvider(cfg, tools)).names).toContain("web_search");
    recordCodexUpstreamOutcome(cfg, "acc1", 429);
    try {
      setEnv({ OPENCODEX_AGENTRADAR: "1" });
      const today = await sentToProvider(cfg, tools);
      setEnv(allOn);
      const on = await sentToProvider(cfg, tools);
      expect(on.body).toBe(today.body);
      expect(on.names).not.toContain("web_search");
    } finally { clearCodexUpstreamHealth(); }
  });
});

describe("the plan with and without the fallback", () => {
  test("any ChatGPT sign-in that cannot be used right now means no plan, never a key-only search", () => {
    setEnv(allOn);
    expect(planFor(undefined, signedIn(config(providers.mistral)))).toBeUndefined();
    expect(planWebSearch(config(providers.mistral), parsed(), false, providers.mistral, "step-model", undefined, { providerName: "p", callerSignedIn: true })).toBeUndefined();
    const authFile = join(process.env.CODEX_HOME!, "auth.json");
    expect(existsSync(authFile)).toBe(false);
    writeFileSync(authFile, JSON.stringify({ tokens: { access_token: "main-access", account_id: "main-account" } }));
    try { expect(planFor(undefined)).toBeUndefined(); } finally { rmSync(authFile); }
    expect(planFor(undefined)!.ownKeyRow).toBe("mistral");
  });

  test("every switch off: the plan is the replaced plan, and no sign-in means no plan", () => {
    setEnv(allOn);
    const replaced = planFor(chatGptHelper)!.fallback!;
    setEnv({ OPENCODEX_AGENTRADAR: "1" });
    expect(planFor(chatGptHelper)).toEqual(replaced);
    expect([replaced.ownKeyRow, replaced.fallback]).toEqual([undefined, undefined]);
    expect(planFor(undefined)).toBeUndefined();
  });

  test("the stall deadline covers both searches", () => {
    setEnv(allOn);
    const slow = { ...config(providers.mistral), webSearchSidecar: { timeoutMs: 600_000 } };
    expect(planFor(chatGptHelper, slow)!.stallTimeoutSec).toBe(1230);
    expect(planFor(chatGptHelper, slow)!.fallback!.stallTimeoutSec).toBe(630);
    expect(planFor(undefined, slow)!.stallTimeoutSec).toBe(630);
  });

  test("a search that only the own key can run does not count for the native Messages lane", () => {
    setEnv(allOn);
    expect(searchesWithoutOwnKey(planFor(undefined))).toBe(false);
    expect(searchesWithoutOwnKey(planFor(chatGptHelper))).toBe(true);
    expect(searchesWithoutOwnKey(undefined)).toBe(false);
    setEnv({});
    expect(searchesWithoutOwnKey(planFor(chatGptHelper))).toBe(true);
  });

  test("without a sign-in every other reason for no plan stays", () => {
    setEnv(allOn);
    expect(planFor(undefined, { ...config(providers.mistral), webSearchSidecar: { enabled: false } })).toBeUndefined();
    expect(planWebSearch(config(providers.mistral), parsed(), true, providers.mistral, "m", undefined)).toBeUndefined();
    const refused = parseRequest({ model: "m", input: "search", stream: true, tools: [{ type: "web_search" }], tool_choice: "none" });
    expect(planWebSearch(config(providers.mistral), refused, false, providers.mistral, "m", undefined)).toBeUndefined();
  });
});
