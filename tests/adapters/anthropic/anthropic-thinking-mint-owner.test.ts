/**
 * Native Messages lane: which Anthropic account minted a signed thinking block or a redacted
 * blob. Only blocks known to be minted by another account are dropped for the account a request
 * is built for; unknown blocks stay, and a body with nothing to drop is returned as is.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  anthropicThinkingMintRecorder,
  clearAnthropicThinkingMintsForTests,
  dropForeignAnthropicThinking,
  rememberAnthropicThinkingMint,
  rememberAnthropicThinkingMintsInMessage,
} from "../../../src/adapters/anthropic/thinking-mint-owner";

const A = "fixture-account-a";
const B = "fixture-account-b";
const HOUR = 60 * 60 * 1000;

const thinking = (signature: string, text = "t") => ({ type: "thinking", thinking: text, signature });
const redacted = (data: string) => ({ type: "redacted_thinking", data });

function conversation(...assistantBlocks: unknown[]) {
  return {
    model: "claude-opus-5",
    messages: [
      { role: "user", content: [{ type: "text", text: "first question" }] },
      { role: "assistant", content: [...assistantBlocks, { type: "text", text: "first answer" }] },
      { role: "user", content: [{ type: "text", text: "second question" }] },
    ],
  };
}

beforeEach(() => clearAnthropicThinkingMintsForTests());
afterEach(() => clearAnthropicThinkingMintsForTests());

describe("dropForeignAnthropicThinking", () => {
  test("a thinking block minted by A is dropped when building for B and kept for A", () => {
    const block = thinking("SIG-A-1");
    rememberAnthropicThinkingMint(block, A);
    const body = conversation(block);

    const forB = dropForeignAnthropicThinking(body, B);
    expect(forB.dropped).toBe(1);
    expect(forB.body.messages).toEqual([
      body.messages[0],
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
      body.messages[2],
    ]);
    // The caller's body is never mutated.
    expect(body.messages[1]!.content).toHaveLength(2);
    expect(JSON.stringify(body)).toContain("SIG-A-1");

    const forA = dropForeignAnthropicThinking(body, A);
    expect(forA.dropped).toBe(0);
    expect(forA.body).toBe(body);
  });

  test("a block of unknown origin is kept", () => {
    rememberAnthropicThinkingMint(thinking("SIG-A-1"), A);
    const body = conversation(thinking("SIG-UNKNOWN"));
    const result = dropForeignAnthropicThinking(body, B);
    expect(result.dropped).toBe(0);
    expect(result.body).toBe(body);
  });

  test("a redacted_thinking blob is handled the same way", () => {
    const blob = redacted("RED-A-1");
    rememberAnthropicThinkingMint(blob, A);
    const body = conversation(blob, redacted("RED-UNKNOWN"));

    const forB = dropForeignAnthropicThinking(body, B);
    expect(forB.dropped).toBe(1);
    expect((forB.body.messages as Array<{ content: unknown[] }>)[1]!.content).toEqual([
      redacted("RED-UNKNOWN"),
      { type: "text", text: "first answer" },
    ]);
    const forA = dropForeignAnthropicThinking(body, A);
    expect(forA.dropped).toBe(0);
    expect(forA.body).toBe(body);
  });

  test("an assistant turn left with no content is removed and the other turns are untouched", () => {
    const block = thinking("SIG-A-1");
    rememberAnthropicThinkingMint(block, A);
    const body = {
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: [block] },
        { role: "user", content: "q2" },
        { role: "assistant", content: [{ type: "text", text: "kept answer" }] },
        { role: "user", content: "q3" },
      ],
    };
    const result = dropForeignAnthropicThinking(body, B);
    expect(result.dropped).toBe(1);
    expect(result.body.messages).toEqual([body.messages[0], body.messages[2], body.messages[3], body.messages[4]]);
    // Untouched turns keep their identity.
    const out = result.body.messages as unknown[];
    expect(out[0]).toBe(body.messages[0]);
    expect(out[2]).toBe(body.messages[3]);
  });

  test("with nothing to drop the very same body object comes back", () => {
    const noMemory = conversation(thinking("SIG-A-1"));
    expect(dropForeignAnthropicThinking(noMemory, B).body).toBe(noMemory);
    const plain = { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] };
    expect(dropForeignAnthropicThinking(plain, A).body).toBe(plain);
    const noMessages = { model: "claude-opus-5" };
    expect(dropForeignAnthropicThinking(noMessages, A)).toEqual({ body: noMessages, dropped: 0 });
  });

  test("only assistant turns are judged; a user turn carrying the same block is left alone", () => {
    const block = thinking("SIG-A-1");
    rememberAnthropicThinkingMint(block, A);
    const body = { messages: [{ role: "user", content: [block] }] };
    expect(dropForeignAnthropicThinking(body, B).body).toBe(body);
  });

  test("a call with no owner drops nothing", () => {
    const block = thinking("SIG-A-1");
    rememberAnthropicThinkingMint(block, A);
    const body = conversation(block);
    expect(dropForeignAnthropicThinking(body, "").body).toBe(body);
  });
});

describe("anthropicThinkingMintRecorder", () => {
  test("records a thinking block from its signature_delta and a redacted_thinking block start", () => {
    const record = anthropicThinkingMintRecorder(A);
    record({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
    record({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "t" } });
    record({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-A-2" } });
    record({ type: "content_block_stop", index: 0 });
    record({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "RED-A-2" } });
    record({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });

    const body = conversation(thinking("SIG-A-2", "any text"), redacted("RED-A-2"));
    const forB = dropForeignAnthropicThinking(body, B);
    expect(forB.dropped).toBe(2);
    expect((forB.body.messages as Array<{ content: unknown[] }>)[1]!.content).toEqual([{ type: "text", text: "first answer" }]);
    expect(dropForeignAnthropicThinking(body, A).body).toBe(body);
  });

  test("a thinking block that already carries its signature at start is recorded; an empty one is not", () => {
    const record = anthropicThinkingMintRecorder(A);
    record({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "SIG-A-3" } });
    record({ type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } });
    record({ type: "content_block_delta", index: 1, delta: { type: "signature_delta" } });
    record({ type: "message_start", message: {} });
    expect(dropForeignAnthropicThinking(conversation(thinking("SIG-A-3")), B).dropped).toBe(1);
    expect(dropForeignAnthropicThinking(conversation(thinking("")), B).dropped).toBe(0);
  });
});

describe("rememberAnthropicThinkingMintsInMessage", () => {
  test("records every opaque block of a complete result and ignores the rest", () => {
    rememberAnthropicThinkingMintsInMessage({
      type: "message",
      role: "assistant",
      content: [thinking("SIG-A-4"), redacted("RED-A-4"), { type: "text", text: "answer" }, { type: "tool_use", id: "toolu_x", name: "n", input: {} }],
    }, A);
    const body = conversation(thinking("SIG-A-4"), redacted("RED-A-4"));
    expect(dropForeignAnthropicThinking(body, B).dropped).toBe(2);
    expect(dropForeignAnthropicThinking(body, A).body).toBe(body);
    // Shapes that carry no content array record nothing and do not throw.
    rememberAnthropicThinkingMintsInMessage(undefined, B);
    rememberAnthropicThinkingMintsInMessage({ content: "text" }, B);
    expect(dropForeignAnthropicThinking(body, A).body).toBe(body);
  });
});

describe("expiry and bound", () => {
  test("a mint older than 24 hours is ignored", () => {
    const block = thinking("SIG-A-5");
    const minted = 1_000_000_000_000;
    rememberAnthropicThinkingMint(block, A, minted);
    const body = conversation(block);
    expect(dropForeignAnthropicThinking(body, B, minted + 24 * HOUR - 1000).dropped).toBe(1);
    const late = dropForeignAnthropicThinking(body, B, minted + 24 * HOUR + 1000);
    expect(late.dropped).toBe(0);
    expect(late.body).toBe(body);
    // An expired entry is forgotten, so an earlier clock does not bring it back.
    expect(dropForeignAnthropicThinking(body, B, minted + HOUR).dropped).toBe(0);
  });

  test("after more than 4096 mints the oldest is forgotten and kept again", () => {
    const now = 1_000_000_000_000;
    rememberAnthropicThinkingMint(thinking("SIG-OLDEST"), A, now);
    for (let index = 0; index < 4095; index++) rememberAnthropicThinkingMint(thinking(`SIG-FILL-${index}`), A, now);
    // 4096 entries: the oldest is still known.
    expect(dropForeignAnthropicThinking(conversation(thinking("SIG-OLDEST")), B, now).dropped).toBe(1);
    rememberAnthropicThinkingMint(thinking("SIG-OVER"), A, now);
    expect(dropForeignAnthropicThinking(conversation(thinking("SIG-OLDEST")), B, now).dropped).toBe(0);
    expect(dropForeignAnthropicThinking(conversation(thinking("SIG-FILL-0")), B, now).dropped).toBe(1);
    expect(dropForeignAnthropicThinking(conversation(thinking("SIG-OVER")), B, now).dropped).toBe(1);
  });
});

describe("AGE-2440: the proxy's ocxr1 envelope never reaches Anthropic", () => {
  // A turn another AI served (12-20: a Claude chat fell back to an OpenAI model after a 429) reaches Claude Code as a
  // thinking block signed with the proxy's own `ocxr1:` envelope; Anthropic answers 400 to it on every later turn.
  const envelope = "ocxr1:" + Buffer.from(JSON.stringify({ txt: "fallback reasoning" }), "utf-8").toString("base64");

  test("an ocxr1-signed thinking block is dropped for any account, and with no account binding", () => {
    const real = thinking("SIG-A-1");
    rememberAnthropicThinkingMint(real, A);
    const body = conversation(thinking(envelope, "fallback reasoning"), real);
    for (const owner of [A, B, undefined]) {
      const { body: out, dropped } = dropForeignAnthropicThinking(body, owner);
      const assistant = (out.messages as Array<{ role: string; content: Array<{ type: string; signature?: string }> }>)[1]!;
      expect(assistant.content.some(b => b.type === "thinking" && b.signature?.startsWith("ocxr1:"))).toBe(false);
      expect(assistant.content.some(b => b.type === "text")).toBe(true);
      // The real block follows the existing account rule: kept for A, dropped for B, kept with no binding.
      expect(assistant.content.some(b => b.signature === "SIG-A-1")).toBe(owner !== B);
      expect(dropped).toBe(owner === B ? 2 : 1);
    }
  });

  test("an assistant turn holding only an ocxr1 block is removed whole", () => {
    const body = {
      model: "claude-opus-5",
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        { role: "assistant", content: [thinking(envelope)] },
        { role: "user", content: [{ type: "text", text: "next" }] },
      ],
    };
    const { body: out, dropped } = dropForeignAnthropicThinking(body, A);
    expect(dropped).toBe(1);
    expect((out.messages as unknown[]).length).toBe(2);
  });

  test("a conversation with no ocxr1 block and nothing foreign is returned as the same object (same bytes)", () => {
    const real = thinking("SIG-A-2");
    rememberAnthropicThinkingMint(real, A);
    const body = conversation(real);
    expect(dropForeignAnthropicThinking(body, A).body).toBe(body);
    expect(dropForeignAnthropicThinking(body, undefined).body).toBe(body);
  });
});

