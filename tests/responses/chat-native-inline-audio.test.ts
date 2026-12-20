import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatCompletionsRequestError, chatCompletionsToResponsesBody } from "../../src/chat/inbound";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { redirectCanonicalCodexTo } from "../helpers/pool-retry-harness";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { nativeRouteAcceptsInlineAudio } from "../../src/server/native-inline-audio";

// AGE-8509: a native ChatGPT Codex route takes inline Chat audio only when the model's pinned roster row lists audio.
const codex = { adapter: "openai-responses", authMode: "forward", baseUrl: CODEX_FORWARD_BASE_URL } as const;
const route = (modelId: string, extra: Record<string, unknown> = {}) => ({ provider: codex, modelId, routeKind: "direct", ...extra });
const audioChat = {
  model: "gpt-6.3-astra",
  messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "input_audio", input_audio: { data: "YWJj", format: "wav" } }] }],
};

describe("inline Chat audio on a native Codex route", () => {
  test("a model whose roster row lists audio takes it; one without audio does not", () => {
    expect(nativeRouteAcceptsInlineAudio(route("gpt-6.3-astra"))).toBe(true);
    expect(nativeRouteAcceptsInlineAudio(route("gpt-6.2-astra"))).toBe(false);
    expect(nativeRouteAcceptsInlineAudio(route("not-a-roster-model"))).toBe(false);
  });

  test("a combo, a policy route, another provider or no route keeps the refusal", () => {
    expect(nativeRouteAcceptsInlineAudio(route("gpt-6.3-astra", { combo: { comboId: "c" } }))).toBe(false);
    expect(nativeRouteAcceptsInlineAudio(route("gpt-6.3-astra", { routeKind: "policy" }))).toBe(false);
    expect(nativeRouteAcceptsInlineAudio({ ...route("gpt-6.3-astra"), provider: { ...codex, baseUrl: "https://example.invalid/v1" } })).toBe(false);
    expect(nativeRouteAcceptsInlineAudio({ ...route("gpt-6.3-astra"), provider: { ...codex, authMode: "key" } })).toBe(false);
    expect(nativeRouteAcceptsInlineAudio(null)).toBe(false);
  });

  test("allowed, the audio becomes the Responses input_audio part; not allowed, the request is refused as before", () => {
    const body = chatCompletionsToResponsesBody(audioChat, { allowInlineAudio: true }) as { input: Array<{ content?: unknown[] }> };
    const parts = body.input.flatMap((item) => item.content ?? []);
    expect(parts).toContainEqual({ type: "input_audio", audio_url: "data:audio/wav;base64,YWJj" });
    expect(() => chatCompletionsToResponsesBody(audioChat)).toThrow(ChatCompletionsRequestError);
    expect(() => chatCompletionsToResponsesBody(audioChat)).toThrow("OpenCodex cannot translate audio input on this route.");
  });
});

describe("POST /v1/chat/completions with inline audio on the native Codex route", () => {
  const inspectNativeCodexOwnership = ownedServiceHomeInspection("chat native inline audio test");
  const originalFetch = globalThis.fetch;
  let testDir = "";
  let previousHome: string | undefined;
  let isolated: IsolatedCodexHome | null = null;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    isolated = installIsolatedCodexHome("ocx-chat-audio-test-");
    testDir = mkdtempSync(join(tmpdir(), "ocx-chat-audio-test-"));
    process.env.OPENCODEX_HOME = testDir;
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    globalThis.fetch = originalFetch;
    isolated?.restore();
    isolated = null;
    if (testDir) await removeTreeWithRetry(testDir);
  });

  test("gpt-6.3-astra sends the audio upstream as an input_audio part; gpt-6.2-astra is refused and nothing is sent", async () => {
    const sent: unknown[] = [];
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        sent.push(await req.json());
        return Response.json({
          id: "resp_audio_test", object: "response", status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "a tone" }] }],
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    redirectCanonicalCodexTo(upstream.url.toString());
    const redirectedFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://chatgpt.com" && url.pathname === "/backend-api/wham/usage") {
        return Promise.resolve(Response.json({ rate_limit: { primary_window: { used_percent: 10 } } }));
      }
      return redirectedFetch(input, init);
    }) as typeof fetch;

    let server: ReturnType<typeof startServer> | undefined;
    try {
      saveConfig({
        port: 0,
        defaultProvider: "openai",
        activeCodexAccountId: "audio-account",
        codexAccounts: [{ id: "audio-account", email: "audio-account@example.test", chatgptAccountId: "audio-account-uuid", isMain: false }],
        providers: { openai: { adapter: "openai-responses", baseUrl: CODEX_FORWARD_BASE_URL, authMode: "forward", codexAccountMode: "pool" } },
      } as OcxConfig);
      saveCodexAccountCredential("audio-account", {
        accessToken: "audio-account-token", refreshToken: "audio-account-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "audio-account-uuid",
      });
      server = startServer(0, { inspectNativeCodexOwnership });
      const post = (model: string) => fetch(new URL("/v1/chat/completions", server!.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer proxy-client-token" },
        body: JSON.stringify({ ...audioChat, model, stream: false }),
      });

      const allowed = await post("gpt-6.3-astra");
      expect(allowed.status).toBe(200);
      expect(sent).toHaveLength(1);
      const parts = (sent[0] as { input: Array<{ content?: unknown[] }> }).input.flatMap((item) => item.content ?? []);
      expect(parts).toContainEqual({ type: "input_audio", audio_url: "data:audio/wav;base64,YWJj" });

      const refused = await post("gpt-6.2-astra");
      expect(refused.status).toBe(400);
      expect(JSON.stringify(await refused.json())).toContain("OpenCodex cannot translate audio input on this route.");
      expect(sent).toHaveLength(1);
    } finally {
      if (server) await server.stop(true);
      upstream.stop(true);
      globalThis.fetch = originalFetch;
    }
  });
});
