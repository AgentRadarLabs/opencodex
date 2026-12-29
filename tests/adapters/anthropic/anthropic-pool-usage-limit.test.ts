/**
 * #6991: a pool whose every held account is out on spent quota answers a usage limit, which the
 * Codex client stops on and renders with its reset time. Codex retries `rate_limit_exceeded`
 * through its whole budget and ends on "exceeded retry limit, last status: 429", so that answer is
 * kept only where a retry can succeed: a transient throttle, an entitlement refusal, a family
 * revalidation in flight, or a combo child whose combo owns the next hop.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearAnthropicAccountCooldown, formatAnthropicProviderForLog,
  AnthropicAccountCooldownError, anthropicModelSeatSizeForTests, reconcileAnthropicRoutingState, anthropicPoolCooldownError, clearAnthropicAccountPoolState, forgetAnthropicFailoverQuorum,
  getAnthropicAccountHealthSnapshot, recordAnthropicAccount429, recordAnthropicAccountRefusal,
} from "../../../src/oauth/anthropic-routing";
import { anthropicModelQuotaFor, claimAnthropicFamilyRevalidation, clearAllAnthropicFamilyQuota, observeAnthropicFamilyQuota } from "../../../src/oauth/anthropic-model-quota";
import { clearAllAnthropicRatePauses, pauseAnthropicRateAdmission } from "../../../src/oauth/anthropic-rate-limit-policy";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import { cooledPoolAccountLabel } from "../../../src/server/responses/core-combo-failure";
import { handleClaudeMessages } from "../../../src/server/claude-messages";
import { fableLimitRateLimitHeaders } from "../../../src/server/anthropic-rate-limit-headers";
import { anthropicPoolCooldownResponse } from "../../../src/server/responses/core-errors";
import { agentRadarExactCountTokens } from "../../../src/server/agentradar-count-tokens";
import { agentRadarPinnedConfig } from "../../../src/lib/agentradar-account-pin";
import type { GenerationContext } from "../../../src/lib/state-store-sweeper";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { chatStream, chatSuccess } from "../../helpers/combo-failover-upstream";

const originalHome = process.env.OPENCODEX_HOME;
let originalFetch: typeof globalThis.fetch;
let home: string;
let releaseSpendHome: (() => void) | undefined;
let sent: string[];

beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("Unexpected global fetch in pool usage-limit test"); }) as typeof fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-pool-usage-limit-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearAllAnthropicFamilyQuota();
  clearAllAnthropicRatePauses();
  clearGenericFailoverHealth();
  clearAccountQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  clearAccountQuotaCache();
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearAllAnthropicFamilyQuota();
  clearAllAnthropicRatePauses();
  clearGenericFailoverHealth();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  globalThis.fetch = originalFetch;
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

const MINUTE = 60_000;

function credential(index: number) {
  return {
    access: `synthetic-anthropic-access-${index}`,
    refresh: `synthetic-anthropic-refresh-${index}`,
    expires: Date.now() + 3_600_000,
    accountId: `synthetic-account-${index}`,
  };
}

async function seed(count = 2): Promise<string[]> {
  for (let index = 0; index < count; index++) await saveCredential("anthropic", credential(index));
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function spent(window: "5h" | "7d", retryAfterSeconds: number): Response {
  return Response.json({ type: "error", error: { type: "rate_limit_error", message: "synthetic window spent" } }, {
    status: 429,
    headers: {
      [`anthropic-ratelimit-unified-${window}-status`]: "rejected",
      [`anthropic-ratelimit-unified-${window}-reset`]: String(Math.floor(Date.now() / 1000) + retryAfterSeconds),
      "retry-after": String(retryAfterSeconds),
    },
  });
}

function configFor(poolEnabled: boolean, reply: () => Response = () => { throw new Error("no send expected"); }): OcxConfig {
  const transport = (async (_input, init) => {
    sent.push(new Headers(init?.headers).get("authorization") ?? "");
    return reply();
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://anthropic-usage-limit.test", authMode: "oauth",
    models: ["claude-sonnet-4-5", "claude-fable-5"], fetch: transport,
  };
  return { port: 0, defaultProvider: "anthropic", anthropicAccountPool: { enabled: poolEnabled }, providers: { anthropic: provider } };
}

function post(config: OcxConfig, body: Record<string, unknown> = {}) {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false, ...body }),
  }), config, { model: "", provider: "" });
}

test.each(["directive", "quota-only directive", "recognized", "ordinary"] as const)("replay veto: an exhausted pool preserves a %s upstream verdict", async kind => {
  const ids = await seed(2);
  const config = configFor(true, () => {
    for (const id of ids) holdOnQuota(config, id, 1800, Date.now());
    const response = kind === "recognized" ? Response.json({ code: "upstream_response_refused",
      error: { type: "rate_limit_error", message: "fixture quota" } }, { status: 429 }) : spent("5h", 1800);
    if (kind !== "ordinary") response.headers.set("x-should-retry", "false");
    return response;
  });
  if (kind === "quota-only directive") {
    config.combos = { strict: { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true,
      targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }] } };
  }
  const response = await post(config, kind === "quota-only directive" ? { model: "combo/strict" } : {});
  const error = await errorOf(response);
  expect(sent).toHaveLength(1);
  expect(response.status).toBe(429);
  if (kind === "ordinary") expect(error.code).toBe("usage_limit_reached");
  else {
    expect(error.code).not.toBe("usage_limit_reached");
    expect(response.headers.get("x-should-retry")).toBe("false");
    if (kind === "recognized") expect(error.code).toBe("upstream_response_refused");
  }
});

/**
 * Quota refusal recorded the way the dispatch path records it: a rejected window with its reset
 * and a Retry-After. Anthropic usually sets both to the same instant; `resetSeconds` lets a case
 * separate them or drop the reset header.
 */
function holdOnQuota(config: OcxConfig, id: string, retryAfterSeconds: number, now: number,
  resetSeconds: number | null = retryAfterSeconds): void {
  const headers = new Headers({ "anthropic-ratelimit-unified-7d-status": "rejected" });
  if (resetSeconds !== null) headers.set("anthropic-ratelimit-unified-7d-reset", String(Math.ceil(now / 1000) + resetSeconds));
  expect(recordAnthropicAccount429(config, id, String(retryAfterSeconds), now, headers)).toBe(true);
}

async function errorOf(response: Response): Promise<Record<string, unknown>> {
  return ((await response.json()) as { error: Record<string, unknown> }).error;
}

function expectNoAccountMaterial(text: string, ids: readonly string[]): void {
  for (const id of ids) expect(text).not.toContain(id);
  for (const index of [0, 1]) {
    expect(text).not.toContain(credential(index).access);
    expect(text).not.toContain(credential(index).accountId);
  }
}

test.each([true, false])("every account held on quota answers usage_limit_reached with resets_at (pool enabled: %p)", async poolEnabled => {
  const ids = await seed(2);
  const config = configFor(poolEnabled);
  const now = Date.now();
  holdOnQuota(config, ids[0]!, 40 * 60, now);
  holdOnQuota(config, ids[1]!, 20 * 60, now);

  const response = await post(config);
  const text = await response.clone().text();
  const error = await errorOf(response);
  expect(response.status).toBe(429);
  expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached" });
  // The earliest reopening: the account held for twenty minutes.
  expect(error.resets_at).toBe(Math.ceil(now / 1000) + 20 * 60);
  expect(Number.isInteger(error.resets_at)).toBe(true);
  expect(error).not.toHaveProperty("plan_type");
  expect(String(error.message)).toContain("usage limit");
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(19 * 60);
  expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(20 * 60);
  expect(sent).toHaveLength(0);
  expectNoAccountMaterial(text, ids);
});

