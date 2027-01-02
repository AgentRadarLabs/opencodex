import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { MAX_JSON_BODY_CONTAINERS } from "../../src/lib/json-container-count";
import { repoPath } from "../helpers/repo-root";
import { agentRadarAccountPin, noteAgentRadarAccountDispatch, withAgentRadarServedAccount } from "../../src/lib/agentradar-account-pin";
import { handleResponses } from "../../src/server/responses";
import { resetAgentTaskRecoveryState } from "../../src/server/responses/agent-task-recovery";
import { codexHeaders, encryptedInput, originalFetch, recoverySse, routedConfig } from "../helpers/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const seen: { auth: string | null; internal: string[]; search: boolean }[] = [];
let refusal = 0;
let hold: (() => void) | undefined;
let entered: (() => void) | undefined;
function stream(events: [string, object][]) {
  return new Response(events.map(([type, body]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}
const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  if (req.method !== "POST") return Response.json({ data: [{ id: "claude-stub", type: "model" }, { id: "gpt-5.5", type: "model" }] });
  if (new URL(req.url).pathname.includes("codex/images/")) {
    seen.push({ auth: req.headers.get("authorization"), internal: [...req.headers.keys()].filter(key => key.startsWith("x-agentradar-")), search: false });
    return Response.json({ created: 1, data: [{ b64_json: "aGk=" }] });
  }
  if (new URL(req.url).pathname.includes("codex/responses")) {
    seen.push({ auth: req.headers.get("authorization"), internal: [...req.headers.keys()].filter(key => key.startsWith("x-agentradar-")), search: false });
    if (refusal) return Response.json({ error: { type: "fixture_error", message: "fixture codex refusal" } }, { status: refusal });
    const item = { type: "message", id: "msg_codex", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
    return stream([["response.created", { response: { id: "resp_codex", object: "response", status: "in_progress", output: [] } }],
      ["response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "ok" }],
      ["response.output_item.done", { output_index: 0, item }],
      ["response.completed", { response: { id: "resp_codex", object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]]);
  }
  const body = await req.json() as { tools?: { type?: string; name?: string }[]; messages?: unknown[] };
  const search = body.tools?.some(tool => tool.type === "web_search_20250305") ?? false;
  seen.push({ auth: req.headers.get("authorization"), internal: [...req.headers.keys()].filter(key => key.startsWith("x-agentradar-")), search });
  if (entered) { const notify = entered; entered = undefined; notify(); await new Promise<void>(resolve => { hold = resolve; }); }
  if (refusal === 400) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "You're out of extra usage. Add more at claude.ai/settings/usage and keep going." } }, { status: 400 });
  if (refusal) return Response.json({ type: "error", error: refusal === 403
    ? { type: "permission_error", message: "Your organization has disabled Claude subscription access for Claude Code. Use an Anthropic API key instead, or ask your admin to enable access." }
    : { type: "rate_limit_error", message: "fixture quota refusal" } }, { status: refusal, headers: refusal === 429
      ? { "retry-after": "30", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-5h-status": "rejected" } : {} });
  if (!search && body.tools?.some(tool => tool.name?.endsWith("web_search")) && !JSON.stringify(body.messages).includes("tool_result")) return stream([
    ["message_start", { message: { id: "msg_search", type: "message", role: "assistant", model: "claude-stub", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
    ["content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_search", name: body.tools.find(tool => tool.name?.endsWith("web_search"))!.name, input: {} } }],
    ["content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: "fixture query" }) } }],
    ["content_block_stop", { index: 0 }], ["message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }], ["message_stop", {}],
  ]);
  return stream([
    ["message_start", { message: { id: "msg_fixture", type: "message", role: "assistant", model: "claude-stub", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }], ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }], ["message_stop", {}],
  ]);
} });
const base = `http://127.0.0.1:${fake.port}`;
const homes: string[] = [];
const processes: Bun.Subprocess[] = [];
const pin = (provider = "claude", id = "A") => ({ "x-agentradar-account-provider": provider, "x-agentradar-account-id": id });
async function gateway(enabled = true, extra: object = {}, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "ocx-ar-port-")); homes.push(home);
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, "codex-accounts.json"), JSON.stringify(Object.fromEntries(["acct1", "acct2"].map(id => [id, { credential: { accessToken: `fixture-codex-${id}`, refreshToken: `fixture-refresh-${id}`, expiresAt: Date.now() + 3_600_000, chatgptAccountId: `fixture-chatgpt-${id}` }, generation: 0 }]))), { mode: 0o600 });
  writeFileSync(join(home, "auth.json"), JSON.stringify({ anthropic: { activeAccountId: "B", selectionRevision: "fixture-selection", accounts: ["A", "B", "C"].map(id => ({ id,
    loginId: `fixture-login-${id}`, credential: { access: `fixture-${id}`, refresh: `fixture-refresh-${id}`, expires: Date.now() + 3_600_000 }, ...(id === "C" ? { needsReauth: true } : {}) })) } }), { mode: 0o600 });
  writeFileSync(join(home, "config.json"), JSON.stringify({ hostname: "127.0.0.1", clientIntegrations: { codex: false }, defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true, strategy: "round-robin", autoSwitchThreshold: 0 },
    providers: { anthropic: { adapter: "anthropic", baseUrl: base, authMode: "oauth", allowPrivateNetwork: true, models: ["claude-stub", "claude-blind"],
      modelCapabilities: { "claude-blind": { inputModalities: ["text"] } } }, other: { adapter: "openai-chat", baseUrl: base, apiKey: "fixture-other", models: ["other-stub"], allowPrivateNetwork: true } },
    ...extra }), { mode: 0o600 });
  // The canonical Codex host maps to the fake supplier; every other non-loopback request fails locally.
  writeFileSync(join(home, "network.ts"), `const original = globalThis.fetch; globalThis.fetch = ((input, init) => { const u = new URL(input instanceof Request ? input.url : String(input)); if (u.hostname === "chatgpt.com") return original(new Request(${JSON.stringify(base)} + u.pathname + u.search, new Request(input, init))); if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("non-loopback fixture request refused"); return original(input, init); }) as typeof fetch;`);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const port = probe.port; probe.stop(true);
  const proc = Bun.spawn([process.execPath, "--preload", join(home, "network.ts"), repoPath("src/cli/index.ts"), "start", "--port", String(port)], {
    cwd: repoPath(), env: { ...process.env, HOME: home, OPENCODEX_HOME: home, OPENCODEX_AGENTRADAR: enabled ? "1" : "0", OPENCODEX_AGENTRADAR_PIN_REQUIRED: "", ...env }, stdout: "ignore", stderr: "pipe",
  }); processes.push(proc);
  let log = "";
  void (async () => { for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) log += new TextDecoder().decode(chunk); })();
  const url = `http://127.0.0.1:${port}`;
  let error: unknown;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${url}/healthz`)).ok) return { url, home, proc, log: () => log }; } catch (caught) { error = caught; }
    if (proc.exitCode !== null) break;
    await Bun.sleep(50);
  }
  throw new Error(`fixture gateway failed: ${String(error)} ${log}`);
}
type Gateway = Awaited<ReturnType<typeof gateway>>;
async function call(gw: Gateway, headers: Record<string, string> = {}, body: object = {}, path = "/v1/messages") {
  const start = seen.length;
  const response = await fetch(`${gw.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers },
    body: JSON.stringify(path === "/v1/responses" ? { model: "anthropic/claude-stub", input: "hi", stream: true, ...body } : path === "/v1/chat/completions" ? { model: "anthropic/claude-stub", messages: [{ role: "user", content: "hi" }], ...body }
      : { model: "claude-stub", max_tokens: 16, messages: [{ role: "user", content: "hi" }], ...body }) });
  return { status: response.status, served: response.headers.get("x-agentradar-served-account-id"), text: await response.text(), sends: seen.slice(start) };
}
afterAll(async () => {
  hold?.();
  for (const proc of processes) proc.kill();
  await Promise.all(processes.map(proc => proc.exited));
  fake.stop(true);
  for (const home of homes) removeTreeWithRetry(home);
});

