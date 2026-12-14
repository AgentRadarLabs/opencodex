import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { loadConfig } from "../../src/config";
import { clearAccountNeedsReauth, clearAccountQuota } from "../../src/codex/auth-api";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { observedDeniedCodexAccountIdsForModel } from "../../src/codex/observed-model-denials";
import { clearCodexUpstreamHealth, clearThreadAccountMap, getCodexUpstreamHealth } from "../../src/codex/routing";
import { createPoolRetryHarness, POOL_RETRY_MODEL } from "../helpers/codex-pool-retry";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { POOL_RETRY_TEST_DIR, canonicalDirect, redirectCanonicalCodexTo } from "../helpers/pool-retry-harness";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

// AGE-6145 (Vadym 23379, "never burn prompt cache or quota"): a retired model is a model problem, not an account
// problem. With OPENCODEX_AGENTRADAR=1 and a pool of A and B, a Codex 404 model_not_found or a 400 "does not exist"
// costs exactly one upstream call on the chosen account: no resend on B, no cooldown or health change on A, and
// the provider's answer reaches the client unchanged. (The exact "not supported ... ChatGPT account" 400 is a
// different, tested entitlement path in codex-model-denial-evidence.test.ts.)

const GONE = "gpt-4o-retired";
const originalFlag = process.env.OPENCODEX_AGENTRADAR;
const originalGlobalFetch = globalThis.fetch;
const originalGlobalWebSocket = globalThis.WebSocket;
const previousHome = process.env.OPENCODEX_HOME;
let isolated: IsolatedCodexHome | null = null;

const { startPoolRetryHarness, stopPoolRetryHarness } = createPoolRetryHarness({
  testDir: POOL_RETRY_TEST_DIR, originalFetch: originalGlobalFetch, redirectCanonicalCodexTo, canonicalDirect,
});

const notFound = (): Response => new Response(JSON.stringify({
  error: { message: `The model \`${GONE}\` does not exist or you do not have access to it.`, type: "invalid_request_error", param: null, code: "model_not_found" },
}), { status: 404, headers: { "content-type": "application/json" } });
const doesNotExist = (): Response => new Response(JSON.stringify({
  error: { message: `The model \`${GONE}\` does not exist`, type: "invalid_request_error", param: "model", code: null },
}), { status: 400, headers: { "content-type": "application/json" } });

beforeEach(() => {
  process.env.OPENCODEX_AGENTRADAR = "1";
  isolated = installIsolatedCodexHome("ocx-model-gone-codex-");
});

afterEach(() => {
  globalThis.fetch = originalGlobalFetch;
  globalThis.WebSocket = originalGlobalWebSocket;
  if (originalFlag === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = originalFlag;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  isolated?.restore();
  isolated = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountNeedsReauth("pool-b");
  clearAccountQuota();
  resetCodexModelEntitlementCacheForTests();
  if (existsSync(POOL_RETRY_TEST_DIR)) removeTreeWithRetry(POOL_RETRY_TEST_DIR);
});

describe("a retired Codex model never costs an account move or cooldown", () => {
  test.each([
    ["404 model_not_found", notFound, 404],
    ["400 \"does not exist\"", doesNotExist, 400],
  ] as const)("%s on A: exactly one call [A], none on B, no health change, answer passed through", async (_name, answer, status) => {
    const harness = await startPoolRetryHarness(() => answer());
    try {
      const response = await harness.request({ model: GONE });
      const text = await response.text();
      expect(response.status, text).toBe(status);
      expect(JSON.parse(text)).toEqual(await answer().json());
      expect(harness.dispatches).toEqual(["acct-pool-a"]);
      expect(harness.dispatches.filter(id => id === "acct-pool-b")).toHaveLength(0);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
      expect(observedDeniedCodexAccountIdsForModel(GONE, Date.now())).toBeUndefined();
      // The saved config on disk (not the harness's in-memory object) still names A as the active account.
      expect(loadConfig().activeCodexAccountId).toBe("pool-a");
      // A is still the account the next request uses: one more call, still on A, still no B.
      const again = await harness.request({ model: GONE });
      await again.text();
      expect(again.status).toBe(status);
      expect(harness.dispatches).toEqual(["acct-pool-a", "acct-pool-a"]);
      expect(getCodexUpstreamHealth("pool-a")).toBeNull();
      expect(getCodexUpstreamHealth("pool-b")).toBeNull();
      expect(loadConfig().activeCodexAccountId).toBe("pool-a");
    } finally {
      await stopPoolRetryHarness(harness);
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("sanity: the harness model is not the retired one", () => {
    expect(POOL_RETRY_MODEL).not.toBe(GONE);
  });
});
