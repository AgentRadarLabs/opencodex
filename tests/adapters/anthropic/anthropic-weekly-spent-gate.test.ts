// Ported from v2.65.0-vadymhimself.27 (c49bb29146), cached gate only: an AgentRadar process with an
// empty cooldown map must not seat a session on an account whose seven-day window is known spent.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPoolRotationState } from "../../../src/codex/pool-rotation";
import {
  anthropicPoolCooldownError, bindAnthropicSessionAffinity, clearAnthropicAccountPoolState,
  anthropicPinnedRefusal, getEligibleAnthropicAccounts, recordAnthropicAccountRefusal, resolveAnthropicAccountForSession,
} from "../../../src/oauth/anthropic-routing";
import { formatErrorResponse } from "../../../src/bridge/errors";
import { markProxyError } from "../../../src/lib/client-error-body";
import { normalizeMessagesProxyRefusal } from "../../../src/lib/messages-error-body";
import { AgentRadarPinnedWeeklySpentError, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage, publicOAuthErrorPresentation } from "../../../src/oauth";
import { getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, getCachedProviderAccountQuota, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import type { OcxConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
const originalFlag = process.env.OPENCODEX_AGENTRADAR;
let home: string;
const config = (strategy: "round-robin" | "quota" = "round-robin") => ({
  providers: { anthropic: { adapter: "anthropic", authMode: "oauth" } },
  anthropicAccountPool: { enabled: true, strategy, autoSwitchThreshold: 80 },
}) as unknown as OcxConfig;
const dayAhead = () => Date.now() + 86_400_000;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-weekly-gate-"));
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_AGENTRADAR = "1";
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache("anthropic");
});
afterEach(() => {
  clearAnthropicAccountPoolState(); clearPoolRotationState(); clearAccountQuotaCache("anthropic");
  if (originalFlag === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = originalFlag;
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

async function seed() {
  for (const id of ["a", "b"]) await saveCredential("anthropic", { access: `access-${id}`, refresh: `refresh-${id}`, expires: Date.now() + 3_600_000, accountId: `uuid-${id}` });
  const accounts = getAccountSet("anthropic")!.accounts;
  const aId = accounts.find(account => account.credential.accountId === "uuid-a")!.id;
  const bId = accounts.find(account => account.credential.accountId === "uuid-b")!.id;
  await setActiveAccount("anthropic", aId);
  return { aId, bId };
}

test("hash seats, restored affinity and the stored active account all skip a weekly-spent account", async () => {
  const { aId, bId } = await seed();
  setCachedProviderAccountQuotaForTests("anthropic", aId, { weeklyPercent: 100, weeklyResetAt: dayAhead(), updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", bId, { weeklyPercent: 20, weeklyResetAt: dayAhead(), updatedAt: Date.now() });
  for (let i = 0; i < 40; i++) expect(resolveAnthropicAccountForSession(`s${i}`, config()).accountId).toBe(bId);
  bindAnthropicSessionAffinity("bound", aId);
  expect(resolveAnthropicAccountForSession("bound", config("quota")).accountId).toBe(bId);
  expect(resolveAnthropicAccountForSession(null, config()).accountId).toBe(bId);
});

test("an all-spent pool refuses locally with the earliest weekly reset instead of sending", async () => {
  const { aId, bId } = await seed();
  const aReset = dayAhead() + 86_400_000, bReset = dayAhead();
  setCachedProviderAccountQuotaForTests("anthropic", aId, { weeklyPercent: 100, weeklyResetAt: aReset, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", bId, { weeklyPercent: 100, weeklyResetAt: bReset, updatedAt: Date.now() });
  expect(getEligibleAnthropicAccounts()).toEqual([]);
  expect(resolveAnthropicAccountForSession("s", config())).toMatchObject({ accountId: null, reason: "all-cooled" });
  expect(anthropicPoolCooldownError().usageLimit).toEqual({ resetsAt: bReset });
});

test("a reading without a future reset fails open, and ordinary installs keep the soft preference", async () => {
  const { aId, bId } = await seed();
  setCachedProviderAccountQuotaForTests("anthropic", aId, { weeklyPercent: 100, updatedAt: Date.now() });
  setCachedProviderAccountQuotaForTests("anthropic", bId, { weeklyPercent: 100, weeklyResetAt: Date.now() - 1_000, updatedAt: Date.now() });
  expect(getEligibleAnthropicAccounts().sort()).toEqual([aId, bId].sort());
  setCachedProviderAccountQuotaForTests("anthropic", bId, { weeklyPercent: 100, weeklyResetAt: dayAhead(), updatedAt: Date.now() });
  delete process.env.OPENCODEX_AGENTRADAR;
  expect(getEligibleAnthropicAccounts().sort()).toEqual([aId, bId].sort());
});

test("a rejected seven-day refusal persists the spent window, so a fresh process skips the account", async () => {
  const { aId, bId } = await seed();
  const resetSeconds = Math.ceil(dayAhead() / 1000);
  expect(recordAnthropicAccountRefusal(config(), aId, 429, null, Date.now(), new Headers({
    "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected",
    "anthropic-ratelimit-unified-7d-reset": String(resetSeconds) }))).toBe(true);
  expect(getCachedProviderAccountQuota("anthropic", aId)).toMatchObject({ weeklyPercent: 100, weeklyResetAt: resetSeconds * 1000 });
  clearAnthropicAccountPoolState(); // the per-process cooldown is gone; the quota cache remains
  expect(getEligibleAnthropicAccounts()).toEqual([bId]);
});

test("AGE-8447: a pin held only by a spent weekly window names the limit and its reset, still as a 401", async () => {
  const { aId, bId } = await seed();
  const reset = Date.UTC(2026, 11, 21, 11, 0, 0);
  const now = reset - 86_400_000;
  setCachedProviderAccountQuotaForTests("anthropic", aId, { weeklyPercent: 100, weeklyResetAt: reset, updatedAt: now });
  setCachedProviderAccountQuotaForTests("anthropic", bId, { weeklyPercent: 20, weeklyResetAt: reset, updatedAt: now });
  const text = "The Claude account this step is pinned to has used its weekly limit; it resets at 2026-12-21 11:00 UTC. Nothing was sent. Now: wait for the reset, or ask the human who manages your company's AI order to pin you to another account.";
  const refusal = anthropicPinnedRefusal(aId, now);
  expect(refusal).toBeInstanceOf(AgentRadarPinnedWeeklySpentError);
  expect(refusal).toBeInstanceOf(OAuthLoginRequiredError);
  expect(publicOAuthErrorPresentation(refusal)).toBe("pinned_limit");
  expect(publicOAuthAuthenticationErrorMessage(refusal)).toBe(text);
  // The Messages surface keeps the per-refusal text, the 401 and the authentication_error type.
  const local = markProxyError(formatErrorResponse(401, "authentication_error", publicOAuthAuthenticationErrorMessage(refusal)), publicOAuthErrorPresentation(refusal));
  const out = await normalizeMessagesProxyRefusal(new Request("http://127.0.0.1/v1/messages", { method: "POST" }), local);
  expect(out.status).toBe(401);
  expect(out.headers.get("retry-after")).toBeNull();
  expect((await out.json() as { error: { type: string; message: string } }).error).toMatchObject({ type: "authentication_error", message: text });
  // Any other cause keeps the sign-in refusal: an account with room, a missing account, ordinary installs.
  for (const other of [anthropicPinnedRefusal(bId, now), anthropicPinnedRefusal("missing", now)]) {
    expect(other).not.toBeInstanceOf(AgentRadarPinnedWeeklySpentError);
    expect(publicOAuthErrorPresentation(other)).toBe("oauth_login");
  }
  delete process.env.OPENCODEX_AGENTRADAR;
  expect(anthropicPinnedRefusal(aId, now)).not.toBeInstanceOf(AgentRadarPinnedWeeklySpentError);
});