test("AgentRadar parsing and dispatch-only attribution stay opt-in", () => {
  const previous = process.env.OPENCODEX_AGENTRADAR;
  try {
    delete process.env.OPENCODEX_AGENTRADAR;
    expect(agentRadarAccountPin(new Headers(pin()))).toBeNull();
    expect(agentRadarAccountPin(new Headers())).toBeUndefined();
    process.env.OPENCODEX_AGENTRADAR = "1";
    expect(agentRadarAccountPin(new Headers(pin()))).toEqual({ provider: "claude", accountId: "A" });
    for (const headers of [pin("other"), pin("claude", "has space"), { "x-agentradar-account-id": "A" }]) expect(agentRadarAccountPin(new Headers(headers))).toBeNull();
    // AGE-7734: the server marks an account it picked from the company's AI order ("1" only).
    expect(agentRadarAccountPin(new Headers({ ...pin(), "x-agentradar-account-pick": "1" }))).toEqual({ provider: "claude", accountId: "A", pick: true });
    expect(agentRadarAccountPin(new Headers({ ...pin(), "x-agentradar-account-pick": "yes" }))).toEqual({ provider: "claude", accountId: "A" });
    const context = {};
    expect(withAgentRadarServedAccount(new Response(), context).headers.has("x-agentradar-served-account-id")).toBe(false);
    noteAgentRadarAccountDispatch(context, "A");
    expect(withAgentRadarServedAccount(new Response(), context).headers.get("x-agentradar-served-account-id")).toBe("A");
  } finally { if (previous === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = previous; }
});

test("real gateway pins both ingresses, refuses escapes and helpers, and never rotates a refused pin", async () => {
  const gw = await gateway(true, { visionSidecar: { backend: "routed", model: "anthropic/claude-stub" } });
  for (const path of ["/v1/messages", "/v1/chat/completions"]) {
    const result = await call(gw, { ...pin(), "x-api-key": "sk-ant-fixture-caller" }, {}, path);
    expect(result.status, result.text).toBe(200); expect(result.served).toBe("A");
    expect(result.sends.map(send => send.auth)).toEqual(["Bearer fixture-A"]);
    expect(result.sends.every(send => send.internal.length === 0)).toBe(true);
  }
  for (const headers of [pin("claude", "missing"), pin("claude", "C"), pin("grok"), pin("codex", "__main__"), pin("claude", "has space")]) {
    const result = await call(gw, headers); expect(result.status).toBeGreaterThanOrEqual(400); expect(result.sends).toHaveLength(0); expect(result.served).toBeNull();
  }
  for (const body of [{ model: "other/other-stub" }, { model: "claude-blind", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" } }] }] }]) {
    const result = await call(gw, pin(), body); expect(result.status).toBeGreaterThanOrEqual(400); expect(result.sends).toHaveLength(0); expect(result.served).toBeNull();
  }
  const codexGateway = await gateway(true, { activeCodexAccountId: "acct2",
    codexAccounts: ["acct1", "acct2"].map(id => ({ id, email: `${id}@example.invalid`, isMain: false, chatgptAccountId: `fixture-chatgpt-${id}` })),
    providers: { anthropic: { adapter: "anthropic", baseUrl: base, authMode: "oauth", allowPrivateNetwork: true, models: ["claude-stub"] },
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } } });
  const codex = await call(codexGateway,{ ...pin("codex", "acct1"), authorization: "Bearer caller-must-not-forward", "chatgpt-account-id": "caller-account" }, { model: "openai/gpt-5.5" }, "/v1/chat/completions");
  expect(codex.status, `${codex.text}\n${codexGateway.log()}`).toBe(200); expect(codex.served).toBe("acct1");
  expect(codex.sends.map(send => send.auth)).toEqual(["Bearer fixture-codex-acct1"]);
  const unsupported = await call(gw, pin(), { model: "anthropic/claude-stub", input: "hi" }, "/v1/responses/compact");
  expect(unsupported.status).toBe(400); expect(unsupported.sends).toHaveLength(0);
  const search = await call(gw, pin(), { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }] });
  expect(search.status, search.text).toBe(200); expect(search.sends.some(send => send.search)).toBe(true);
  expect(new Set(search.sends.map(send => send.auth))).toEqual(new Set(["Bearer fixture-A"]));
  for (const status of [400, 403, 429]) {
    const isolated = await gateway(); refusal = status;
    try {
      const result = await call(isolated, pin()); expect(result.status, result.text).toBe(status);
      expect(result.sends.map(send => send.auth)).toEqual(["Bearer fixture-A"]); expect(result.served).toBe("A");
    } finally { refusal = 0; }
  }
  const disabled = await gateway(false);
  const refused = await call(disabled, pin()); expect(refused.status).toBe(400); expect(refused.sends).toHaveLength(0);
}, 45_000);

