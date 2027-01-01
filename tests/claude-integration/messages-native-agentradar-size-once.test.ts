// AgentRadar (AGE-10110): on the native Messages route the caller's own body is sent, so the translated copy stops
// counting against the turn's 32 MiB. Every case runs the full route with a fake upstream; only sizes and hashes are read.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  translatorAggregateCurrentBytesForTests, translatorLiveBudgetCountForTests,
} from "../../src/lib/translator-budget";
import { createAnthropicInstanceFixture, type AnthropicInstanceFixture } from "../helpers/anthropic-instance-fixture";

const ENV = ["OPENCODEX_AGENTRADAR", "OPENCODEX_AGENTRADAR_NATIVE_SIZE_ONCE"] as const;
const originalEnv = ENV.map(key => process.env[key]);
const MiB = 1024 * 1024;
const LIMIT = 32 * MiB;
let f: AnthropicInstanceFixture;
let ingress: typeof import("../../src/server/claude-messages");
let releaseSpend: (() => void) | undefined;
/** One entry per upstream send: where it went, what it weighed, and what the turn budgets held at that moment. */
let sends: Array<{ lane: "claude" | "bridge"; bytes: number; sha: string; held: number }>;
let liveBefore: number;
let heldBefore: number;
const restorations: Array<() => void> = [];

function setSwitches(agentRadar: boolean, sizeOnce: boolean): void {
  if (agentRadar) process.env.OPENCODEX_AGENTRADAR = "1"; else delete process.env.OPENCODEX_AGENTRADAR;
  if (sizeOnce) process.env.OPENCODEX_AGENTRADAR_NATIVE_SIZE_ONCE = "1"; else delete process.env.OPENCODEX_AGENTRADAR_NATIVE_SIZE_ONCE;
}

async function capture(lane: "claude" | "bridge", body: BodyInit | null | undefined): Promise<void> {
  const held = translatorAggregateCurrentBytesForTests() - heldBefore;
  const bytes = Buffer.from(await new Response(body).arrayBuffer());
  sends.push({ lane, bytes: bytes.byteLength, sha: createHash("sha256").update(bytes).digest("hex"), held });
}

