// AGE-1958 (Lobster 12-08): #15's replay-identity cases, carried to main before the 2.100 canary. On main the identity is added by
// withClaudeIdentity on the hosted exact-source path of buildAnthropicMessagesPassthroughRequest (OAuth only); this pins it.
import { describe, expect, test } from "bun:test";
import { buildAnthropicMessagesPassthroughRequest } from "../../../src/adapters/anthropic/passthrough";
import { CLAUDE_CODE_SYSTEM_INSTRUCTION } from "../../../src/oauth/anthropic";
import type { OcxProviderConfig } from "../../../src/types";

const IDENTITY = { type: "text", text: CLAUDE_CODE_SYSTEM_INSTRUCTION };
const messages = [{ role: "user", content: "Reply with the word ok." }];

function replay(system: unknown, authMode: "oauth" | "key" = "oauth") {
  const provider = {
    adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode, apiKey: "fixture-token",
  } as OcxProviderConfig;
  const body = { model: "claude-opus-4-1", max_tokens: 16, ...(system === undefined ? {} : { system }), messages };
  const request = buildAnthropicMessagesPassthroughRequest(provider, "claude-opus-4-1", body, undefined, {
    exactSource: true, providerAccountUuid: "00000000-0000-4000-8000-000000000001",
  });
  expect(request.url).toBe("https://api.anthropic.com/v1/messages");
  expect(request.wireBody.messages).toEqual(messages);
  return request.wireBody;
}

describe("hosted exact-source replay carries the Claude identity block on OAuth (#15 on main)", () => {
  test("a Hermes-style string system gets the identity block first", () => {
    expect(replay("You are Hermes Agent.").system).toEqual([IDENTITY, { type: "text", text: "You are Hermes Agent." }]);
  });

  test("an array system keeps its blocks, cache marker included, after the identity block", () => {
    const block = { type: "text", text: "You are Hermes Agent.", cache_control: { type: "ephemeral" } };
    expect(replay([block]).system).toEqual([IDENTITY, block]);
  });

  test("no system becomes the identity block alone", () => {
    expect(replay(undefined).system).toEqual([IDENTITY]);
  });

  test("an already-identified Claude Code or Agent SDK system is not doubled", () => {
    const cc = [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.280" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
      { type: "text", text: "project rules" },
    ];
    expect(replay(cc).system).toEqual(cc);
    const sdk = [IDENTITY, { type: "text", text: "rules" }];
    expect(replay(sdk).system).toEqual(sdk);
  });

  test("an API-key replay keeps its system byte for byte", () => {
    expect(replay("You are Hermes Agent.", "key").system).toBe("You are Hermes Agent.");
  });
});