// AGE-10587: a pin never leaves its account through a combo, and /v1/responses honours it on POST only.
test("a pinned combo is refused before any decision call, on every pinned door", async () => {
  const gw = await gateway(true, { combos: { auto: { alias: "jev-auto", strategy: "jev", decisionModel: "other/other-stub",
    targets: [{ provider: "anthropic", model: "claude-stub" }, { provider: "anthropic", model: "claude-blind" }] } } });
  const tools = [{ type: "function", name: "exec_command", parameters: { type: "object" } }];
  const doors = [["/v1/messages", {}], ["/v1/chat/completions", {}], ["/v1/responses", { tools }]] as const;
  // Control: unpinned, the combo really does ask its decision model, so the zero below is not vacuous.
  const control = await call(gw, {}, { model: "jev-auto", tools }, "/v1/responses");
  expect(control.sends.map(send => send.auth), control.text).toContain("Bearer fixture-other");
  for (const [path, body] of doors) {
    const result = await call(gw, pin(), { ...body, model: "jev-auto" }, path);
    expect(result.status, `${path} ${result.text}`).toBe(400); expect(result.sends, path).toHaveLength(0);
    expect(result.text).toContain("AgentRadar pinned account cannot serve a combo");
  }
}, 45_000);

test("a pinned POST /v1/responses stays on its account; other shapes are refused", async () => {
  const codexGateway = await gateway(true, { activeCodexAccountId: "acct2",
    codexAccounts: ["acct1", "acct2"].map(id => ({ id, email: `${id}@example.invalid`, isMain: false, chatgptAccountId: `fixture-chatgpt-${id}` })),
    providers: { anthropic: { adapter: "anthropic", baseUrl: base, authMode: "oauth", allowPrivateNetwork: true, models: ["claude-stub"] },
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } } });
  const caller = { authorization: "Bearer caller-must-not-forward", "chatgpt-account-id": "caller-account" };
  for (const status of [0, 500, 429]) {
    refusal = status;
    try {
      const result = await call(codexGateway, { ...pin("codex", "acct1"), ...caller },
        { model: "openai/gpt-5.5", input: [{ role: "user", content: "hi" }], stream: true }, "/v1/responses");
      expect(result.status, `${result.text}\n${codexGateway.log()}`).toBe(status || 200);
      expect(result.text).toContain(status ? "fixture codex refusal" : "response.completed");
      expect(result.served).toBe("acct1");
      expect(new Set(result.sends.map(send => send.auth))).toEqual(new Set(["Bearer fixture-codex-acct1"]));
      expect(result.sends.every(send => send.internal.length === 0)).toBe(true);
    } finally { refusal = 0; }
  }
  const gw = await gateway(true, { agentTaskRecovery: { enabled: true } });
  const claude = await call(gw, { ...pin(), ...caller }, {}, "/v1/responses");
  expect(claude.status, claude.text).toBe(200); expect(claude.served).toBe("A"); expect(claude.text).toContain("response.completed");
  expect(claude.sends.map(send => send.auth)).toEqual(["Bearer fixture-A"]);
  const task = await call(gw, { ...pin(), ...Object.fromEntries(codexHeaders()) }, { input: encryptedInput() }, "/v1/responses");
  expect(task.sends.filter(send => send.auth !== "Bearer fixture-A"), task.text).toEqual([]);
  const other = await call(gw, pin(), { model: "other/other-stub" }, "/v1/responses");
  expect(other.status, other.text).toBe(400); expect(other.sends).toHaveLength(0);
  const elsewhere = await call(gw, pin(), { model: "other/other-stub" });
  expect(elsewhere.status, elsewhere.text).toBe(404); expect(elsewhere.sends).toHaveLength(0);
  const upgrade = await fetch(`${gw.url}/v1/responses`, { headers: { upgrade: "websocket", connection: "Upgrade", ...pin() } });
  expect(upgrade.status).toBe(400); expect(await upgrade.text()).toContain("only honoured on");
  refusal = 429;
  try {
    const limited = await call(gw, pin(), {}, "/v1/responses");
    expect(limited.status, limited.text).toBe(429); expect(limited.served).toBe("A");
    expect(limited.sends.map(send => send.auth)).toEqual(["Bearer fixture-A"]);
  } finally { refusal = 0; }
}, 45_000);

