// AgentRadar (Vadym 23379, "retry once on the same account+model", "never burn prompt cache"): a short 429 is
// retried once on the same account before any hold or move, a refused session stays on its new account while
// that account is eligible, and every 429 logs its kind. Every case asserts the exact upstream calls per account.
// Responses carry headers only (no provider 429 fixture is recorded); the 200 shape is the one the sibling
// revoked-token tests already use.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { OcxConfig } from "../../src/types";
import {
  createAnthropicInstanceFixture, instanceFixtureCredential, type AnthropicInstanceFixture,
} from "../helpers/anthropic-instance-fixture";

type Rec = Record<string, unknown>;
const THIRD_ID = "shared-slot-3";
const THIRD_ACCESS = "synthetic-anthropic-3-access";
const THIRD_UUID = "55555555-5555-4555-8555-555555555555";
const BODY_SENTINEL = "SENTINEL-BODY-TEXT-MUST-NOT-LOG";
const originalAgentRadar = process.env.OPENCODEX_AGENTRADAR;
let f: AnthropicInstanceFixture;
let ingress: typeof import("../../src/server/claude-messages");
let identity: typeof import("../../src/oauth/anthropic-identity");
let pacing: typeof import("../../src/providers/request-pacing");
let releaseSpend: (() => void) | undefined;
let calls: string[];
let clockOffset: number;
const restorations: Array<() => void> = [];
let warnings: string[];

const label = (accountId: string) => createHash("sha256").update(accountId).digest("hex").slice(0, 8);
const score = (key: string, id: string) => createHash("sha256").update(`${key}\0${id}`).digest("hex");
/** The pool's rendezvous order for a session: highest sha256(key \0 account) first. */
function rank(key: string, ids: readonly string[]): string[] { return [...ids].sort((a, b) => (score(key, b) > score(key, a) ? 1 : -1)); }
/** A session key whose hash order over `ids` starts with `order`. */
function sessionWithOrder(prefix: string, ids: readonly string[], order: readonly string[]): string {
  for (let i = 0; i < 5000; i++) {
    const key = `${prefix}-${i}`;
    const ranked = rank(key, ids);
    if (order.every((id, index) => ranked[index] === id)) return key;
  }
  throw new Error("no session key found for the wanted hash order");
}
const anthropicLines = () => warnings.filter(line => line.startsWith("[anthropic-429]"));

beforeEach(async () => {
  process.env.OPENCODEX_AGENTRADAR = "1";
  f = await createAnthropicInstanceFixture({ anthropic: { enabled: true, strategy: "round-robin" } });
  [ingress, identity, pacing] = await Promise.all([
    import("../../src/server/claude-messages"), import("../../src/oauth/anthropic-identity"), import("../../src/providers/request-pacing"),
  ]);
  releaseSpend = (await import("../helpers/owned-spend-home")).acquireOwnedSpendHome();
  (await import("../../src/responses/reasoning-replay-cache")).clearReasoningReplayCacheForTests();
  calls = [];
  warnings = [];
  clockOffset = 0;
  const realNow = Date.now.bind(Date);
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  restorations.push(() => clock.mockRestore(), () => warn.mockRestore());
  f.config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
  f.config.providers.anthropic!.models = [f.model];
  f.publishConfig();
});

afterEach(async () => {
  for (const restore of restorations.splice(0).reverse()) restore();
  pacing?.resetProviderRequestPacingForTest();
  releaseSpend?.();
  releaseSpend = undefined;
  await f?.dispose();
  if (originalAgentRadar === undefined) delete process.env.OPENCODEX_AGENTRADAR;
  else process.env.OPENCODEX_AGENTRADAR = originalAgentRadar;
});

type Reply = (accountId: string, callIndex: number) => Response;
const accountIdForToken = (token: string): string => {
  if (token === THIRD_ACCESS) return THIRD_ID;
  const slot = [1, 2].find(candidate => token === instanceFixtureCredential("anthropic", candidate).access);
  return slot ? f.ids[slot - 1]! : `unknown:${token}`;
};

function ok(model: string): Response {
  return Response.json({ id: "msg_fixture", type: "message", role: "assistant", model,
    content: [{ type: "text", text: "fixture reply" }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 9, output_tokens: 3 } });
}
/** A 429 with headers only. */
const limited = (headers: Record<string, string> = {}, body: string | null = null): Response => new Response(body, { status: 429, headers });

