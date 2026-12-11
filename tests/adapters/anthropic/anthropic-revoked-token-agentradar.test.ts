import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AnthropicInstanceId } from "../../../src/providers/anthropic-instance-id";
import { createAnthropicInstanceFixture, type AnthropicInstanceFixture } from "../../helpers/anthropic-instance-fixture";
import { agentRadarPinnedConfig } from "../../../src/lib/agentradar-account-pin";

// AgentRadar gateways (Vadym 12-11): a revoked OAuth token marks its account for sign-in and the request moves once to the next account,
// never twice in one request, and never off a pinned account
// (a signed-out account's cache is lost anyway, like the used-up move).
let f: AnthropicInstanceFixture;
let refusal: typeof import("../../../src/oauth/anthropic-account-refusal");
let ownership: typeof import("../../../src/oauth/anthropic-send-ownership");
let previous: string | undefined;
const instances = ["anthropic", "anthropic2"] as const;
const payload = { type: "error", error: { type: "authentication_error", message: "OAuth access token has been revoked." } };

beforeEach(async () => {
  previous = process.env.OPENCODEX_AGENTRADAR;
  process.env.OPENCODEX_AGENTRADAR = "1";
  f = await createAnthropicInstanceFixture();
  await f.seed();
  refusal = await import("../../../src/oauth/anthropic-account-refusal");
  ownership = await import("../../../src/oauth/anthropic-send-ownership");
});
afterEach(async () => {
  await f?.dispose();
  if (previous === undefined) delete process.env.OPENCODEX_AGENTRADAR;
  else process.env.OPENCODEX_AGENTRADAR = previous;
});

async function bound(instance: AnthropicInstanceId) {
  const response = Response.json(payload, { status: 401 });
  const { snapshot } = await f.admit(instance, "session-one");
  expect(snapshot).not.toBeNull();
  const owner = ownership.captureAnthropicPhysicalSendOwnership(snapshot!);
  expect(owner).not.toBeNull();
  refusal.bindAnthropicRefusalCredentialForSend(response, owner!);
  return response;
}

for (const instance of instances) {
  test(instance + ": revoked token marks the account and offers the next account once", async () => {
    const response = await bound(instance);
    const next = await refusal.rotateAnthropicAccountOnResponseForInstance(instance, response, {
      config: f.config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey: {}, canRetry: true,
    });
    expect(next).toBe(f.ids[1]);
    expect(f.store.getAccountCredentialWithStatus(instance, f.ids[0])?.needsReauth).toBe(true);
    expect(f.routing.anthropicRoutingFor(instance).anthropicSessionAffinitySizeForTests()).toBe(0);
    expect(f.routing.anthropicRoutingFor(instance).getEligibleAnthropicAccounts()).toEqual([f.ids[1]]);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(payload);
  });
}

test("a request moves once: a second revoked account in the same request keeps its 401", async () => {
  const requestKey = {};
  const first = await refusal.rotateAnthropicAccountOnResponseForInstance("anthropic", await bound("anthropic"), {
    config: f.config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey, canRetry: true,
  });
  expect(first).toBe(f.ids[1]);
  const second = await bound("anthropic2");
  const next = await refusal.rotateAnthropicAccountOnResponseForInstance("anthropic2", second, {
    config: f.config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey, canRetry: true,
  });
  expect(next).toBeNull();
  expect(f.store.getAccountCredentialWithStatus("anthropic2", f.ids[0])?.needsReauth).toBe(true);
  expect(second.status).toBe(401);
});

test("no request key, no move", async () => {
  const next = await refusal.rotateAnthropicAccountOnResponseForInstance("anthropic", await bound("anthropic"), {
    config: f.config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", canRetry: true,
  });
  expect(next).toBeNull();
  expect(f.store.getAccountCredentialWithStatus("anthropic", f.ids[0])?.needsReauth).toBe(true);
});

test("a pinned account is marked and gets no alternate", async () => {
  const config = agentRadarPinnedConfig(f.config, { provider: "claude", accountId: f.ids[0] });
  const next = await refusal.rotateAnthropicAccountOnResponseForInstance("anthropic", await bound("anthropic"), {
    config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey: {}, canRetry: true,
  });
  expect(next).toBeNull();
  expect(f.store.getAccountCredentialWithStatus("anthropic", f.ids[0])?.needsReauth).toBe(true);
});
