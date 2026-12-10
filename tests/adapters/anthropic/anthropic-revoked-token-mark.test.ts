/**
 * AGE-7221: Anthropic answers a revoked OAuth access token with one exact 401 envelope. The matcher must accept only that
 * whole envelope, and the mark must take the account out of every pool pick without moving the request to another account.
 *
 * The envelope is the recorded sample on disk. Every negative case below is derived from that sample by changing ONE field.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAnthropicAccountPoolState, getEligibleAnthropicAccounts, markAnthropicAccountRevoked } from "../../../src/oauth/anthropic-routing";
import { credentialGeneration, getAccountCredential, getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { isAnthropicOAuthTokenRevoked } from "../../../src/server/responses/anthropic-source-replay";
import { removeTreeWithRetry } from "../../helpers/remove-tree";

const FIXTURE = join(import.meta.dir, "../../../fixtures/external/anthropic/oauth-token-revoked-401.json");
const recorded = readFileSync(FIXTURE, "utf8");

const previousHome = process.env.OPENCODEX_HOME;
let testHome = "";

/** The recorded sample, parsed, with one change applied; returned as the body text. */
function derived(change: (sample: any) => void): string {
  const sample = JSON.parse(recorded);
  change(sample);
  return JSON.stringify(sample);
}

function reply(body: string, status = 401): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-revoked-token-"));
  process.env.OPENCODEX_HOME = testHome;
  clearAnthropicAccountPoolState();
});

afterEach(() => {
  clearAnthropicAccountPoolState();
  removeTreeWithRetry(testHome);
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
});

test("the recorded revoked-token body at 401 matches", async () => {
  expect(await isAnthropicOAuthTokenRevoked(reply(recorded))).toBe(true);
});

test("the same recorded body at 403 or 400 does not match", async () => {
  expect(await isAnthropicOAuthTokenRevoked(reply(recorded, 403))).toBe(false);
  expect(await isAnthropicOAuthTokenRevoked(reply(recorded, 400))).toBe(false);
});

test("a body that differs from the recorded envelope in one field does not match", async () => {
  // Each case is the recorded sample with ONE field changed.
  const cases: Record<string, string> = {
    "message differs": derived(sample => { sample.error.message = "OAuth access token has expired."; }),
    "error.type differs": derived(sample => { sample.error.type = "permission_error"; }),
    "error.code is set": derived(sample => { sample.error.code = "token_revoked"; }),
    "top-level type is not error": derived(sample => { sample.type = "message"; }),
    "not JSON": recorded.slice(0, recorded.length - 3),
  };
  for (const [name, body] of Object.entries(cases)) {
    expect([name, await isAnthropicOAuthTokenRevoked(reply(body))]).toEqual([name, false]);
  }
});

test("matching leaves the response body readable for the caller", async () => {
  const response = reply(recorded);
  expect(await isAnthropicOAuthTokenRevoked(response)).toBe(true);
  expect(await response.text()).toBe(recorded);
});

test("markAnthropicAccountRevoked takes only the rejected account out of the pool", async () => {
  for (let index = 0; index < 2; index += 1) {
    await saveCredential("anthropic", {
      access: `anthropic-access-${index}`,
      refresh: `anthropic-refresh-${index}`,
      expires: Date.now() + 3_600_000,
      accountId: `anthropic-account-${index}`,
    } as never, { addAccount: true });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  expect(getEligibleAnthropicAccounts()).toEqual(ids);

  const generation = credentialGeneration(getAccountCredential("anthropic", ids[0]!)!);
  await markAnthropicAccountRevoked({ accountId: ids[0]!, generation });

  const accounts = getAccountSet("anthropic")!.accounts;
  expect(accounts.find(account => account.id === ids[0])?.needsReauth).toBe(true);
  expect(accounts.find(account => account.id === ids[1])?.needsReauth).not.toBe(true);
  expect(getEligibleAnthropicAccounts()).toEqual([ids[1]!]);
});

test("markAnthropicAccountRevoked ignores a stale generation", async () => {
  await saveCredential("anthropic", {
    access: "anthropic-access-0",
    refresh: "anthropic-refresh-0",
    expires: Date.now() + 3_600_000,
    accountId: "anthropic-account-0",
  } as never, { addAccount: true });
  const id = getAccountSet("anthropic")!.accounts[0]!.id;
  await markAnthropicAccountRevoked({ accountId: id, generation: "not-the-current-generation" });
  expect(getEligibleAnthropicAccounts()).toEqual([id]);
});
