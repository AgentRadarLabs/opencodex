import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

// AGE-9400: a real gateway against a fake api.kimi.com. The answer is tests/fixtures/external/moonshot/search-response.json (see the
// kimi-code README). Each send is recorded with the account whose token it carried.
const answer = await Bun.file(`${import.meta.dir}/../fixtures/external/moonshot/search-response.json`).text();
const seen: { path: string; auth: string | null; platform: string | null; tools: string[] }[] = [];
/** Model sends to refuse with a 429, by their position among model sends (0 = first). */
let refuse = new Set<number>();
let searchStatus = 200;
let modelSends = 0;
let searchCalls = 1;
const sse = (chunks: object[]) => new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const chunk = (delta: object, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", model: "kimi-for-coding", choices: [{ index: 0, delta, finish_reason: finish }] });
const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (req.method !== "POST") return Response.json({ data: [{ id: "kimi-for-coding" }] });
  const record = { path, auth: req.headers.get("authorization"), platform: req.headers.get("x-msh-platform"), tools: [] as string[] };
  seen.push(record);
  if (path === "/coding/v1/search") return new Response(searchStatus === 200 ? answer : "refused", { status: searchStatus, headers: { "content-type": "application/json" } });
  const body = await req.json() as { tools?: { function?: { name: string } }[] };
  record.tools = body.tools?.map(tool => tool.function?.name ?? "") ?? [];
  const position = modelSends++;
  if (refuse.has(position)) return Response.json({ error: { message: "fixture quota refusal", type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "30" } });
  const answered = seen.filter(send => send.path === "/coding/v1/search").length;
  if (record.tools.includes("web_search") && answered < searchCalls) return sse([
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${answered}`, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: `fixture query ${answered}` }) } }] }),
    chunk({}, "tool_calls")]);
  return sse([chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")]);
} });
const base = `http://127.0.0.1:${fake.port}`;
const homes: string[] = [];
const processes: Bun.Subprocess[] = [];
async function gateway(env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "ocx-ar-kimi-")); homes.push(home);
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, "auth.json"), JSON.stringify({ kimi: { activeAccountId: "A", accounts: ["A", "B"].map(id => ({ id, loginId: `fixture-login-${id}`,
    credential: { access: `fixture-${id}`, refresh: `fixture-refresh-${id}`, expires: Date.now() + 3_600_000 } })) } }), { mode: 0o600 });
  writeFileSync(join(home, "config.json"), JSON.stringify({ hostname: "127.0.0.1", clientIntegrations: { codex: false }, defaultProvider: "kimi",
    providers: { kimi: { adapter: "openai-chat", baseUrl: "https://api.kimi.com/coding/v1", authMode: "oauth", models: ["kimi-for-coding"] } } }), { mode: 0o600 });
  // The Kimi host maps to the fake supplier; every other non-loopback request fails locally.
  writeFileSync(join(home, "network.ts"), `const original = globalThis.fetch; globalThis.fetch = ((input, init) => { const u = new URL(input instanceof Request ? input.url : String(input)); if (u.hostname === "api.kimi.com") return original(new Request(${JSON.stringify(base)} + u.pathname + u.search, new Request(input, init))); if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("non-loopback fixture request refused"); return original(input, init); }) as typeof fetch;`);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const port = probe.port; probe.stop(true);
  const proc = Bun.spawn([process.execPath, "--preload", join(home, "network.ts"), repoPath("src/cli/index.ts"), "start", "--port", String(port)], {
    cwd: repoPath(), env: { ...process.env, HOME: home, OPENCODEX_HOME: home, OPENCODEX_AGENTRADAR: "1", OPENCODEX_AGENTRADAR_PIN_REQUIRED: "",
      OPENCODEX_AGENTRADAR_KIMI_SIGNIN_SEARCH: "", ...env }, stdout: "ignore", stderr: "pipe",
  }); processes.push(proc);
  let log = "";
  void (async () => { for await (const piece of proc.stderr as ReadableStream<Uint8Array>) log += new TextDecoder().decode(piece); })();
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${url}/healthz`)).ok) return { url, log: () => log }; } catch { /* not listening yet */ }
    if (proc.exitCode !== null) break;
    await Bun.sleep(50);
  }
  throw new Error(`fixture gateway failed: ${log}`);
}
/** A pin is honoured on Messages and Chat only; unpinned calls use Responses. */
async function call(gw: { url: string }, headers: Record<string, string> = {}) {
  seen.length = 0; modelSends = 0;
  const messages = "x-agentradar-account-id" in headers;
  const response = await fetch(`${gw.url}${messages ? "/v1/messages" : "/v1/responses"}`, { method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers },
    body: JSON.stringify(messages
      ? { model: "kimi/kimi-for-coding", max_tokens: 64, stream: true, messages: [{ role: "user", content: "search" }], tools: [{ type: "web_search_20250305", name: "web_search" }] }
      : { model: "kimi/kimi-for-coding", input: "search", stream: true, tools: [{ type: "web_search" }] }) });
  return { status: response.status, text: await response.text(), sends: [...seen] };
}
const pin = { "x-agentradar-account-provider": "kimi", "x-agentradar-account-id": "B" };
const on = { OPENCODEX_AGENTRADAR_KIMI_SIGNIN_SEARCH: "1" };
const searches = (sends: typeof seen) => sends.filter(send => send.path === "/coding/v1/search");
afterAll(async () => {
  for (const proc of processes) proc.kill();
  await Promise.all(processes.map(proc => proc.exited));
  fake.stop(true);
  for (const home of homes) removeTreeWithRetry(home);
});

test("off: a pinned Kimi step with a web search is refused before any send, as before", async () => {
  const gw = await gateway({});
  const result = await call(gw, pin);
  expect(result.status, result.text).toBe(400);
  expect(result.text).toContain("cannot use helper models");
  expect(result.sends).toHaveLength(0);
});

test("on: a pinned step searches with the pinned account's token, and a refused search changes no account", async () => {
  const gw = await gateway(on);
  searchStatus = 200; refuse = new Set(); searchCalls = 1;
  const found = await call(gw, pin);
  expect(found.status, `${found.text}\n${gw.log()}`).toBe(200);
  expect(found.sends.map(send => [send.path, send.auth])).toEqual([["/coding/v1/chat/completions", "Bearer fixture-B"],
    ["/coding/v1/search", "Bearer fixture-B"], ["/coding/v1/chat/completions", "Bearer fixture-B"]]);
  expect(searches(found.sends)[0]!.platform).toBe("kimi_code_cli");
  expect(gw.log()).toContain("[web-search] kimiSignIn own-key search ok");
  for (const status of [401, 429]) {
    searchStatus = status;
    const refused = await call(gw, pin);
    expect(refused.status, refused.text).toBe(200);
    // One search send, no replay and no fallback; the step's own calls stay on the pin.
    expect(searches(refused.sends)).toHaveLength(1);
    expect(new Set(refused.sends.map(send => send.auth))).toEqual(new Set(["Bearer fixture-B"]));
  }
  expect(gw.log()).not.toContain("fixture query");
  expect(gw.log()).not.toContain("fixture-B");
});

test("on: the search follows the account serving the step when a 429 moves the step mid-turn", async () => {
  const gw = await gateway(on);
  // Search, then the next model send is refused and the step moves; its replay asks for a second search.
  searchStatus = 200; refuse = new Set([1]); searchCalls = 2;
  const result = await call(gw);
  expect(result.status, `${result.text}\n${gw.log()}`).toBe(200);
  expect(result.sends.map(send => [send.path, send.auth])).toEqual([["/coding/v1/chat/completions", "Bearer fixture-A"],
    ["/coding/v1/search", "Bearer fixture-A"], ["/coding/v1/chat/completions", "Bearer fixture-A"],
    ["/coding/v1/chat/completions", "Bearer fixture-B"], ["/coding/v1/search", "Bearer fixture-B"], ["/coding/v1/chat/completions", "Bearer fixture-B"]]);
});