test("AGE-10587: agent-task recovery under a pin never uses the caller's own login", async () => {
  const previous = process.env.OPENCODEX_AGENTRADAR;
  const release = acquireOwnedSpendHome();
  const config = routedConfig({ enabled: true });
  config.providers.xai = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth", models: ["grok-stub"] };
  const sent: (string | null)[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input, init).headers.get("authorization"));
    return new Response(recoverySse("Read nonce.txt exactly."));
  }) as typeof fetch;
  const run = (pinned: boolean) => handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
    headers: codexHeaders("acct-caller", { "content-type": "application/json" }),
    body: JSON.stringify({ model: "xai/grok-stub", input: encryptedInput(), stream: false }) }), config, { model: "", provider: "" }, {
    admission: { kind: "loopback", source: "loopback" },
    ...(pinned ? { agentRadarAccount: { provider: "grok" as const, accountId: "gA" } } : {}),
  });
  try {
    process.env.OPENCODEX_AGENTRADAR = "1";
    await (await run(true)).text();
    expect(sent).toEqual([]);
    // Control: unpinned, the same turn does recover on the caller's own login.
    await (await run(false)).text();
    expect(sent[0]).toStartWith("Bearer ey");
  } finally {
    globalThis.fetch = originalFetch; resetAgentTaskRecoveryState(); release?.();
    if (previous === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = previous;
  }
});

