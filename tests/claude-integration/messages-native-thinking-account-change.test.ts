/**
 * AgentRadar hosted native Messages lane: a signed thinking block is bound to the Anthropic
 * account that minted it. The client re-sends every earlier assistant turn, so when the next
 * turn is served on another account the gateway leaves out the blocks it saw the first account
 * mint (they would be answered 400 there) and keeps everything else. On the same account the
 * body goes out exactly as the caller sent it. Every turn is one upstream request.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAnthropicThinkingMintsForTests } from "../../src/adapters/anthropic/thinking-mint-owner";
import { saveConfig } from "../../src/config";
import { clearAnthropicAccountPoolState, forgetAnthropicFailoverQuorum } from "../../src/oauth/anthropic-routing";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const THINK_SIG = (signature: string) => [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"claude-opus-5","content":[],"stop_reason":null,"usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}\n\n',
  `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"${signature}"}}\n\n`,
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"answer"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");
const jsonResult = (signature: string) => JSON.stringify({
  id: "msg_j", type: "message", role: "assistant", model: "claude-opus-5",
  content: [{ type: "thinking", thinking: "pondering", signature }, { type: "text", text: "answer" }],
  stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 2, output_tokens: 1 },
});

const assistantTurn = (signature: string, text: string) => ({
  role: "assistant",
  content: [{ type: "thinking", thinking: "pondering", signature }, { type: "text", text }],
});
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const SOURCE = {
  max_tokens: 2048,
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
  thinking: { type: "adaptive" },
  metadata: { user_id: "fixture-user" },
};

let home = "";
let sent: Array<{ headers: Headers; body: Record<string, any> }> = [];
let signature = "SIG-A-ONE";
let previousHome: string | undefined;
let previousHosted: string | undefined;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousHosted = process.env.OPENCODEX_AGENTRADAR;
  home = mkdtempSync(join(tmpdir(), "ocx-thinking-account-"));
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_AGENTRADAR = "1";
  sent = [];
  signature = "SIG-A-ONE";
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearAnthropicThinkingMintsForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearAnthropicThinkingMintsForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousHosted === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = previousHosted;
  removeTreeWithRetry(home);
});

function config(): OcxConfig {
  const fetch = (async (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    sent.push({ headers: new Headers(init?.headers), body });
    return body.stream === true
      ? new Response(THINK_SIG(signature), { headers: { "content-type": "text/event-stream" } })
      : new Response(jsonResult(signature), { headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const provider = {
    adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth", models: ["claude-opus-5"], fetch,
  } as OcxProviderConfig;
  const result = { port: 0, defaultProvider: "anthropic", providers: { anthropic: provider } } as OcxConfig;
  saveConfig(result);
  return result;
}

async function seedTwo(): Promise<{ a: string; b: string }> {
  for (const index of [0, 1]) {
    await saveCredential("anthropic", {
      access: `fixture-access-${index}`, refresh: `fixture-refresh-${index}`, expires: Date.now() + 3_600_000,
      accountId: `fixture-account-${index}`, source: "oauth",
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[1]!);
  forgetAnthropicFailoverQuorum();
  return { a: ids[0]!, b: ids[1]! };
}

/** One turn through the real handler, served on the pinned account slot. */
async function turn(cfg: OcxConfig, messages: unknown[], slot: string, stream: boolean): Promise<string> {
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-api-key": "fixture-admission",
      "x-agentradar-account-provider": "claude", "x-agentradar-account-id": slot,
    },
    body: JSON.stringify({ ...SOURCE, model: "anthropic/claude-opus-5", stream, messages }),
  }), cfg, logCtx);
  expect(response.status).toBe(200);
  return await response.text();
}

for (const stream of [true, false]) {
  describe(`hosted native lane, stream=${stream}`, () => {
    test("a thinking block account A minted is left out when the next turn is served on B", async () => {
      const ids = await seedTwo();
      const cfg = config();
      await turn(cfg, [user("first question")], ids.a, stream);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.headers.get("authorization")).toBe("Bearer fixture-access-0");

      const second = [user("first question"), assistantTurn("SIG-A-ONE", "first answer"), user("second question")];
      signature = "SIG-B-TWO";
      await turn(cfg, second, ids.b, stream);

      // Exactly one upstream request per turn: no retry, no second account call.
      expect(sent).toHaveLength(2);
      expect(sent[1]!.headers.get("authorization")).toBe("Bearer fixture-access-1");
      expect(JSON.stringify(sent[1]!.body)).not.toContain("SIG-A-ONE");
      expect(sent[1]!.body.messages).toEqual([
        user("first question"),
        { role: "assistant", content: [{ type: "text", text: "first answer" }] },
        user("second question"),
      ]);
      // The rest of the body is the caller's.
      expect(sent[1]!.body).toEqual({ ...SOURCE, model: "claude-opus-5", stream, messages: sent[1]!.body.messages });
    });

    test("on the same account the block is kept and the body is exactly the caller's", async () => {
      const ids = await seedTwo();
      const cfg = config();
      await turn(cfg, [user("first question")], ids.a, stream);

      const second = [user("first question"), assistantTurn("SIG-A-ONE", "first answer"), user("second question")];
      await turn(cfg, second, ids.a, stream);

      expect(sent).toHaveLength(2);
      expect(sent[1]!.headers.get("authorization")).toBe("Bearer fixture-access-0");
      expect(sent[1]!.body).toEqual({ ...SOURCE, model: "claude-opus-5", stream, messages: second });
      expect(JSON.stringify(sent[1]!.body)).toContain("SIG-A-ONE");
    });

    test("a block of unknown origin is never dropped, and A, B, A leaves each account its own", async () => {
      const ids = await seedTwo();
      const cfg = config();
      // Turn 1 on A mints SIG-A-ONE, turn 2 on B mints SIG-B-TWO.
      await turn(cfg, [user("q1")], ids.a, stream);
      signature = "SIG-B-TWO";
      await turn(cfg, [user("q1"), assistantTurn("SIG-A-ONE", "a1"), user("q2")], ids.b, stream);

      // Turn 3 back on A: the client holds A's, B's and a block this process never saw.
      const third = [
        user("q1"), assistantTurn("SIG-A-ONE", "a1"), user("q2"),
        assistantTurn("SIG-B-TWO", "a2"), user("q3"),
        assistantTurn("SIG-UNKNOWN-THREE", "a3"), user("q4"),
      ];
      await turn(cfg, third, ids.a, stream);

      expect(sent).toHaveLength(3);
      const wire = JSON.stringify(sent[2]!.body);
      expect(wire).toContain("SIG-A-ONE");
      expect(wire).toContain("SIG-UNKNOWN-THREE");
      expect(wire).not.toContain("SIG-B-TWO");
      // The turn that only held B's block keeps its text.
      expect(sent[2]!.body.messages[3]).toEqual({ role: "assistant", content: [{ type: "text", text: "a2" }] });
      expect(sent[2]!.body.messages).toHaveLength(third.length);
    });
  });
}
