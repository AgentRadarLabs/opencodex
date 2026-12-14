// AGE-6145 (Vadym 23379, "never burn prompt cache or quota"): a retired model is a model problem, not an account
// problem. With OPENCODEX_AGENTRADAR=1 and a pool of A and B, Anthropic's 404 not_found_error for a gone model
// costs exactly one upstream call on the chosen account: no resend on B, no hold on A, the 404 reaches the client.
// The body below is the provider's own shape ({"type":"error","error":{"type":"not_found_error","message":"model: ..."}}).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { bindAnthropicRefusalCredential, rotateAnthropicAccountOnResponse } from "../../../src/oauth/anthropic-account-refusal";
import { createAnthropicInstanceFixture, instanceFixtureCredential, type AnthropicInstanceFixture } from "../../helpers/anthropic-instance-fixture";

const originalAgentRadar = process.env.OPENCODEX_AGENTRADAR;
const GONE_MODEL = "claude-sonnet-4-5";
const GONE_BODY = JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${GONE_MODEL}` } });
let f: AnthropicInstanceFixture;
let ingress: typeof import("../../../src/server/claude-messages");
let pacing: typeof import("../../../src/providers/request-pacing");
let releaseSpend: (() => void) | undefined;
let calls: string[];
const restorations: Array<() => void> = [];

const score = (key: string, id: string) => createHash("sha256").update(`${key}\0${id}`).digest("hex");
/** A session key whose rendezvous order over `ids` starts with `order`. */
function sessionWithOrder(prefix: string, ids: readonly string[], order: readonly string[]): string {
  for (let i = 0; i < 5000; i++) {
    const key = `${prefix}-${i}`;
    const ranked = [...ids].sort((a, b) => (score(key, b) > score(key, a) ? 1 : -1));
    if (order.every((id, index) => ranked[index] === id)) return key;
  }
  throw new Error("no session key found for the wanted hash order");
}

beforeEach(async () => {
  process.env.OPENCODEX_AGENTRADAR = "1";
  f = await createAnthropicInstanceFixture({ anthropic: { enabled: true, strategy: "round-robin" } });
  [ingress, pacing] = await Promise.all([import("../../../src/server/claude-messages"), import("../../../src/providers/request-pacing")]);
  releaseSpend = (await import("../../helpers/owned-spend-home")).acquireOwnedSpendHome();
  (await import("../../../src/responses/reasoning-replay-cache")).clearReasoningReplayCacheForTests();
  calls = [];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  restorations.push(() => warn.mockRestore());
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

const accountIdForToken = (token: string): string => {
  const slot = [1, 2].find(candidate => token === instanceFixtureCredential("anthropic", candidate).access);
  return slot ? f.ids[slot - 1]! : `unknown:${token}`;
};
const gone = (): Response => new Response(GONE_BODY, { status: 404, headers: { "content-type": "application/json" } });
const eligible = () => f.routing.anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(Date.now());

async function seed(): Promise<void> {
  await f.seed(["anthropic"]);
  f.config.providers.anthropic!.fetch = (async (_input, init) => {
    const account = accountIdForToken(new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "");
    calls.push(account);
    return gone();
  }) as typeof fetch;
}

async function send(sessionKey: string) {
  const response = await ingress.handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-admission-token",
      "x-api-key": "fixture-caller-key", "x-claude-code-session-id": sessionKey },
    body: JSON.stringify({ model: `anthropic/${f.model}`, max_tokens: 64, stream: false, messages: [{ role: "user", content: "fixture question" }] }),
  }), f.config, { model: "", provider: "" }, { requestId: crypto.randomUUID(), start: Date.now() });
  return { response, text: await response.text() };
}

describe("a retired Anthropic model never costs an account move or hold", () => {
  test("404 not_found_error on A: exactly one call, [A], none on B, A stays eligible, the client gets the 404", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("gone", [A, B], [A]);
    const { response, text } = await send(key);
    expect(response.status, text).toBe(404);
    expect(JSON.parse(text)).toEqual(JSON.parse(GONE_BODY));
    expect(calls).toEqual([A]);
    expect(calls.filter(id => id === B)).toHaveLength(0);
    expect(eligible()).toContain(A);
    expect(eligible()).toContain(B);
    expect(f.routing.anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(A)).toBeNull();
  });

  test("a second request of the same session goes to A again: still one call each, B never called", async () => {
    await seed();
    const [A, B] = f.ids;
    const key = sessionWithOrder("gone-twice", [A, B], [A]);
    for (let i = 0; i < 2; i++) expect((await send(key)).response.status).toBe(404);
    expect(calls).toEqual([A, A]);
    expect(eligible()).toContain(A);
  });

  test("the refusal path itself: a 404 not_found_error returns no alternate and records no health on either account", async () => {
    await seed();
    const [A, B] = f.ids;
    const response = gone();
    bindAnthropicRefusalCredential(response, await f.routing.anthropicRoutingFor("anthropic").getAnthropicPoolAccessSnapshot(A));
    const moved = await rotateAnthropicAccountOnResponse(response, { config: f.config, accountId: A, model: GONE_MODEL, canRetry: true, requestKey: {} });
    expect(moved).toBeNull();
    expect([A, B].map(id => f.routing.anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(id))).toEqual([null, null]);
    expect(eligible()).toEqual(expect.arrayContaining([A, B]));
  });
});
