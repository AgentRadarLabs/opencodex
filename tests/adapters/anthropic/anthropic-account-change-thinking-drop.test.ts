/**
 * End to end on the Responses -> Anthropic adapter lane: the route binding decides, from the
 * conversation's last served identity, whether earlier signed and redacted thinking blocks are
 * replayed. The same OAuth account slot keeps them (a new credential generation of that slot
 * included); another account slot drops them. Nothing here hand-sets the strip flag.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnthropicAdapter as createAnthropicAdapterProduction } from "../../../src/adapters/anthropic";
import { parseRequest } from "../../../src/responses/parser";
import { encodeReasoningEnvelope } from "../../../src/responses/reasoning-envelope";
import {
  clearReasoningReplayCacheForTests,
  commitReasoningReplayServingIdentity,
} from "../../../src/responses/reasoning-replay-cache";
import { resetThoughtSignatureReplayForTests } from "../../../src/responses/thought-signature-replay";
import { bindRouteReasoningReplayScope } from "../../../src/server/responses/core-replay";
import type { OcxParsedRequest, OcxProviderConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { withTestTranslatorBudget } from "../../helpers/translator-budget";

const createAnthropicAdapter = (...args: Parameters<typeof createAnthropicAdapterProduction>) =>
  withTestTranslatorBudget(createAnthropicAdapterProduction(...args));

const provider: OcxProviderConfig = {
  adapter: "anthropic",
  baseUrl: "https://anthropic-compatible.example",
  authMode: "oauth",
  apiKey: "fixture-token",
};

const SIGNATURE = "AccountChangeSignature1234567890==";
const REDACTED = "ACCOUNT-CHANGE-REDACTED-DATA";

let previousHome: string | undefined;
let testDir = "";

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-account-change-thinking-"));
  process.env.OPENCODEX_HOME = testDir;
  resetThoughtSignatureReplayForTests();
  clearReasoningReplayCacheForTests();
});

afterEach(() => {
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(testDir);
});

function turn(threadId: string, withSignedHistory: boolean): OcxParsedRequest {
  const input: unknown[] = [];
  if (withSignedHistory) {
    input.push({
      type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "chain" }],
      encrypted_content: encodeReasoningEnvelope({ sig: SIGNATURE, red: [REDACTED] }),
    });
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] });
  }
  input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] });
  const parsed = parseRequest({ model: "anthropic/claude-x", input });
  parsed._reasoningReplayScope = { clientThreadId: threadId };
  return parsed;
}

function bind(parsed: OcxParsedRequest, accountId: string, generation: string): void {
  bindRouteReasoningReplayScope({
    parsed,
    providerName: "anthropic",
    provider,
    adapterName: "anthropic",
    oauthCredentialSnapshot: { accountId, generation },
  });
}

/** Turn 1: account `accountId` serves the conversation and the identity is committed. */
function serveFirstTurn(threadId: string, accountId: string, generation: string): void {
  const first = turn(threadId, false);
  bind(first, accountId, generation);
  expect(first._stripReasoningEncryptedContent).not.toBe(true);
  commitReasoningReplayServingIdentity(first._reasoningReplayScope);
}

async function wireBody(parsed: OcxParsedRequest): Promise<string> {
  const request = await createAnthropicAdapter(provider).buildRequest(parsed) as { body: string };
  return request.body;
}

describe("anthropic adapter lane: thinking blocks across an account change", () => {
  test("keeps signed and redacted thinking when the same Anthropic account serves the next turn", async () => {
    serveFirstTurn("thread-same-account", "slot-a", "generation-1");
    const second = turn("thread-same-account", true);
    bind(second, "slot-a", "generation-1");

    expect(second._stripReasoningEncryptedContent).not.toBe(true);
    const body = await wireBody(second);
    expect(body).toContain(SIGNATURE);
    expect(body).toContain(REDACTED);
    expect(body).toContain("redacted_thinking");
    expect(body).toContain("answer");
    expect(body).toContain("next");
  });

  test("drops signed and redacted thinking when the next turn is served by another Anthropic account", async () => {
    serveFirstTurn("thread-other-account", "slot-a", "generation-1");
    const second = turn("thread-other-account", true);
    bind(second, "slot-b", "generation-1");

    expect(second._stripReasoningEncryptedContent).toBe(true);
    const body = await wireBody(second);
    expect(body).not.toContain(SIGNATURE);
    expect(body).not.toContain(REDACTED);
    expect(body).not.toContain("redacted_thinking");
    expect(body).toContain("answer");
    expect(body).toContain("next");
  });

  test("a new credential generation of the same account is not an account change", async () => {
    serveFirstTurn("thread-new-generation", "slot-a", "generation-1");
    const second = turn("thread-new-generation", true);
    bind(second, "slot-a", "generation-2");

    expect(second._stripReasoningEncryptedContent).not.toBe(true);
    const body = await wireBody(second);
    expect(body).toContain(SIGNATURE);
    expect(body).toContain(REDACTED);
    expect(body).toContain("redacted_thinking");
    expect(body).toContain("answer");
    expect(body).toContain("next");
  });
});