test.each(["responses", "messages"])("quota-only %s fallback waits for the Anthropic pool verdict", async wire => {
  const ids = await seed();
  const config = configFor(true, () => spent("7d", 60));
  config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
  config.providers.backup = { adapter: "openai-chat", baseUrl: "https://backup.example/v1", apiKey: "fixture",
    fetch: (async (_input, init) => {
      sent.push("backup");
      return JSON.parse(String(init?.body)).stream ? chatStream("fallback") : chatSuccess("fallback", "m");
    }) as typeof fetch };
  config.combos = { strict: { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true,
    targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }, { provider: "backup", model: "m" }] } };
  holdOnQuota(config, ids[0]!, 60, Date.now());
  const admission = { kind: "loopback", source: "loopback" } as const;
  const req = new Request(`http://localhost/v1/${wire}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(wire === "responses" ? { model: "combo/strict", input: "fixture", stream: false }
      : { model: "combo/strict", messages: [{ role: "user", content: "fixture" }], max_tokens: 32, stream: false }) });
  const log = { model: "", provider: "" };
  const response = wire === "responses" ? await handleResponses(req, config, log, { admission })
    : await handleClaudeMessages(req, config, log, { admission, requestId: "fixture", start: Date.now() });
  expect(response.status, JSON.stringify({ body: await response.text(), attempts: sent.length })).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe("backup");
});

test("an ordinary Combo keeps the upstream 429 after the last pool account refuses", async () => {
  const ids = await seed();
  const config = configFor(true, () => spent("7d", 60));
  config.combos = { ordinary: { strategy: "failover", targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }] } };
  holdOnQuota(config, ids[0]!, 60, Date.now());
  const response = await post(config, { model: "combo/ordinary" });
  expect(response.status).toBe(429);
  expect(String((await errorOf(response)).message)).toContain("synthetic window spent");
  expect(sent).toHaveLength(1);
});

for (const status of [400, 402]) test.each([1, 2])(`quota-only advances on a ${status} credit refusal only once no pool account remains (%p accounts)`, async count => {
  await seed(count);
  const config = configFor(true, () => Response.json({ type: "error", error: {
    type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API.",
  } }, { status }));
  config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
  config.providers.backup = { adapter: "openai-chat", baseUrl: "https://backup.example/v1", apiKey: "fixture",
    fetch: (async () => { sent.push("backup"); return chatSuccess("fallback", "m"); }) as typeof fetch };
  config.combos = { strict: { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true,
    targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }, { provider: "backup", model: "m" }] } };
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/strict", input: "fixture", stream: false }),
  }), config, { model: "", provider: "" }, { admission: { kind: "loopback", source: "loopback" } });
  const body = await response.text();
  expect(sent[0]).not.toBe("backup");
  if (count === 1) {
    expect(response.status, body).toBe(200);
    expect(sent.at(-1)).toBe("backup");
  } else {
    // The refused account is recorded, and its sibling serves the next request.
    expect(response.status, body).toBe(status);
    expect(sent).not.toContain("backup");
  }
});

test("quota-only stays on the Anthropic pool after a credit refusal while a sibling waits out a rate pause", async () => {
  const ids = await seed(2);
  const config = configFor(true, () => Response.json({ type: "error", error: {
    type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API.",
  } }, { status: 402 }));
  config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
  config.providers.backup = { adapter: "openai-chat", baseUrl: "https://backup.example/v1", apiKey: "fixture",
    fetch: (async () => { sent.push("backup"); return chatSuccess("fallback", "m"); }) as typeof fetch };
  config.combos = { strict: { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true,
    targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }, { provider: "backup", model: "m" }] } };
  // The other account is only throttled for a minute and serves again after it.
  pauseAnthropicRateAdmission(ids[0]!, Date.now() + MINUTE);
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/strict", input: "fixture", stream: false }),
  }), config, { model: "", provider: "" }, { admission: { kind: "loopback", source: "loopback" } });
  const body = await response.text();
  expect(response.status, body).toBe(402);
  expect(sent).not.toContain("backup");
});

test("resets_at is the upstream window reset, and is omitted when any held account's reset is unknown", async () => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  // Retry-After (one minute) and the window reset (three hours) disagree: the reset is reported,
  // the admission deadline stays Retry-After.
  holdOnQuota(config, ids[0]!, 60, now, 3 * 3600);
  holdOnQuota(config, ids[1]!, 120, now, 5 * 3600);
  let response = await post(config);
  let error = await errorOf(response);
  expect(error).toMatchObject({ type: "usage_limit_reached", resets_at: Math.ceil(now / 1000) + 3 * 3600 });
  expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(60);

  // A refusal with no reset header could reopen at any time, so no reset is claimed for the pool.
  holdOnQuota(config, ids[1]!, 120, now, null);
  response = await post(config);
  error = await errorOf(response);
  expect(response.status).toBe(429);
  expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached" });
  expect(error).not.toHaveProperty("resets_at");
  expect(String(error.message)).not.toContain("resets at");
  expect(response.headers.get("retry-after")).not.toBeNull();
});

test("a rejected window without its own reset leaves the pool reset unknown", async () => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  // Both windows rejected, only the five-hour one dated: the weekly window could hold far longer.
  for (const id of ids) {
    expect(recordAnthropicAccount429(config, id, "600", now, new Headers({
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-5h-reset": String(Math.ceil(now / 1000) + 600),
      "anthropic-ratelimit-unified-7d-status": "rejected",
    }))).toBe(true);
  }
  const error = await errorOf(await post(config));
  expect(error).toMatchObject({ type: "usage_limit_reached" });
  expect(error).not.toHaveProperty("resets_at");
});

test("the reported reset is the last quota window to reopen, not the admission deadline that wins", async () => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  const second = Math.ceil(now / 1000) * 1000;
  // Shared quota: Retry-After ten minutes, window reset three hours. Family evidence expires for
  // admission in thirty minutes, its window resets in one hour. Admission waits on the family;
  // usage reopens only when the shared window does.
  holdOnQuota(config, ids[0]!, 600, now, 3 * 3600);
  observeAnthropicFamilyQuota(ids[0]!, [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: second + 60 * MINUTE }], now, true);
  holdOnQuota(config, ids[1]!, 600, now, 4 * 3600);
  const refusal = anthropicPoolCooldownError(now, null, "claude-fable-5");
  expect(refusal.usageLimit).toEqual({ resetsAt: second + 3 * 60 * MINUTE, window: "weekly" });
  expect(refusal.retryAfterSeconds).toBe(600);
});

test("a routed web-search turn whose last account refuses on spent quota answers the usage limit", async () => {
  const ids = await seed(2);
  const config = configFor(true, () => spent("5h", 1800));
  config.webSearchSidecar = { backend: "anthropic", enabled: true };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await post(config, { tools: [{ type: "web_search" }] });
    const text = await response.clone().text();
    const error = await errorOf(response);
    expect(sent).toHaveLength(2);
    expect(response.status).toBe(429);
    expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached" });
    expect(Math.abs(Number(error.resets_at) - (Math.floor(Date.now() / 1000) + 1800))).toBeLessThanOrEqual(2);
    expectNoAccountMaterial(text, ids);
  } finally {
    warn.mockRestore();
  }
});

test.each(["transient throttle", "entitlement 403"] as const)("one %s among quota holds keeps the retryable rate limit", async kind => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  holdOnQuota(config, ids[0]!, 20 * 60, now);
  if (kind === "entitlement 403") {
    expect(recordAnthropicAccountRefusal(config, ids[1]!, 403, "600", now)).toBe(true);
  } else {
    // A Retry-After with no rejected window is an admission pause, not spent quota.
    expect(recordAnthropicAccount429(config, ids[1]!, "30", now, new Headers())).toBe(false);
    expect(getAnthropicAccountHealthSnapshot(ids[1]!)).toBeNull();
  }

  const response = await post(config);
  const error = await errorOf(response);
  expect(response.status).toBe(429);
  expect(error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
  expect(error).not.toHaveProperty("resets_at");
  expect(response.headers.get("retry-after")).not.toBeNull();
  expect(sent).toHaveLength(0);
});

test("AgentRadar hosted: a headerless 429 cools and rotates but never reports a usage limit", async () => {
  const previous = process.env.OPENCODEX_AGENTRADAR;
  process.env.OPENCODEX_AGENTRADAR = "1";
  try {
    const ids = await seed(2);
    const config = configFor(true);
    const now = Date.now();
    holdOnQuota(config, ids[0]!, 20 * 60, now);
    // Hosted .27: no unified status still cools the account (shared-quota), but is no proof of spent quota.
    expect(recordAnthropicAccount429(config, ids[1]!, "30", now, new Headers())).toBe(true);
    const response = await post(config);
    const error = await errorOf(response);
    expect(response.status).toBe(429);
    expect(error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(error).not.toHaveProperty("resets_at");
    expect(sent).toHaveLength(0);
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = previous;
  }
});

test("the last account refusing on spent quota answers the usage limit at once", async () => {
  const ids = await seed(2);
  const config = configFor(true, () => spent("5h", 1800));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const lines: string[] = [];
  warn.mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  try {
    const response = await post(config);
    const text = await response.clone().text();
    const error = await errorOf(response);
    expect(sent).toEqual([`Bearer ${credential(0).access}`, `Bearer ${credential(1).access}`]);
    expect(response.status).toBe(429);
    expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached" });
    expect(Math.abs(Number(error.resets_at) - (Math.floor(Date.now() / 1000) + 1800))).toBeLessThanOrEqual(2);
    expect(response.headers.get("retry-after")).not.toBeNull();
    expectNoAccountMaterial(text, ids);
    expect(lines.some(line => line.includes("no eligible replacement"))).toBe(true);
    expectNoAccountMaterial(lines.join("\n"), ids);
  } finally {
    warn.mockRestore();
  }
});

test("an upstream refusal while a sibling is only throttled keeps the provider's rate limit", async () => {
  const ids = await seed(2);
  const config = configFor(true, () => spent("5h", 1800));
  // The second account is held by a transient pause only, so the pool is not exhausted.
  expect(recordAnthropicAccount429(config, ids[1]!, "30", Date.now(), new Headers())).toBe(false);
  const response = await post(config);
  const error = await errorOf(response);
  expect(sent).toHaveLength(1);
  expect(response.status).toBe(429);
  expect(error.code).toBe("rate_limit_exceeded");
  expect(error).not.toHaveProperty("resets_at");
});

test("a spent model family is quota, but a family revalidation in flight is not", async () => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  holdOnQuota(config, ids[0]!, 20 * 60, now);
  const fable = [{ label: "Fable", scope: "model" as const, percent: 100, rejected: true, resetAt: now + 90 * MINUTE }];

  observeAnthropicFamilyQuota(ids[1]!, fable, now, true);
  const spentFamily = anthropicPoolCooldownError(now, null, "claude-fable-5");
  // Both resets are known (the shared window's header and the family window's), so the earlier one.
  expect(spentFamily.usageLimit).toEqual({ resetsAt: Math.ceil(now / 1000) * 1000 + 20 * MINUTE, window: "weekly" });
  // The family does not hold other models, so the pool is not exhausted for Sonnet at all.
  expect(anthropicPoolCooldownError(now, null, "claude-sonnet-4-5").usageLimit).toBeNull();

  // Passive evidence older than thirty minutes admits one revalidation send; while it is in
  // flight the family may reopen within the second, so a retry is the right answer.
  observeAnthropicFamilyQuota(ids[1]!, fable, now - 31 * MINUTE, true);
  expect(claimAnthropicFamilyRevalidation(ids[1]!, "claude-fable-5", now)).not.toBeNull();
  const revalidating = anthropicPoolCooldownError(now, null, "claude-fable-5");
  expect(revalidating.usageLimit).toBeNull();
  expect(revalidating.retryAfterSeconds).toBe(1);
});

test("a combo child keeps the retryable form and wording so its combo still owns the hop and target cooldown", async () => {
  const now = Date.now();
  const refusal = new AnthropicAccountCooldownError(60, undefined, { resetsAt: now + MINUTE });
  const logCtx: { errorCode?: string } = {};
  const combo = anthropicPoolCooldownResponse(refusal, { comboAttempt: true, logCtx });
  // Byte-for-byte what a combo child answered before: combo exhaustion also matches usage-limit prose.
  expect(await errorOf(combo)).toEqual({
    type: "rate_limit_error", code: "rate_limit_exceeded", message: "All Anthropic OAuth accounts are temporarily rate-limited",
  });
  expect(combo.headers.get("retry-after")).toBe("60");
  expect(logCtx.errorCode).toBeUndefined();

  const direct = anthropicPoolCooldownResponse(refusal, { logCtx });
  expect(await errorOf(direct)).toMatchObject({ type: "usage_limit_reached", resets_at: Math.ceil((now + MINUTE) / 1000) });
  expect(logCtx.errorCode).toBe("usage_limit_reached");
});

/**
 * AGE-4873: the pool lane answers the Fable family's own weekly limit with its own 429, and the app can only tell
 * "that model is spent, the account is not" from the 7d_oi headers. Header values follow the recorded 11-26 incident
 * shape (paperclip model-scoped-limit-realpg.test.ts): 5h and 7d allowed, 7d_oi rejected with a reset. No real Fable 429
 * recording exists in paperclip or in this fork, so the upstream answer below is RECONSTRUCTED from that test and from
 * messages-header-normalization.test.ts (utilization 1.01), not captured.
 */
const FABLE = "claude-fable-5";
const admission = { kind: "loopback", source: "loopback" } as const;
// The hosted pool lane: a canonical api.anthropic.com route is sent natively (messages-native.ts) on an AgentRadar gateway.
const hostedPoolLane = (config: OcxConfig): OcxConfig => {
  config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
  return config;
};
const fableCall = (config: OcxConfig, model = FABLE) => handleClaudeMessages(new Request("http://localhost/v1/messages", {
  method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], max_tokens: 16, stream: false }),
}), config, { model: "", provider: "" }, { admission, requestId: "fixture", start: Date.now() });
const sevenDayOi = (name: string, headers: Headers | Response) => headers instanceof Response ? headers.headers.get(`anthropic-ratelimit-unified-7d_oi-${name}`) : headers.get(`anthropic-ratelimit-unified-7d_oi-${name}`);

let hostedBefore: string | undefined;
describe("AGE-4873 hosted pool lane", () => {
  beforeEach(() => { hostedBefore = process.env.OPENCODEX_AGENTRADAR; process.env.OPENCODEX_AGENTRADAR = "1"; });
  afterEach(() => { if (hostedBefore === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = hostedBefore; });
  test("AGE-4873: a cooled Fable family answers its 429 with the 7d_oi headers and an unchanged Retry-After, with no send", async () => {
    const ids = await seed(1);
    const config = hostedPoolLane(configFor(true));
    const now = Date.now();
    const resetAt = Math.floor(now / 1000) * 1000 + 5 * 24 * 60 * MINUTE;
    observeAnthropicFamilyQuota(ids[0]!, [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt }], now, true);
    expect(anthropicPoolCooldownError(now, null, FABLE).fableLimit).toEqual({ resetsAt: resetAt });
    // Only a Fable request is labelled: Sonnet and Opus are not held by the Fable family hold, so no cooldown (and no label) at all.
    for (const other of ["claude-sonnet-4-5", "claude-opus-5-5"]) {
      expect(anthropicPoolCooldownError(now, null, other).fableLimit).toBeNull();
      expect(anthropicPoolCooldownError(now, null, other).usageLimit).toBeNull();
    }

    const response = await fableCall(config);
    expect(response.status).toBe(429);
    expect(sent).toHaveLength(0);
    expect(sevenDayOi("status", response)).toBe("rejected");
    expect(sevenDayOi("utilization", response)).toBe("1");
    expect(sevenDayOi("reset", response)).toBe(String(resetAt / 1000));
    // Retry-After is exactly what the cooldown error already gave (the family hold's 30-minute admission deadline).
    expect(response.headers.get("retry-after")).toBe(String(anthropicPoolCooldownError(Date.now(), null, FABLE).retryAfterSeconds));
    expect(response.headers.get("retry-after")).toBe("1800");
    // The shared windows stay unmentioned: the app must not read the whole account as spent.
    for (const window of ["5h", "7d"]) expect(response.headers.get(`anthropic-ratelimit-unified-${window}-status`)).toBeNull();
  });

  test("AGE-4873: a Fable family hold beside a shared-window hold, and an account-wide hold, carry no 7d_oi headers", async () => {
    const ids = await seed(1);
    const config = hostedPoolLane(configFor(true));
    const now = Date.now();
    observeAnthropicFamilyQuota(ids[0]!, [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: now + 90 * MINUTE }], now, true);
    holdOnQuota(config, ids[0]!, 20 * 60, now);
    expect(anthropicPoolCooldownError(now, null, FABLE).fableLimit).toBeNull();
    for (const model of [FABLE, "claude-sonnet-4-5"]) {
      const response = await fableCall(config, model);
      expect(response.status).toBe(429);
      expect(sevenDayOi("status", response)).toBeNull();
      expect(sevenDayOi("reset", response)).toBeNull();
      expect(sevenDayOi("utilization", response)).toBeNull();
    }
    expect(sent).toHaveLength(0);
  });

  test("AGE-4873: the first Fable refusal is answered with the upstream 7d_oi values, after one send and no other account", async () => {
    await seed(1);
    const resetEpoch = Math.floor(Date.now() / 1000) + 5 * 24 * 3600;
    const config = hostedPoolLane(configFor(true, () => Response.json({ type: "error", error: { type: "rate_limit_error",
      message: "This request would exceed your account's rate limit. Please try again later." } }, { status: 429, headers: {
      "retry-after": "4069",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-5h-utilization": "0.12",
      "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 4069),
      "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d-utilization": "0.74",
      "anthropic-ratelimit-unified-7d-reset": String(resetEpoch + 2 * 86_400),
      "anthropic-ratelimit-unified-7d_oi-status": "rejected", "anthropic-ratelimit-unified-7d_oi-utilization": "1.01",
      "anthropic-ratelimit-unified-7d_oi-reset": String(resetEpoch),
    } })));
    const first = await fableCall(config);
    expect(first.status).toBe(429);
    expect(sent).toHaveLength(1);
    expect(sevenDayOi("status", first)).toBe("rejected");
    expect(sevenDayOi("utilization", first)).toBe("1.01");
    expect(sevenDayOi("reset", first)).toBe(String(resetEpoch));
    expect(first.headers.get("retry-after")).toBe("1800");
    expect(first.headers.get("anthropic-ratelimit-unified-7d-status")).toBeNull();
    // The later call is answered locally from the cooldown record: same headers, still one send in total.
    const second = await fableCall(config);
    expect(second.status).toBe(429);
    expect(sent).toHaveLength(1);
    expect(sevenDayOi("status", second)).toBe("rejected");
    expect(sevenDayOi("reset", second)).toBe(String(resetEpoch));
  });

  test("AGE-4873: two accounts, each held only by the Fable family, carry the headers; one on a 5h or shared hold clears them", async () => {
    const ids = await seed(2);
    const config = hostedPoolLane(configFor(true));
    const now = Date.now();
    const resetAt = Math.floor(now / 1000) * 1000 + 3 * 24 * 60 * MINUTE;
    const fable = (at: number) => [{ label: "Fable", scope: "model" as const, percent: 100, rejected: true, resetAt: at }];
    observeAnthropicFamilyQuota(ids[0]!, fable(resetAt), now, true);
    observeAnthropicFamilyQuota(ids[1]!, fable(resetAt + 60_000), now, true);
    // Both Fable-only: labelled, with the earlier reset.
    expect(anthropicPoolCooldownError(now, null, FABLE).fableLimit).toEqual({ resetsAt: resetAt });
    const both = await fableCall(config);
    expect(both.status).toBe(429);
    expect(sevenDayOi("status", both)).toBe("rejected");
    expect(sevenDayOi("reset", both)).toBe(String(resetAt / 1000));
    expect(both.headers.get("retry-after")).toBe("1800");
    // Account B also on a shared 7d hold: the pool is held by more than the Fable family, so no 7d_oi headers.
    holdOnQuota(config, ids[1]!, 20 * 60, now);
    expect(anthropicPoolCooldownError(now, null, FABLE).fableLimit).toBeNull();
    const mixed = await fableCall(config);
    expect(mixed.status).toBe(429);
    for (const name of ["status", "utilization", "reset"]) expect(sevenDayOi(name, mixed)).toBeNull();
    expect(sent).toHaveLength(0);
  });

  test("AGE-4873: an unknown family reset leaves the reset header off, and the first refusal keeps the upstream status", async () => {
    const ids = await seed(1);
    const config = hostedPoolLane(configFor(true));
    const now = Date.now();
    // No resetAt on the hold: usageLimit.resetsAt is null, so the answer carries status and utilization only.
    observeAnthropicFamilyQuota(ids[0]!, [{ label: "Fable", scope: "model", percent: 100, rejected: true }], now, true);
    expect(anthropicPoolCooldownError(now, null, FABLE).fableLimit).toEqual({ resetsAt: null });
    const unknown = await fableCall(config);
    expect(unknown.status).toBe(429);
    expect(sevenDayOi("status", unknown)).toBe("rejected");
    expect(sevenDayOi("utilization", unknown)).toBe("1");
    expect(sevenDayOi("reset", unknown)).toBeNull();
    // fableLimitRateLimitHeaders directly: upstream values win per field, "rejected" and "1" only fill gaps.
    const limit = { resetsAt: now + 60_000 };
    expect(fableLimitRateLimitHeaders(limit, new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "allowed",
      "anthropic-ratelimit-unified-7d_oi-utilization": "0.9" }))).toEqual({
      "anthropic-ratelimit-unified-7d_oi-status": "allowed", "anthropic-ratelimit-unified-7d_oi-utilization": "0.9",
      "anthropic-ratelimit-unified-7d_oi-reset": String(Math.floor(limit.resetsAt / 1000)) });
    expect(fableLimitRateLimitHeaders(limit, new Headers({ "anthropic-ratelimit-unified-7d-status": "allowed" }))).toEqual({
      "anthropic-ratelimit-unified-7d_oi-status": "rejected", "anthropic-ratelimit-unified-7d_oi-utilization": "1",
      "anthropic-ratelimit-unified-7d_oi-reset": String(Math.floor(limit.resetsAt / 1000)) });
    expect(fableLimitRateLimitHeaders(null)).toEqual({});
  });
});

/**
 * A per-model credits refusal cools the account for that model only. The body is a recorded Anthropic answer
 * (ids removed); it carried no Retry-After and no unified rate-limit status.
 */
describe("credits_required for one model", () => {
  const recorded = readFileSync(new URL("../../fixtures/anthropic-credits-required-429.json", import.meta.url), "utf8");
  const SONNET = "claude-sonnet-4-5";
  let before: string | undefined;
  let calls: Array<{ bearer: string; model: string }>;
  beforeEach(() => { before = process.env.OPENCODEX_AGENTRADAR; process.env.OPENCODEX_AGENTRADAR = "1"; calls = []; });
  afterEach(() => { if (before === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = before; });

  /** `refuses` decides per physical send; everything else succeeds. */
  function creditsConfig(refuses: (bearer: string, model: string) => boolean, body = recorded, headers: Record<string, string> = {}): OcxConfig {
    const config = hostedPoolLane(configFor(true));
    (config.providers.anthropic as OcxProviderConfig & { fetch: typeof fetch }).fetch = (async (_input, init) => {
      const bearer = new Headers(init?.headers).get("authorization") ?? "";
      const model = (JSON.parse(String(init?.body)) as { model: string }).model;
      calls.push({ bearer, model });
      if (refuses(bearer, model)) {
        return new Response(body, { status: 429, headers: { "content-type": "application/json", ...headers } });
      }
      return Response.json({ id: "msg_fixture", type: "message", role: "assistant", model,
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    }) as typeof fetch;
    return config;
  }

  const call = (config: OcxConfig, model: string, session = "fixture-session", pinned?: string) => handleClaudeMessages(
    new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-claude-code-session-id": session,
        ...(pinned ? { "x-agentradar-account-id": pinned, "x-agentradar-account-provider": "claude" } : {}) },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], max_tokens: 16, stream: false }),
    }), config, { model: "", provider: "" }, { admission, requestId: "fixture", start: Date.now() });

  test("a lone account keeps serving other models; the refused model is refused locally", async () => {
    await seed(1);
    const config = creditsConfig((_bearer, model) => model === FABLE);
    const first = await call(config, FABLE);
    expect(first.status).toBe(429);
    expect(await first.text()).toContain("Usage credits are required for this model.");
    expect(calls.map(c => c.model)).toEqual([FABLE]);

    const other = await call(config, SONNET);
    expect(other.status).toBe(200);
    expect(calls.map(c => c.model)).toEqual([FABLE, SONNET]);

    const again = await call(config, FABLE);
    expect(again.status).toBe(429);
    // Held 30 minutes, but the client is told to wait no longer than for today's pool answer.
    expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(50);
    expect(Number(again.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await errorOf(again)).message).toBe("All Anthropic OAuth accounts are temporarily rate-limited");
    expect(calls).toHaveLength(2);
    // Exact model id: a sibling id of the same family is not held.
    expect(anthropicPoolCooldownError(Date.now(), null, FABLE).retryAfterSeconds).not.toBeNull();
    expect(anthropicPoolCooldownError(Date.now(), null, "claude-fable-5-2").retryAfterSeconds).toBeNull();
    const id = getAccountSet("anthropic")!.accounts[0]!.id;
    expect(getAnthropicAccountHealthSnapshot(id)).toBeNull();
    // A combo still reads the refusal as this account's, so it does not park the whole target.
    const label = formatAnthropicProviderForLog("anthropic", id);
    expect(cooledPoolAccountLabel(config, "anthropic", FABLE, label)).toBe(label);
    expect(cooledPoolAccountLabel(config, "anthropic", SONNET, label)).toBeUndefined();
    // The operator's clear-cooldown releases the hold.
    expect(clearAnthropicAccountCooldown(id)).toBe(true);
    await call(config, FABLE);
    expect(calls).toHaveLength(3);
  });

  test("a leftover family record does not word the hold as a usage limit", async () => {
    const [id] = await seed(1);
    const now = Date.now();
    observeAnthropicFamilyQuota(id!, [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: now - 1_000 }], now, true);
    const config = creditsConfig((_bearer, model) => model === FABLE);
    await call(config, FABLE);
    expect(calls).toHaveLength(1);
    const refusal = anthropicPoolCooldownError(Date.now(), null, FABLE);
    expect(refusal.retryAfterSeconds).not.toBeNull();
    expect(refusal.usageLimit).toBeNull();
    expect(refusal.fableLimit).toBeNull();
  });

  test.each(["quota", "round-robin"] as const)("a session keeps its account for other models (strategy: %s)", async strategy => {
    await seed(2);
    let refused: string | undefined;
    const config = creditsConfig((bearer, model) => model === FABLE && bearer === (refused ??= bearer));
    config.anthropicAccountPool = { enabled: true, strategy };
    expect((await call(config, SONNET)).status).toBe(200);
    const home = calls[0]!.bearer;

    expect((await call(config, FABLE)).status).toBe(200);
    // The existing single move of the refused call itself: one refused send, one on the sibling.
    expect(calls).toHaveLength(3);
    expect(refused).toBe(home);
    const sibling = calls[2]!.bearer;
    expect(sibling).not.toBe(home);

    // Then each model goes straight to its account: one send per call, no further move.
    for (const [model, bearer] of [[SONNET, home], [FABLE, sibling], [SONNET, home]] as const) {
      const sent = calls.length;
      expect((await call(config, model)).status).toBe(200);
      expect(calls.slice(sent)).toEqual([{ bearer, model }]);
    }
  });

  test("when every account refuses the model the caller gets the provider's refusal, and other models are untouched", async () => {
    await seed(2);
    const config = creditsConfig((_bearer, model) => model === FABLE);
    const first = await call(config, FABLE);
    expect(first.status).toBe(429);
    expect(await first.text()).toContain("Usage credits are required for this model.");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map(c => c.bearer)).size).toBe(2);

    const again = await call(config, FABLE);
    expect(again.status).toBe(429);
    expect(Number(again.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await errorOf(again)).message).toBe("All Anthropic OAuth accounts are temporarily rate-limited");
    expect(calls).toHaveLength(2);

    expect((await call(config, SONNET)).status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(anthropicPoolCooldownError(Date.now(), null, SONNET).retryAfterSeconds).toBeNull();
    expect(anthropicPoolCooldownError().retryAfterSeconds).toBeNull();
    for (const account of getAccountSet("anthropic")!.accounts) expect(getAnthropicAccountHealthSnapshot(account.id)).toBeNull();
  });

  test.each([
    ["no Retry-After", {}, 30],
    ["a shorter Retry-After", { "retry-after": "5" }, 30],
    ["a longer Retry-After", { "retry-after": "3600" }, 60],
  ] as const)("the model is held for the right time with %s", async (_name, headers, minutes) => {
    const [id] = await seed(1);
    const start = Date.now();
    await call(creditsConfig((_bearer, model) => model === FABLE, recorded, headers), FABLE);
    const until = anthropicModelQuotaFor("anthropic").anthropicModelHeldUntil(id!, FABLE)!;
    expect(until).toBeGreaterThanOrEqual(start + minutes * 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + minutes * 60_000);
    expect(anthropicModelQuotaFor("anthropic").anthropicModelHeldUntil(id!, FABLE, until)).toBeUndefined();
  });

  test.each([
    ["the same code with another sentence", recorded.replace("Usage credits are required for this model.", "Usage credits are required for long context requests."), {}],
    ["a rejected shared window", recorded, { "anthropic-ratelimit-unified-5h-status": "rejected" }],
  ] as const)("%s still cools the whole account", async (_name, body, headers) => {
    await seed(1);
    const config = creditsConfig((_bearer, model) => model === FABLE, body, headers);
    expect((await call(config, FABLE)).status).toBe(429);
    expect((await call(config, SONNET)).status).toBe(429);
    expect(calls.map(c => c.model)).toEqual([FABLE]);
    expect(getAnthropicAccountHealthSnapshot(getAccountSet("anthropic")!.accounts[0]!.id)).not.toBeNull();
  });

  test("the Responses wire holds only the refused model too", async () => {
    await seed(1);
    const config = creditsConfig((_bearer, model) => model === FABLE);
    config.providers.anthropic!.baseUrl = "https://anthropic-usage-limit.test";
    expect((await post(config, { model: `anthropic/${FABLE}` })).status).toBe(429);
    expect(calls.map(c => c.model)).toEqual([FABLE]);
    await post(config);
    expect(calls.map(c => c.model)).toEqual([FABLE, SONNET]);
    expect((await post(config, { model: `anthropic/${FABLE}` })).status).toBe(429);
    expect(calls).toHaveLength(2);
  });

  /** The other accounts' 5h readings take turns, so a usage-ranked pick would alternate between them. */
  function takeTurns(ids: readonly string[], home: string, turn: number): void {
    const others = ids.filter(id => id !== home);
    for (const [index, id] of others.entries()) {
      setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: (turn + index) % 2 ? 60 : 10, updatedAt: Date.now() });
    }
  }

  /** A session on the first account, whose FABLE call was refused there and moved once. */
  async function moved(strategy: "quota" | "round-robin" | "fill-first" | "reset-near-weighted", count = 3) {
    const ids = await seed(count);
    let home: string | undefined;
    const refused = new Set<string>();
    const config = creditsConfig((bearer, model) => model === FABLE && (bearer === home || refused.has(bearer)));
    config.anthropicAccountPool = { enabled: true, strategy };
    expect((await call(config, SONNET)).status).toBe(200);
    home = calls[0]!.bearer;
    expect((await call(config, FABLE)).status).toBe(200);
    expect(calls).toHaveLength(3);
    const sibling = calls[2]!.bearer;
    const index = (bearer: string) => ids.map((_, i) => i).find(i => bearer === `Bearer ${credential(i).access}`)!;
    const homeId = getAccountSet("anthropic")!.accounts[index(home)]!.id;
    const serve = async (model: string, session?: string) => {
      const before = calls.length;
      expect((await call(config, model, session)).status).toBe(200);
      expect(calls).toHaveLength(before + 1);
      return calls[before]!.bearer;
    };
    const siblingId = getAccountSet("anthropic")!.accounts[index(sibling)]!.id;
    return { ids, config, home, homeId, sibling, siblingId, refused, serve };
  }

  const STRATEGIES = ["quota", "round-robin", "fill-first", "reset-near-weighted"] as const;
  const moves = (accounts: string[]) => accounts.filter((account, i) => i > 0 && account !== accounts[i - 1]).length;

  describe.each([3, 4])("with %i accounts", count => {
    test.each(STRATEGIES)("a seat that was briefly paused and then refuses the model is replaced once (strategy: %s)", async strategy => {
      const { ids, config, home, homeId, sibling, siblingId, refused, serve } = await moved(strategy, count);
      pauseAnthropicRateAdmission(siblingId, Date.now() + 20);
      await Bun.sleep(40);
      refused.add(sibling);
      expect((await call(config, FABLE)).status).toBe(200);
      const next = calls.at(-1)!.bearer;
      expect([home, sibling]).not.toContain(next);
      const accounts: string[] = [];
      for (let turn = 0; turn < 6; turn++) {
        takeTurns(ids, homeId, turn);
        accounts.push(await serve(FABLE));
      }
      expect(accounts).toEqual(Array(6).fill(next));
    });
  });

  describe.each([2, 3, 4])("callers without a session key, %i accounts", count => {
    test.each(STRATEGIES)("move at most once beside a session that switches models (strategy: %s)", async strategy => {
      const { ids, homeId, serve } = await moved(strategy, count);
      const sonnet: string[] = [];
      const fable: string[] = [];
      for (let turn = 0; turn < 6; turn++) {
        takeTurns(ids, homeId, turn);
        await serve(FABLE);
        sonnet.push(await serve(SONNET, ""));
        await serve(SONNET);
        sonnet.push(await serve(SONNET, ""));
        fable.push(await serve(FABLE, ""));
      }
      expect(moves(sonnet)).toBeLessThanOrEqual(1);
      expect(moves(fable)).toBe(0);
    });

    test.each(STRATEGIES)("do not alternate when their own refusal is the only one (strategy: %s)", async strategy => {
      const ids = await seed(count);
      let home: string | undefined;
      const config = creditsConfig((bearer, model) => model === FABLE && bearer === home);
      config.anthropicAccountPool = { enabled: true, strategy };
      expect((await call(config, SONNET)).status).toBe(200);
      home = calls[0]!.bearer;
      expect((await call(config, FABLE, "")).status).toBe(200);
      const sonnet: string[] = [];
      const fable: string[] = [];
      for (let turn = 0; turn < 6; turn++) {
        takeTurns(ids, ids[0]!, turn);
        for (const [accounts, model, session] of [[sonnet, SONNET, ""], [null, SONNET, undefined], [fable, FABLE, ""]] as const) {
          expect((await call(config, model, session)).status).toBe(200);
          accounts?.push(calls.at(-1)!.bearer);
        }
      }
      expect(moves(sonnet)).toBeLessThanOrEqual(1);
      expect(moves(fable)).toBe(0);
    });
  });

  describe.each([2, 3, 4])("a keyless caller whose account is briefly paused, %i accounts", count => {
    // Recorded from base eac5faac3, where the refusal cools all of A for 60 s: B, B, then C for good,
    // and with 2 accounts a local 429 during the pause and B again. A = refused account, B = its sibling.
    const BASE = count === 2 ? ["B", "B", "429", "B", "B"] : ["B", "B", "C", "C", "C"];
    test.each(STRATEGIES)("goes where the base goes and does not come back (strategy: %s)", async strategy => {
      await seed(count);
      let refused: string | undefined;
      const config = creditsConfig((bearer, model) => model === FABLE && bearer === (refused ??= bearer));
      config.anthropicAccountPool = { enabled: true, strategy };
      expect((await call(config, FABLE, "")).status).toBe(200);
      const [a, b] = [calls[0]!.bearer, calls[1]!.bearer];
      const serve = async () => {
        const response = await call(config, SONNET, "");
        if (response.status !== 200) return String(response.status);
        const bearer = calls.at(-1)!.bearer;
        return bearer === a ? "A" : bearer === b ? "B" : "C";
      };
      const seen = [await serve(), await serve()];
      const bearerIndex = [...Array(count).keys()].find(i => b === `Bearer ${credential(i).access}`)!;
      pauseAnthropicRateAdmission(getAccountSet("anthropic")!.accounts[bearerIndex]!.id, Date.now() + 2_000);
      seen.push(await serve());
      const later = Date.now.bind(Date);
      const clock = spyOn(Date, "now").mockImplementation(() => later() + 61_000);
      try { seen.push(await serve(), await serve()); } finally { clock.mockRestore(); }
      expect(seen).toEqual(BASE);
    });
  });

  // Base moves the whole session off the refused account, so a later rate pause there cannot touch it.
  test.each(STRATEGIES)("other models do not flap while the refusing home is rate-paused (strategy: %s)", async strategy => {
    const { ids, homeId, serve } = await moved(strategy);
    pauseAnthropicRateAdmission(homeId, Date.now() + 60_000);
    const accounts: string[] = [];
    for (let turn = 0; turn < 6; turn++) {
      // The other accounts take turns being over the switch threshold, so a fresh pick each call would follow.
      for (const [index, id] of ids.filter(id => id !== homeId).entries()) {
        setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: (turn + index) % 2 ? 90 : 10, updatedAt: Date.now() });
      }
      accounts.push(await serve(SONNET));
    }
    expect(moves(accounts)).toBe(0);
  });

  test("keyless callers are released once every seat has been idle for a day", async () => {
    await seed(2);
    for (const i of [0, 1]) await saveCredential("anthropic", { ...credential(i), expires: Date.now() + 40 * 24 * 3_600_000 });
    let refused: string | undefined;
    const config = creditsConfig((bearer, model) => model === FABLE && bearer === (refused ??= bearer));
    expect((await call(config, FABLE)).status).toBe(200);
    const later = Date.now.bind(Date);
    const clock = spyOn(Date, "now").mockImplementation(() => later() + 25 * 3_600_000);
    try {
      expect((await call(config, SONNET, "")).status).toBe(200);
      expect(anthropicModelSeatSizeForTests()).toBe(0);
    } finally { clock.mockRestore(); }
  });

  test.each(["quota", "round-robin", "fill-first", "reset-near-weighted"] as const)("the refused model stays on one sibling while it is held (strategy: %s)", async strategy => {
    const { ids, home, homeId, sibling, serve } = await moved(strategy);
    for (let turn = 0; turn < 4; turn++) {
      takeTurns(ids, homeId, turn);
      expect(await serve(FABLE)).toBe(sibling);
      expect(await serve(SONNET)).toBe(home);
    }
    expect(anthropicModelSeatSizeForTests()).toBe(1);
  });

  test.each(["quota", "fill-first", "reset-near-weighted"] as const)("the refused model stays on the sibling after the hold ends (strategy: %s)", async strategy => {
    const { home, homeId, sibling, serve } = await moved(strategy);
    anthropicModelQuotaFor("anthropic").releaseAnthropicModelHolds(homeId);
    for (let turn = 0; turn < 3; turn++) {
      expect(await serve(FABLE)).toBe(sibling);
      expect(await serve(SONNET)).toBe(home);
    }
  });

  test.each(["quota", "reset-near-weighted"] as const)("an unusable sibling moves the refused model once and leaves the others (strategy: %s)", async strategy => {
    const { ids, config, home, homeId, sibling, refused, serve } = await moved(strategy);
    refused.add(sibling);
    const before = calls.length;
    expect((await call(config, FABLE)).status).toBe(200);
    expect(calls).toHaveLength(before + 2);
    const next = calls.at(-1)!.bearer;
    expect([home, sibling]).not.toContain(next);
    for (let turn = 0; turn < 3; turn++) {
      takeTurns(ids, homeId, turn);
      expect(await serve(FABLE)).toBe(next);
      expect(await serve(SONNET)).toBe(home);
    }
  });

  test("a new session and a gateway with no seat left are picked as before, and retired accounts are swept", async () => {
    const { serve } = await moved("quota");
    expect(anthropicModelSeatSizeForTests()).toBe(1);
    // A session with no binding has nothing to protect: its held-model call binds it as before and makes no seat.
    await serve(FABLE, "other-session");
    expect(anthropicModelSeatSizeForTests()).toBe(1);
    reconcileAnthropicRoutingState({ oauthAccountKeys: new Set() } as unknown as GenerationContext);
    expect(anthropicModelSeatSizeForTests()).toBe(0);
    clearAnthropicAccountPoolState();
    expect(anthropicModelSeatSizeForTests()).toBe(0);
  });

  test.each(["native messages", "translated messages", "responses"] as const)("a pinned call on a held model answers the provider's refusal, not a sign-in (%s)", async lane => {
    const [id] = await seed(2);
    const base = creditsConfig((_bearer, model) => model === FABLE);
    if (lane !== "native messages") base.providers.anthropic!.baseUrl = "https://anthropic-usage-limit.test";
    // /v1/messages takes the pin from its headers; chat completions hands it to Responses as an option.
    const pin = { provider: "claude" as const, accountId: id! };
    const send = () => lane !== "responses" ? call(base, FABLE, "fixture-session", id)
      : handleResponses(new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `anthropic/${FABLE}`, input: "fixture", stream: false }) }),
      agentRadarPinnedConfig(base, pin), { model: "", provider: "" }, { agentRadarAccount: pin });
    expect((await send()).status).toBe(429);
    expect(calls).toHaveLength(1);
    const again = await send();
    const text = await again.text();
    expect(again.status, text).toBe(429);
    expect(calls).toHaveLength(1);
    expect(text).toContain("Usage credits are required for this model.");
    expect(text).not.toContain("login");
    if (lane === "native messages") expect(JSON.parse(text).error.details.error_code).toBe("credits_required");
    expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(50);
    expect(Number(again.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    if (lane === "native messages") {
      const counted = await agentRadarExactCountTokens(new Request("http://localhost/v1/messages/count_tokens", { method: "POST",
        headers: { "content-type": "application/json", "x-agentradar-account-id": id!, "x-agentradar-account-provider": "claude" },
        body: JSON.stringify({ model: FABLE, messages: [{ role: "user", content: "fixture" }] }) }), base, undefined,
        { model: FABLE, messages: [{ role: "user", content: "fixture" }] }, false, admission);
      expect(counted!.status).toBe(429);
      expect(await counted!.text()).toContain("Usage credits are required for this model.");
      expect(calls).toHaveLength(1);
    }
    const other = await call(base, SONNET, "fixture-session", id);
    // The translated lanes stream upstream, which this JSON fixture cannot answer: only the send is checked there.
    if (lane === "native messages") expect(other.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.bearer).toBe(calls[0]!.bearer);
  });

  // The hosted default seats a keyed round-robin session by hash, so it returns to its account as after any cool-down.
  test("a hosted hash session keeps one sibling while the hold lasts and returns when it ends", async () => {
    await seed(3);
    let home: string | undefined;
    let credits = false;
    const config = creditsConfig((bearer, model) => !credits && model === FABLE && bearer === (home ??= bearer));
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    expect((await call(config, FABLE)).status).toBe(200);
    const sibling = calls[1]!.bearer;
    for (let turn = 0; turn < 3; turn++) expect((await call(config, FABLE)).status).toBe(200);
    expect(calls.slice(2).map(c => c.bearer)).toEqual([sibling, sibling, sibling]);
    credits = true;
    for (const account of getAccountSet("anthropic")!.accounts) anthropicModelQuotaFor("anthropic").releaseAnthropicModelHolds(account.id);
    expect((await call(config, FABLE)).status).toBe(200);
    expect(calls.at(-1)!.bearer).toBe(home!);
  });
});

const LIMIT = "anthropic-ratelimit-unified";
const limitHeaders = (response: Response) => Object.fromEntries([...response.headers].filter(([name]) => name.startsWith("anthropic-ratelimit-")));

function postMessages(config: OcxConfig, model = "anthropic/claude-sonnet-4-5", extra: Record<string, unknown> = {}) {
  return handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], max_tokens: 32, stream: false, ...extra }),
  }), config, { model: "", provider: "" }, { admission: { kind: "loopback", source: "loopback" }, requestId: "fixture", start: Date.now() });
}

// Claude Code reads a 429 without a representative claim as a server throttle, so it shows no reset
// and never arms "Continue automatically at usage limit".
test.each([["5h", "five_hour"], ["7d", "seven_day"]] as const)("translated Messages names the spent %s window of an exhausted pool", async (window, claim) => {
  const ids = await seed(2);
  const config = configFor(true, () => spent(window, 1800));
  const before = Math.floor(Date.now() / 1000);
  for (const phase of ["last upstream refusal", "local selection refusal"]) {
    const response = await postMessages(config);
    const text = await response.text();
    expect(response.status, phase).toBe(429);
    expect(JSON.parse(text).error.type, phase).toBe("rate_limit_error");
    const headers = limitHeaders(response);
    expect(headers, phase).toEqual({ [`${LIMIT}-status`]: "rejected", [`${LIMIT}-representative-claim`]: claim, [`${LIMIT}-reset`]: expect.any(String) });
    expect(Number(headers[`${LIMIT}-reset`]) - before, phase).toBeWithin(1800, 1811);
    expectNoAccountMaterial(text + JSON.stringify(headers), ids);
    // Both accounts refused in the first turn; the second turn must not send at all.
    expect(sent, phase).toHaveLength(2);
  }
});

test.each([["Fable", "claude-fable-5", "seven_day_overage_included"], ["Opus", "claude-opus-5-6", "seven_day_opus"], ["Sonnet", "claude-sonnet-4-5", "seven_day_sonnet"]] as const)(
  "the claim follows the account that reopens first, and a spent %s family names its own window", async (label, model, claim) => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  const second = Math.ceil(now / 1000);
  holdOnQuota(config, ids[0]!, 6 * 3600, now);
  observeAnthropicFamilyQuota(ids[1]!, [{ label, scope: "model", percent: 100, rejected: true, resetAt: (second + 3600) * 1000 }], now, true);
  expect(limitHeaders(await postMessages(config, `anthropic/${model}`))).toEqual({
    [`${LIMIT}-status`]: "rejected", [`${LIMIT}-reset`]: String(second + 3600), [`${LIMIT}-representative-claim`]: claim,
  });
});

test.each([["five_hour", "five-hour"], ["seven_day", "weekly"], ["seven_day_overage_included", "Fable"], ["seven_day_opus", "Opus"], ["seven_day_sonnet", "Sonnet"], ["fixture_unknown", undefined], [undefined, undefined]] as const)(
  "a refusal that marked no window rejected takes it from the claim %p", async (claim, window) => {
    const ids = await seed(2);
    const config = configFor(true);
    const now = Date.now();
    const reset = Math.ceil(now / 1000) + 600;
    for (const id of ids) recordAnthropicAccount429(config, id, "600", now, new Headers({ [`${LIMIT}-status`]: "rejected",
      [`${LIMIT}-reset`]: String(reset), ...(claim ? { [`${LIMIT}-representative-claim`]: claim } : {}) }));
    expect(anthropicPoolCooldownError(now).usageLimit).toEqual({ resetsAt: reset * 1000, ...(window ? { window } : {}) });
    expect(Object.keys(limitHeaders(await postMessages(config)))).toHaveLength(window ? 3 : 0);
  });

test.each(["transient hold", "unknown reset", "combo", "Responses client"] as const)("no limit headers for: %s", async kind => {
  const ids = await seed(2);
  const config = configFor(true);
  const now = Date.now();
  holdOnQuota(config, ids[0]!, 600, now);
  if (kind === "transient hold") pauseAnthropicRateAdmission(ids[1]!, now + 10 * MINUTE);
  else holdOnQuota(config, ids[1]!, 600, now, kind === "unknown reset" ? null : 600);
  config.combos = { ordinary: { strategy: "failover", targets: [{ provider: "anthropic", model: "claude-sonnet-4-5" }] } };
  const response = kind === "Responses client" ? await post(config) : await postMessages(config, kind === "combo" ? "combo/ordinary" : undefined);
  expect(response.status).toBeGreaterThanOrEqual(429);
  expect(limitHeaders(response)).toEqual({});
  expect(sent).toHaveLength(0);
});

test("a Messages web-search turn keeps the limit headers of the refusal", async () => {
  await seed(2);
  const config = configFor(true, () => spent("5h", 1800));
  config.webSearchSidecar = { backend: "anthropic", enabled: true };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await postMessages(config, undefined, { tools: [{ type: "web_search_20250305", name: "web_search" }] });
    expect(response.status).toBe(429);
    expect(sent).toHaveLength(2);
    expect(limitHeaders(response)).toMatchObject({ [`${LIMIT}-status`]: "rejected", [`${LIMIT}-representative-claim`]: "five_hour" });
  } finally {
    warn.mockRestore();
  }
});

test.each(["accounts", "holds of one account"] as const)("a tie between two %s reports the reset that names its window", async kind => {
  const ids = await seed(kind === "accounts" ? 2 : 1);
  const config = configFor(true);
  const now = Date.now();
  const reset = Math.ceil(now / 1000) + 600;
  expect(recordAnthropicAccount429(config, ids[0]!, "600", now, new Headers({ [`${LIMIT}-status`]: "rejected", [`${LIMIT}-reset`]: String(reset) }))).toBe(true);
  observeAnthropicFamilyQuota(ids.at(-1)!, [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: reset * 1000 }], now, true);
  expect(anthropicPoolCooldownError(now, null, "claude-fable-5").usageLimit).toEqual({ resetsAt: reset * 1000, window: "Fable" });
});
