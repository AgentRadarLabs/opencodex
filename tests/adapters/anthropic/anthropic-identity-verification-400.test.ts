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
// The fixture records the SENTENCE only. These envelopes are an ASSUMED shape (Anthropic's standard error envelope), not recorded.
const envelope = (message: string, type = "invalid_request_error") => JSON.stringify({ type: "error", error: { type, message } });

let f: AnthropicInstanceFixture;
let refusal: typeof import("../../../src/oauth/anthropic-account-refusal");
let ownership: typeof import("../../../src/oauth/anthropic-send-ownership");
const originalFetch = globalThis.fetch;
let lastOwner: ReturnType<typeof import("../../../src/oauth/anthropic-send-ownership").captureAnthropicPhysicalSendOwnership> = null;
const instances = ["anthropic", "anthropic2"] as const;

beforeEach(async () => {
  f = await createAnthropicInstanceFixture();
  await f.seed();
  refusal = await import("../../../src/oauth/anthropic-account-refusal");
  ownership = await import("../../../src/oauth/anthropic-send-ownership");
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await f?.dispose();
});

/** One admitted send answered with the given body and status; the session is affine to the account before the answer. */
async function bound(instance: AnthropicInstanceId, body = RECORDED_ENVELOPE, status = 400) {
  const { snapshot } = await f.admit(instance, "session-one");
  expect(snapshot).not.toBeNull();
  const owner = ownership.captureAnthropicPhysicalSendOwnership(snapshot!);
  expect(owner).not.toBeNull();
  lastOwner = owner;
  expect(f.routing.anthropicRoutingFor(instance).anthropicSessionAffinitySizeForTests()).toBe(1);
  const response = new Response(body, { status, headers: { "content-type": "application/json" } });
  refusal.bindAnthropicRefusalCredentialForSend(response, owner!);
  return response;
}

const held = (instance: AnthropicInstanceId) => {
  const account = f.store.getAccountSet(instance).accounts.find(a => a.id === f.ids[0]);
  return { needsReauth: account?.needsReauth, needsReauthReason: account?.needsReauthReason };
};

const rotate = (instance: AnthropicInstanceId, response: Response, config = f.config,
  extra: { canRetry?: boolean; allow429Recovery?: boolean; signal?: AbortSignal } = {}) =>
  refusal.rotateAnthropicAccountOnResponseForInstance(instance, response, {
    config, accountId: f.ids[0], model: f.model, sessionKey: "session-one", requestKey: {}, canRetry: true, ...extra,
  });
const unmarked = (instance: AnthropicInstanceId) => f.store.getAccountCredentialWithStatus(instance, f.ids[0])?.needsReauth;

for (const instance of instances) {
  test(instance + ": identity verification 400 marks verify_account, sends nothing more, keeps the body", async () => {
    const response = await bound(instance);
    // next === null is the no-resend proof: no alternate account is picked, so no second send is made.
    const next = await rotate(instance, response);
    expect(next).toBeNull();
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
      expect(f.store.getAccountCredentialWithStatus("anthropic", f.ids[0])?.needsReauth).toBeFalsy();
    expect(response.status).toBe(400);
  }
});

test("the same text on a non-400 status does not mark", async () => {
  // A 429 keeps its own existing quota path (it may pick an alternate); the identity text adds nothing to it.
  for (const [status, expected] of [[401, null], [403, null], [429, "shared-slot-1"], [500, null]] as const) {
    const response = await bound("anthropic", RECORDED_ENVELOPE, status);
    expect(await rotate("anthropic", response)).toBe(expected);
    expect(unmarked("anthropic")).toBeFalsy();
  }
});

test("a pinned account is marked and gets no alternate", async () => {
  const config = agentRadarPinnedConfig(f.config, { provider: "claude", accountId: f.ids[0] });
  const next = await rotate("anthropic", await bound("anthropic"), config);
  expect(next).toBeNull();
  expect(held("anthropic")).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
});

for (const instance of instances) {
  test(instance + ": a credential replaced while the body is read leaves the account unmarked", async () => {
    const response = await bound(instance);
    await f.store.mutateStore(auth => {
      auth[instance]!.accounts.find(account => account.id === f.ids[0])!.credential.access = "replaced-access-token";
    });
    expect(await rotate(instance, response)).toBeNull();
    expect(unmarked(instance)).toBe(false);
    expect(response.status).toBe(400);
  });
}

test("an aborted signal does not mark", async () => {
  const abort = new AbortController();
  const response = await bound("anthropic");
  abort.abort();
  expect(await rotate("anthropic", response, f.config, { signal: abort.signal })).toBeNull();
  expect(unmarked("anthropic")).toBe(false);
});

test("with canRetry false and allow429Recovery false the identity 400 still marks and returns null", async () => {
  const next = await rotate("anthropic", await bound("anthropic"), f.config, { canRetry: false, allow429Recovery: false });
  expect(next).toBeNull();
  expect(held("anthropic")).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
  expect(f.routing.anthropicRoutingFor("anthropic").anthropicSessionAffinitySizeForTests()).toBe(0);
});

test("a second identity 400 on the already-held account is a no-op", async () => {
  expect(await rotate("anthropic", await bound("anthropic"))).toBeNull();
  const again = new Response(RECORDED_ENVELOPE, { status: 400, headers: { "content-type": "application/json" } });
  refusal.bindAnthropicRefusalCredentialForSend(again, lastOwner!);
  expect(await rotate("anthropic", again)).toBeNull();
  expect(held("anthropic")).toEqual({ needsReauth: true, needsReauthReason: "verify_account" });
});
