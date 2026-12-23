import { afterEach, describe, expect, test } from "bun:test";
import { AGENTRADAR_KEY_SEARCH, agentRadarKeySearch } from "../../src/lib/agentradar-native-search";
import { planWebSearch } from "../../src/web-search";
import { runKeyWebSearch } from "../../src/web-search/key-search-executor";
import { parseRequest } from "../../src/responses/parser";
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
      expect(planWebSearch(config(provider), parsed(), false, provider, "m", undefined, { providerName: "p" })).toBeUndefined();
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