async function seed(config: OcxConfig = f.config, third = false): Promise<void> {
  await f.seed(["anthropic"]);
  if (third) {
    const credential = { access: THIRD_ACCESS, refresh: "synthetic-anthropic-3-refresh", expires: Date.now() + 3_600_000,
      source: "oauth" as const, accountId: THIRD_UUID, anthropicIdentity: identity.bindAnthropicIdentity(THIRD_ACCESS, THIRD_UUID) };
    await f.store.saveCredential("anthropic", credential);
    await f.store.mutateStore(auth => {
      const set = auth.anthropic!;
      set.accounts[2]!.id = THIRD_ID;
      set.activeAccountId = f.ids[0];
    });
  }
  config.providers.anthropic!.fetch = (async (_input, init) => {
    const headers = new Headers(init?.headers);
    const account = accountIdForToken(headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    const index = calls.length;
    calls.push(account);
    return reply(account, index);
  }) as typeof fetch;
}
let reply: Reply = () => { throw new Error("no reply set"); };

/** The session key reaches the pool from the x-claude-code-session-id header as-is (no metadata session). */
function requestBody(_sessionKey: string): Rec {
  return { model: `anthropic/${f.model}`, max_tokens: 64, stream: false,
    messages: [{ role: "user", content: "fixture question" }] };
}

async function send(sessionKey: string, extraHeaders: Record<string, string> = {}) {
  const requestId = crypto.randomUUID();
  const response = await ingress.handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-admission-token",
      "x-api-key": "fixture-caller-key", "x-claude-code-session-id": sessionKey, ...extraHeaders },
    body: JSON.stringify(requestBody(sessionKey)),
  }), f.config, { model: "", provider: "" }, { requestId, start: Date.now() });
  const text = await response.text();
  return { response, text };
}
const counts = () => ({
  a: calls.filter(id => id === f.ids[0]).length, b: calls.filter(id => id === f.ids[1]).length, c: calls.filter(id => id === THIRD_ID).length,
});
const eligible = () => f.routing.anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(Date.now());
const pin = (accountId: string) => ({ "x-agentradar-account-provider": "claude", "x-agentradar-account-id": accountId });

describe("short 429: one retry on the same account before any move", () => {
  test("a: short 429 then 200: exactly 2 calls, both on A, none on B, A not held, one log line", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("a", [A, B], [A]);
    reply = (_account, index) => index === 0 ? limited({}, BODY_SENTINEL) : ok(f.model);
    const { response, text } = await send(key);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A]);
    expect(counts()).toEqual({ a: 2, b: 0, c: 0 });
    expect(eligible()).toContain(A);
    // i: one line, values from headers only, no body text, no failover line.
    expect(anthropicLines()).toEqual([`[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=none action=retry-same`]);
    expect(warnings.join("\n")).not.toContain(BODY_SENTINEL);
    expect(warnings.join("\n")).not.toContain("failing over");
  });

  test("b: short 429 twice: exactly 3 calls A, A, B; A held; two log lines", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("b", [A, B], [A]);
    reply = (account) => account === A ? limited({}, BODY_SENTINEL) : ok(f.model);
    const { response, text } = await send(key);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A, B]);
    expect(counts()).toEqual({ a: 2, b: 1, c: 0 });
    expect(eligible()).not.toContain(A);
    expect(anthropicLines()).toEqual([
      `[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=none action=retry-same`,
      `[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=none action=move`,
    ]);
    expect(warnings.join("\n")).not.toContain(BODY_SENTINEL);
    expect(warnings.filter(line => line.includes("failing over"))).toHaveLength(1);
  });

  test("c: unified-status rejected on the 7d window: exactly 2 calls A then B, no same-account retry", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("c", [A, B], [A]);
    const reset = String(Math.floor(Date.now() / 1000) + 3 * 86_400);
    reply = (account) => account === A ? limited({
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected",
      "anthropic-ratelimit-unified-7d-reset": reset,
    }) : ok(f.model);
    const { response, text } = await send(key);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(counts()).toEqual({ a: 1, b: 1, c: 0 });
    expect(anthropicLines()).toEqual([`[anthropic-429] acct=${label(A)} kind=shared-quota unified=rejected window=7d retryAfterS=none action=move`]);
  });

  test("d: Retry-After 30 s: no same-account retry, A then B", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("d", [A, B], [A]);
    reply = (account) => account === A ? limited({ "retry-after": "30" }) : ok(f.model);
    const { response, text } = await send(key);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(counts()).toEqual({ a: 1, b: 1, c: 0 });
    expect(anthropicLines()).toEqual([`[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=30 action=move`]);
  });

  test("e: pinned request with a short 429: exactly 2 calls on A, then the 429 is returned, never B", async () => {
    await seed();
    const [A, B] = f.ids;
    reply = () => limited();
    const { response } = await send("pinned-session", pin(A));
    expect(response.status).toBe(429);
    expect(calls).toEqual([A, A]);
    expect(counts()).toEqual({ a: 2, b: 0, c: 0 });
    expect(anthropicLines()).toEqual([
      `[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=none action=retry-same`,
      `[anthropic-429] acct=${label(A)} kind=shared-quota unified=none window=none retryAfterS=none action=return`,
    ]);
    expect(warnings.some(line => line.includes("failing over"))).toBe(false);
    expect(eligible()).not.toContain(A);
    expect(eligible()).toContain(B);
  });

  test("h: stock mode (OPENCODEX_AGENTRADAR unset): short 429 keeps the stock same-account retry, no AgentRadar log line", async () => {
    delete process.env.OPENCODEX_AGENTRADAR;
    await seed();
    const [A] = f.ids;
    reply = (_account, index) => index === 0 ? limited() : ok(f.model);
    const { response, text } = await send("stock-session");
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A]);
    expect(anthropicLines()).toEqual([]);
  });

  test("h: stock mode, short 429 twice: stock retries A once and returns the 429 (no move), as on main", async () => {
    delete process.env.OPENCODEX_AGENTRADAR;
    await seed();
    const [A] = f.ids;
    reply = () => limited();
    const { response } = await send("stock-session-2");
    expect(response.status).toBe(429);
    expect(calls).toEqual([A, A]);
    expect(anthropicLines()).toEqual([]);
  });
});

