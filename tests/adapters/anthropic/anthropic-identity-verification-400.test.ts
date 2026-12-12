import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AnthropicInstanceId } from "../../../src/providers/anthropic-instance-id";
import { createAnthropicInstanceFixture, type AnthropicInstanceFixture } from "../../helpers/anthropic-instance-fixture";
import { agentRadarPinnedConfig } from "../../../src/lib/agentradar-account-pin";
import { oauthHealthLabel, projectStoredOAuthAccountHealth } from "../../../src/oauth/health";
import { fixturePath } from "../../helpers/repo-root";

// AGE-6716 (Liza): Anthropic answers a 400 "Identity verification is required..." for an account that must verify.
// The account is held with needsReauthReason "verify_account"; the 400 passes through, nothing is resent.
const RECORDED_ENVELOPE = readFileSync(fixturePath("anthropic-identity-verification-400.txt"), "utf8")
  .split("\n").filter(line => line.trim() !== "" && !line.startsWith("#")).join("\n");
const envelope = (message: string, type = "invalid_request_error") => JSON.stringify({ type: "error", error: { type, message } });

let f: AnthropicInstanceFixture;
let refusal: typeof import("../../../src/oauth/anthropic-account-refusal");
let ownership: typeof import("../../../src/oauth/anthropic-send-ownership");
const originalFetch = globalThis.fetch;
let upstreamCalls = 0;
const instances = ["anthropic", "anthropic2"] as const;

beforeEach(async () => {
  upstreamCalls = 0;
  f = await createAnthropicInstanceFixture();
  await f.seed();
  refusal = await import("../../../src/oauth/anthropic-account-refusal");
  ownership = await import("../../../src/oauth/anthropic-send-ownership");
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await f?.dispose();
});

/** One physical send: the only upstream fetch of the request, answered with the given 400. */
async function bound(instance: AnthropicInstanceId, body = RECORDED_ENVELOPE, status = 400) {
  globalThis.fetch = (async () => {
    upstreamCalls++;
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const { snapshot } = await f.admit(instance, "session-one");
  expect(snapshot).not.toBeNull();
  const owner = ownership.captureAnthropicPhysicalSendOwnership(snapshot!);
  expect(owner).not.toBeNull();
  const response = await fetch("https://api.anthropic.com/v1/messages", { method: "POST" });
  refusal.bindAnthropicRefusalCredentialForSend(response, owner!);
  return response;
}

const held = (instance: AnthropicInstanceId) => {
  const account = f.store.getAccountSet(instance).accounts.find(a => a.id === f.ids[0]);
  return { needsReauth: account?.needsReauth, needsReauthReason: account?.needsReauthReason };
};

const rotate = (instance: AnthropicInstanceId, response: Response, config = f.config) =>
  refusal.rotateAnthropicAccountOnResponseForInstance(instance, response, {
    config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey: {}, canRetry: true,
  });

test("the recorded fixture is one Anthropic envelope around the recorded sentence", () => {
  expect(JSON.parse(RECORDED_ENVELOPE)).toEqual({ type: "error", error: { type: "invalid_request_error",
    message: "Identity verification is required to continue." } });
});

for (const instance of instances) {
  test(instance + ": identity verification 400 marks verify_account, sends nothing more, keeps the body", async () => {
    const response = await bound(instance);
    expect(upstreamCalls).toBe(1);
    const next = await rotate(instance, response);
    expect(next).toBeNull();
    expect(upstreamCalls).toBe(1);
    expect(held(instance)).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
    expect(f.routing.anthropicRoutingFor(instance).anthropicSessionAffinitySizeForTests()).toBe(0);
    expect(f.routing.anthropicRoutingFor(instance).getEligibleAnthropicAccounts()).toEqual([f.ids[1]]);
    expect(f.store.getAccountCredentialWithStatus(instance, f.ids[1])?.needsReauth).toBeFalsy();
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(RECORDED_ENVELOPE);
  });
}

test("the verdict reads the message only: another error.type still marks", async () => {
  const next = await rotate("anthropic", await bound("anthropic", envelope("Identity verification is required to continue.", "permission_error")));
  expect(next).toBeNull();
  expect(held("anthropic")).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
});

test("a held account projects as Verification required", async () => {
  await rotate("anthropic", await bound("anthropic"));
  const account = f.store.getAccountSet("anthropic").accounts.find(a => a.id === f.ids[0])!;
  const health = projectStoredOAuthAccountHealth("anthropic", account);
  expect(health).toEqual({ status: "reauth_required", reason: "verify_account" });
  expect(oauthHealthLabel(health)).toBe("Verification required");
});

test("a message that only contains the phrase later (an echo) leaves the account alone", async () => {
  for (const message of [
    "messages.0.content: text says Identity verification is required to continue.",
    "Invalid request: \"Identity verification is required to continue.\"",
  ]) {
    const response = await bound("anthropic", envelope(message));
    expect(await rotate("anthropic", response)).toBeNull();
    expect(upstreamCalls).toBe(1);
    upstreamCalls = 0;
    expect(f.store.getAccountCredentialWithStatus("anthropic", f.ids[0])?.needsReauth).toBeFalsy();
    expect(response.status).toBe(400);
  }
});

test("the same text on a non-400 status does not mark", async () => {
  for (const status of [401, 403, 429, 500]) {
    const response = await bound("anthropic", RECORDED_ENVELOPE, status);
    await rotate("anthropic", response);
    expect(f.store.getAccountCredentialWithStatus("anthropic", f.ids[0])?.needsReauth).toBeFalsy();
  }
});

test("a pinned account is marked and gets no alternate", async () => {
  const config = agentRadarPinnedConfig(f.config, { provider: "claude", accountId: f.ids[0] });
  const next = await rotate("anthropic", await bound("anthropic"), config);
  expect(next).toBeNull();
  expect(upstreamCalls).toBe(1);
  expect(held("anthropic")).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
});
