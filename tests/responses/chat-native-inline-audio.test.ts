import { describe, expect, test } from "bun:test";
import { ChatCompletionsRequestError, chatCompletionsToResponsesBody } from "../../src/chat/inbound";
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
