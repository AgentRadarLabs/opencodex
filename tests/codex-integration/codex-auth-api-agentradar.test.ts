// AgentRadar AGE-6985: the admin token may name one pending account to validate after its quota recovers.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { clearAccountNeedsReauth, clearAccountQuota, clearMainAccountInfoCache } from "../../src/codex/auth-api";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { isCodexAccountUsable } from "../../src/codex/account-usability";
import { resetQuotaRecoveryForTests } from "../../src/codex/quota-401-recovery";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/pool-reauth-cause";
import {
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
} from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearCodexWebSocketRegistry } from "../../src/codex/websocket-registry";
import type { OcxConfig } from "../../src/types";
import { MAIN_CODEX_ACCOUNT_ID, setMainAccountPlan } from "../../src/codex/main-account";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { resetJwtPlanNotesForTests } from "../../src/codex/plan-from-token";
import {
  saveConfig,
  setPersistedConfigMutationBeforeCommitForTests,
} from "../../src/config";
import { setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let TEST_DIR = "";
let TEST_CODEX_HOME = "";
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;

function makeConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    providers: {},
    defaultProvider: "openai",
    codexAccounts: [],
    ...overrides,
  };
}

beforeEach(() => {
  resetLifecycleDrainStateForTests();
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-codex-auth-api-agentradar-"));
  TEST_CODEX_HOME = join(TEST_DIR, "codex");
  mkdirSync(TEST_CODEX_HOME, { recursive: true });
  process.env.OPENCODEX_HOME = TEST_DIR;
  process.env.CODEX_HOME = TEST_CODEX_HOME; bindStoredCodexPoolRoutingForTests();
  clearAccountNeedsReauth("__main__");
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexWebSocketRegistry();
  resetMainCodexAccountIdentityTrackingForTests();
  resetJwtPlanNotesForTests();
  resetQuotaRecoveryForTests();
});

afterEach(async () => {
  resetLifecycleDrainStateForTests();
  setPersistedConfigMutationBeforeCommitForTests(null);
  clearAccountNeedsReauth("__main__");
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearPoolRotationState();
  clearCodexWebSocketRegistry();
  globalThis.fetch = previousFetch;
  resetQuotaRecoveryForTests();
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (TEST_DIR) removeTreeWithRetry(TEST_DIR);
  TEST_DIR = "";
  TEST_CODEX_HOME = "";
});

describe("codex-auth API (AgentRadar)", () => {
  test.each([[0, 1, false], [100, 0, true]] as const)("admin token validates only the account it names, once its quota reads used %d%%", async (used, expectedWarmups, stillPending) => {
    // AgentRadar AGE-6985: a ChatGPT account connected at its limit is validated by the admin token only when named,
    // and only after a fresh read shows its quota recovered; another pending account stays observational.
    const named = "admin-named-validation";
    const other = "admin-other-pending";
    const config = makeConfig({ codexAccounts: [{ id: named, plan: "pro", isMain: false }, { id: other, plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    for (const id of [named, other]) saveCodexAccountCredential(id, { accessToken: `${id}-access`, refreshToken: `${id}-refresh`,
      expiresAt: Date.now() + 3600_000, chatgptAccountId: `${id}-account` }, { validationPending: true });
    let warmups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro",
        rate_limit: { secondary_window: { used_percent: used, limit_window_seconds: 604800 } } });
      if (String(input).endsWith("/codex/responses")) {
        warmups++;
        return new Response('data: {"type":"response.completed"}\n\n');
      }
      throw new Error("unexpected request");
    }) as typeof fetch;
    const req = new Request(`http://localhost/api/codex-auth/accounts/refresh?validateAccount=${named}`, { method: "POST" });
    expect((await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "admin-token"))?.status).toBe(200);
    expect(warmups).toBe(expectedWarmups);
    expect(readCodexAccountRecord(named)?.codexValidationPending).toBe(stillPending ? true : undefined);
    expect(isCodexAccountUsable(config, named)).toBe(!stillPending);
    expect(readCodexAccountRecord(other)?.codexValidationPending).toBe(true);
    expect(isCodexAccountUsable(config, other)).toBe(false);
  });

  test("a non-admin principal cannot name an account to validate", async () => {
    const accountId = "named-by-read-capability";
    const config = makeConfig({ codexAccounts: [{ id: accountId, plan: "pro", isMain: false }] });
    saveConfig(config);
    setLiveStateStoreConfig(config);
    saveCodexAccountCredential(accountId, { accessToken: "read-access", refreshToken: "read-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "read-account" }, { validationPending: true });
    let warmups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/wham/usage")) return Response.json({ plan_type: "pro",
        rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 604800 } } });
      warmups++;
      return new Response('data: {"type":"response.completed"}\n\n');
    }) as typeof fetch;
    const req = new Request(`http://localhost/api/codex-auth/accounts/refresh?validateAccount=${accountId}`, { method: "POST" });
    expect((await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "local-read-capability"))?.status).toBe(200);
    expect(warmups).toBe(0);
    expect(readCodexAccountRecord(accountId)?.codexValidationPending).toBe(true);
  });
});