// AGE-7846: the bridge pins image generation to a ChatGPT account; a pinned image is served by that account or refused, and a
// pin-required gateway (off by default) refuses every unpinned model or image call.
test("image generation honours a ChatGPT pin with no fall-over, and a pin-required gateway refuses unpinned calls", async () => {
  const codexPool = { activeCodexAccountId: "acct2",
    codexAccounts: ["acct1", "acct2"].map(id => ({ id, email: `${id}@example.invalid`, isMain: false, chatgptAccountId: `fixture-chatgpt-${id}` })),
    providers: { anthropic: { adapter: "anthropic", baseUrl: base, authMode: "oauth", allowPrivateNetwork: true, models: ["claude-stub"] },
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } } };
  const image = { model: "gpt-image-2", prompt: "a cat", n: 1 };
  const gw = await gateway(true, codexPool);
  for (const id of ["acct1", "acct2", "acct1"]) {
    const pinned = await call(gw, { ...pin("codex", id), authorization: "Bearer caller-must-not-forward" }, image, "/v1/images/generations");
    expect(pinned.status, `${pinned.text}\n${gw.log()}`).toBe(200); expect(pinned.served).toBe(id);
    expect(pinned.sends.map(send => send.auth)).toEqual([`Bearer fixture-codex-${id}`]);
    expect(pinned.sends.every(send => send.internal.length === 0)).toBe(true);
  }
  const pool = await call(gw, {}, image, "/v1/images/generations");
  expect(pool.status, pool.text).toBe(200); expect(pool.sends).toHaveLength(1); expect(pool.served).not.toBeNull();
  for (const [headers, path] of [[pin("claude", "A"), "/v1/images/generations"], [pin("codex", "missing"), "/v1/images/generations"],
    [pin("codex", "has space"), "/v1/images/generations"], [pin("codex", "__main__"), "/v1/images/generations"],
    [pin("codex", "acct1"), "/v1/images/edits"]] as const) {
    const refused = await call(gw, headers, image, path);
    expect(refused.status, `${path} ${refused.text}`).toBeGreaterThanOrEqual(400); expect(refused.sends).toHaveLength(0); expect(refused.served).toBeNull();
  }
  const required = await gateway(true, codexPool, { OPENCODEX_AGENTRADAR_PIN_REQUIRED: "1" });
  for (const path of ["/v1/messages", "/v1/chat/completions", "/v1/responses", "/v1/responses/compact", "/v1/images/generations", "/v1/images/edits"]) {
    const refused = await call(required, {}, path.startsWith("/v1/images/") ? image : {}, path);
    expect(refused.status, path).toBe(400); expect(refused.text).toContain("serves only calls pinned to an account"); expect(refused.sends).toHaveLength(0);
  }
  const pinnedMessage = await call(required, pin());
  expect(pinnedMessage.status, pinnedMessage.text).toBe(200); expect(pinnedMessage.served).toBe("A");
  const pinnedImage = await call(required, pin("codex", "acct2"), image, "/v1/images/generations");
  expect(pinnedImage.status, pinnedImage.text).toBe(200); expect(pinnedImage.served).toBe("acct2");
  expect((await fetch(`${required.url}/healthz`)).ok).toBe(true);
  expect((await fetch(`${required.url}/v1/models`)).status).toBe(200);
}, 45_000);