beforeEach(async () => {
  setSwitches(true, false);
  f = await createAnthropicInstanceFixture({ anthropic: { enabled: true, strategy: "round-robin" } });
  ingress = await import("../../src/server/claude-messages");
  releaseSpend = (await import("../helpers/owned-spend-home")).acquireOwnedSpendHome();
  (await import("../../src/responses/reasoning-replay-cache")).clearReasoningReplayCacheForTests();
  sends = [];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  restorations.push(() => warn.mockRestore());
  f.config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
  f.config.providers.anthropic!.models = [f.model];
  f.config.providers.fixture = {
    adapter: "openai-responses", baseUrl: "https://offline.invalid/v1", apiKey: "synthetic", models: ["model"],
  };
  f.publishConfig();
  await f.seed(["anthropic"]);
  await f.store.mutateStore(auth => {
    const set = auth.anthropic!;
    set.accounts = set.accounts.slice(0, 1);
    set.activeAccountId = f.ids[0];
  });
  f.config.providers.fixture!.fetch = (async (_input: unknown, init?: RequestInit) => {
    await capture("bridge", init?.body);
    return Response.json({ id: "resp_fixture", object: "response", status: "completed", output: [
      { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    ], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  f.config.providers.anthropic!.fetch = (async (_input, init) => {
    await capture("claude", init?.body);
    return Response.json({ id: "msg_fixture", type: "message", role: "assistant", model: f.model,
      content: [{ type: "text", text: "fixture reply" }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 9, output_tokens: 3 } });
  }) as typeof fetch;
  liveBefore = translatorLiveBudgetCountForTests();
  heldBefore = translatorAggregateCurrentBytesForTests();
});

afterEach(async () => {
  for (const restore of restorations.splice(0).reverse()) restore();
  releaseSpend?.();
  releaseSpend = undefined;
  await f?.dispose();
  ENV.forEach((key, i) => { if (originalEnv[i] === undefined) delete process.env[key]; else process.env[key] = originalEnv[i]; });
});

/** Sends one text call of `size` characters and reads the whole answer; the turn's budget must be gone afterwards. */
async function send(size: number, model = `anthropic/${f.model}`) {
  const before = sends.length;
  const response = await ingress.handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-admission-token",
      "x-api-key": "fixture-caller-key", "x-claude-code-session-id": "size-once-session" },
    body: JSON.stringify({ model, max_tokens: 64, stream: false, messages: [{ role: "user", content: "x".repeat(size) }] }),
  }), f.config, { model: "", provider: "" }, { requestId: crypto.randomUUID(), start: Date.now() });
  const payload = await response.json() as { error?: { type?: string; code?: string } };
  expect(translatorLiveBudgetCountForTests()).toBe(liveBefore);
  expect(translatorAggregateCurrentBytesForTests()).toBe(heldBefore);
  return { status: response.status, error: payload.error, sent: sends.slice(before) };
}

const TOO_BIG = { type: "request_too_large", code: "translation_buffer_limit" };

async function expectRefused(size: number, model?: string): Promise<void> {
  const result = await send(size, model);
  expect(result.status).toBe(413);
  expect(result.error).toMatchObject(TOO_BIG);
  expect(result.sent).toEqual([]);
}

async function expectSent(size: number, lane: "claude" | "bridge" = "claude", model?: string) {
  const result = await send(size, model);
  expect(result.status).toBe(200);
  expect(result.sent.map(entry => entry.lane)).toEqual([lane]);
  expect(result.sent[0]!.bytes).toBeGreaterThan(size);
  return result.sent[0]!;
}

describe("a big native Claude call counts once", () => {
  test("a: a 20 MiB text call is refused with the switch off and goes through with it on", async () => {
    await expectRefused(20 * MiB);
    setSwitches(true, true);
    await expectSent(20 * MiB);
    // The switch is read per call: turning it off again restores the refusal.
    setSwitches(true, false);
    await expectRefused(20 * MiB);
  }, 120_000);

  for (const [name, size] of [["small", 200], ["10 MiB", 10 * MiB]] as const) {
    test(`b: the bytes sent for a ${name} call are the same with the switch on and off, and only the held size drops`, async () => {
      const off = await expectSent(size);
      setSwitches(true, true);
      const on = await expectSent(size);
      expect([on.bytes, on.sha]).toEqual([off.bytes, off.sha]);
      // While the call is out, the budget holds one copy of the body less: never nothing, never below zero.
      expect(on.held).toBeGreaterThan(0);
      expect(off.held - on.held).toBeGreaterThan(size);
    }, 120_000);
  }

  test("c: a call over 32 MiB is still refused with the switch on, one just under it goes through", async () => {
    setSwitches(true, true);
    await expectRefused(LIMIT + MiB);
    await expectRefused(LIMIT);
    await expectSent(LIMIT - MiB);
  }, 120_000);

  // The bridge shares the strings with the Responses handler, so 20 MiB already fits there; its bound is the 32 MiB body.
  test("d: a call that goes to the bridge keeps its charge and its limit with the switch on", async () => {
    const held: number[] = [];
    for (const sizeOnce of [false, true]) {
      setSwitches(true, sizeOnce);
      const sent = await expectSent(20 * MiB, "bridge", "fixture/model");
      expect(sent.held).toBeGreaterThan(20 * MiB);
      held.push(sent.held);
      await expectRefused(LIMIT + MiB, "fixture/model");
    }
    expect(held[1]).toBe(held[0]!);
  }, 120_000);

  test("e: without OPENCODEX_AGENTRADAR the switch changes nothing", async () => {
    const small: string[] = [];
    const held: number[] = [];
    for (const sizeOnce of [false, true]) {
      setSwitches(false, sizeOnce);
      const sent = await expectSent(200);
      small.push(sent.sha);
      held.push(sent.held);
      await expectRefused(20 * MiB);
    }
    expect(small[1]).toBe(small[0]!);
    expect(held[1]).toBe(held[0]!);
  }, 120_000);

  test("scope: with the reject policy the source copy still counts, so 20 MiB is refused with the switch on", async () => {
    f.config.protocols = { ...f.config.protocols, unrepresentable: "reject" };
    f.publishConfig();
    setSwitches(true, true);
    await expectSent(200);
    await expectRefused(20 * MiB);
  }, 120_000);

  // Not changed by the switch: a combo's Claude member copies the source, and that refusal is thrown, not answered.
  test("scope: a combo keeps the source copy charged too, so 20 MiB never reaches Claude, switch on or off", async () => {
    f.config.combos = { waterfall: { strategy: "failover", targets: [{ provider: "anthropic", model: f.model }] } };
    f.publishConfig();
    for (const sizeOnce of [false, true]) {
      setSwitches(true, sizeOnce);
      await expectSent(200, "claude", "combo/waterfall");
      const before = sends.length;
      await expect(send(20 * MiB, "combo/waterfall")).rejects.toMatchObject({ code: "translation_buffer_limit" });
      expect(sends.length).toBe(before);
      expect(translatorLiveBudgetCountForTests()).toBe(liveBefore);
      expect(translatorAggregateCurrentBytesForTests()).toBe(heldBefore);
    }
  }, 120_000);
});