describe("stay on the account a refusal moved the session to", () => {
  test("f: S moved A to B stays on B for its next 3 requests after A's hold ends; a new session hashing to A still goes to A", async () => {
    await seed();
    const [A, B] = f.ids;
    const S = sessionWithOrder("f-moved", [A, B], [A]);
    const N = sessionWithOrder("f-new", [A, B], [A]);
    expect(S).not.toBe(N);
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "30" }) : ok(f.model);
    let result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B]);
    // A's 30 s hold ends; the hash alone would return S to A.
    clockOffset = 120_000;
    expect(eligible()).toContain(A);
    for (let i = 0; i < 3; i++) {
      result = await send(S);
      expect(result.response.status, result.text).toBe(200);
    }
    expect(calls).toEqual([A, B, B, B, B]);
    expect(counts()).toEqual({ a: 1, b: 4, c: 0 });
    // A new session keeps the hash placement.
    result = await send(N);
    expect(result.response.status, result.text).toBe(200);
    expect(calls.at(-1)).toBe(A);
    expect(counts()).toEqual({ a: 2, b: 4, c: 0 });
  });

  test("f: an idle entry expires after one hour and the hash places the session again", async () => {
    await seed();
    const [A, B] = f.ids;
    const S = sessionWithOrder("f-idle", [A, B], [A]);
    // Credentials outlive the advanced clock, so only the entry's own one-hour idle life is under test.
    await f.store.mutateStore(auth => { for (const account of auth.anthropic!.accounts) account.credential.expires = Date.now() + 10 * 3_600_000; });
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "30" }) : ok(f.model);
    await send(S);
    expect(calls).toEqual([A, B]);
    // 30 minutes on (A's hold is long over) the session is still on B and the entry's idle clock restarts.
    clockOffset = 30 * 60_000;
    let result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, B]);
    // More than an hour idle: the entry is gone and the hash places the session again.
    clockOffset = 30 * 60_000 + 61 * 60_000;
    result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, B, A]);
  });

  test("g: B refuses another session, so S's entry for B is dropped and S is placed by normal picking", async () => {
    await seed(f.config, true);
    const ids = [f.ids[0], f.ids[1], THIRD_ID];
    const [A, B, C] = ids;
    const S = sessionWithOrder("g-s", ids, [A, B, C]);
    const T = sessionWithOrder("g-t", ids, [B, C]);
    reply = (account, index) => (index === 0 && account === A) || (account === B && index === 2) ? limited({ "retry-after": "300" }) : ok(f.model);
    // S: A refuses, S moves to B (its hash runner-up) and stays there.
    let result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B]);
    // T: its hash winner among the eligible is B; B refuses (300 s) and T moves to C.
    result = await send(T);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, B, C]);
    // S: B is no longer eligible, the entry is gone, normal hashing over the eligible places S on C.
    result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, B, C, C]);
    // Every hold ends: with no entry left S returns to its hash winner A (a surviving entry would send it to B).
    clockOffset = 400_000;
    result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, B, C, C, A]);
  });

  test("g: B refuses S in the same request: S moves on to C once, then stays on C", async () => {
    await seed(f.config, true);
    const ids = [f.ids[0], f.ids[1], THIRD_ID];
    const [A, B, C] = ids;
    const S = sessionWithOrder("g-self", ids, [A, B, C]);
    reply = (account, index) => index === 0 || (account === B && index === 1) ? limited({ "retry-after": "300" }) : ok(f.model);
    let result = await send(S);
    expect(result.response.status, result.text).toBe(200);
    expect(calls).toEqual([A, B, C]);
    clockOffset = 400_000;
    for (let i = 0; i < 2; i++) {
      result = await send(S);
      expect(result.response.status, result.text).toBe(200);
    }
    expect(calls).toEqual([A, B, C, C, C]);
    expect(counts()).toEqual({ a: 1, b: 1, c: 3 });
  });
});