test("fresh and warm gateways agree on keyed hash seat independently of baseline and persisted affinity", async () => {
  const first = await gateway(); const second = await gateway();
  const session = "11111111-1111-4111-8111-111111111111";
  const expected = ["A", "B"].sort((a, b) => createHash("sha256").update(`${createHash("sha256").update(session).digest("hex").slice(0, 32)}\0${b}`).digest("hex").localeCompare(createHash("sha256").update(`${createHash("sha256").update(session).digest("hex").slice(0, 32)}\0${a}`).digest("hex")))[0];
  for (const gw of [first, second, first]) {
    const result = await call(gw, {}, { metadata: { user_id: JSON.stringify({ session_id: session, tk: crypto.randomUUID() }) } });
    expect(result.status, result.text).toBe(200); expect(result.served).toBe(expected);
  }
}, 30_000);

test("AGE-10587: a pinned POST /v1/responses is held to the body limits of an unpinned one", async () => {
  const gw = await gateway(true, {}, { OPENCODEX_ADMIN_AUTH_TOKEN: "fixture-admin" });
  const over = "[" + Array.from({ length: MAX_JSON_BODY_CONTAINERS }, () => "[]").join(",") + "]";
  for (const headers of [{}, pin()]) {
    const refused = await call(gw, headers, { list: JSON.parse(over) }, "/v1/responses");
    expect(refused.status, refused.text).toBe(413);
    expect(refused.sends).toHaveLength(0);
    // The body's reservation and facts live on the request admission saw, so the row must carry its size.
    expect((await call(gw, headers, {}, "/v1/responses")).status).toBe(200);
  }
  const { logs } = await (await fetch(`${gw.url}/api/logs`, { headers: { "x-opencodex-api-key": "fixture-admin" } })).json() as { logs: { status: number; requestBody?: { decodedBytes: number } }[] };
  const served = logs.filter(row => row.status === 200);
  expect(served).toHaveLength(2);
  expect(served.map(row => (row.requestBody?.decodedBytes ?? 0) > 0)).toEqual([true, true]);
}, 30_000);
