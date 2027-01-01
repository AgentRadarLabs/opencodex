import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  INBOUND_SIZE_LOG_THRESHOLD_BYTES,
  logAnthropic429Kind,
  logOversizedInbound,
  logTranslationBufferLimit,
  logUpstreamRefusal,
  outgoingBodyBytes,
  REFUSAL_CLASS_TABLE,
  refusalEnvelopeFields,
  refusalMessageClass,
  sentRetryField,
  summarizeBetaHeader,
} from "../../src/lib/upstream-refusal-log";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import type { OcxProviderConfig } from "../../src/types";

// Provider answers copied byte for byte, never tidied:
// - Anthropic "Claude API errors" page (platform.claude.com/docs/en/api/errors), "Prefill not
//   supported" and "Error shapes" examples, read 2026-11-15 (the request id is the page's own).
// - OpenAI error-codes guide, "400 - Invalid service_tier argument", in OpenAI's standard envelope.
// - OpenCode Go 400 for `reasoning_effort: max`, recorded in devlog/_plan/260912_reasoning_metadata.
// - A staging gateway log line for an Anthropic 400, cut at 200 characters: a body that is not JSON.
const anthropicPrefill400 = `{"type":"error","error":{"type":"invalid_request_error","message":"This model does not support assistant message prefill. The conversation must end with a user message."}}`;
const anthropicNotFound404 = `{"type":"error","error":{"type":"not_found_error","message":"The requested resource could not be found."},"request_id":"req_011CSHoEeqs5C35K2UUqR7Fy"}`;
const openaiServiceTier400 = `{"error":{"message":"Invalid \`service_tier\` argument: The requested service tier is not allowed for this project.","type":"invalid_request_error","param":"service_tier","code":null}}`;
const opencodeGoEffort400 = `{"param":"reasoning.effort","type":"invalid_request_error","message":"Error from provider (Console Go): Upstream request failed: [invalid_request_error] reasoning_effort max requires an active Muse Code subscription for model muse-spark-1.3-contributor."}`;
const cutNonJson400 = `Provider error 400: {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and k`;

const PROMPT_TEXT = "DISTINCTIVE-PROMPT-TEXT-7731";
// Shaped as a test sentinel so the privacy scan knows it is fake.
const API_KEY = "sk-test-9942distinctive";

let warnings: string[];
let restore: () => void;

beforeEach(() => {
  warnings = [];
  const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  const previous = process.env.OPENCODEX_AGENTRADAR;
  process.env.OPENCODEX_AGENTRADAR = "1";
  restore = () => {
    spy.mockRestore();
    if (previous === undefined) delete process.env.OPENCODEX_AGENTRADAR;
    else process.env.OPENCODEX_AGENTRADAR = previous;
  };
});
afterEach(() => restore());

function refusalLines(): string[] {
  return warnings.filter(line => line.startsWith("[upstream-refusal]"));
}

async function waitForRefusalLine(): Promise<string> {
  for (let i = 0; i < 100 && refusalLines().length === 0; i++) await Bun.sleep(10);
  expect(refusalLines()).toHaveLength(1);
  return refusalLines()[0]!;
}

/** One model call through the same wrapper every adapter and route uses, answered by `answer`. */
async function callThroughProviderFetch(answer: () => Response, opts: { model?: string; provider?: string } = {}) {
  const requestBody = JSON.stringify({ model: "ignored", messages: [{ role: "user", content: PROMPT_TEXT }] });
  const fetcher = providerFetch(
    { fetch: async () => answer() } as unknown as OcxProviderConfig,
    undefined,
    { providerName: opts.provider ?? "test-provider", modelId: opts.model ?? "test-model" },
  );
  const response = await fetcher("https://upstream.example.test/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: requestBody,
  });
  return { response, requestBody };
}

const json = (body: string, status: number) => () =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

describe("upstream refusal log line", () => {
  test("a documented Anthropic 400 logs status, ids, type and size, and none of the message text", async () => {
    const { response, requestBody } = await callThroughProviderFetch(json(anthropicPrefill400, 400));
    const line = await waitForRefusalLine();
    expect(line).toBe(
      `[upstream-refusal] status=400 provider="test-provider" model="test-model" type="invalid_request_error"`
      + ` class="assistant_prefill" bytes=${Buffer.byteLength(requestBody)}`,
    );
    // Must-fail guard: the provider's message is free text that echoes client content.
    expect(line).not.toContain("does not support");
    expect(line).not.toContain("conversation must end");
    expect(line).not.toContain(PROMPT_TEXT);
    expect(line).not.toContain(API_KEY);
    expect(line).not.toContain("authorization");
    // The caller still gets the whole answer.
    expect(response.status).toBe(400);
    expect(await response.text()).toBe(anthropicPrefill400);
  });

  test("a recorded 400 that names a parameter logs the parameter, not the message", async () => {
    const { requestBody } = await callThroughProviderFetch(json(opencodeGoEffort400, 400));
    const line = await waitForRefusalLine();
    expect(line).toContain(" status=400 ");
    expect(line).toContain(`type="invalid_request_error"`);
    expect(line).toContain(`param="reasoning.effort"`);
    expect(line).toContain(` bytes=${Buffer.byteLength(requestBody)}`);
    // No `code` in this envelope, so none is logged.
    expect(line).not.toContain("code=");
    expect(line).not.toContain("Muse Code subscription");
    expect(line).not.toContain("Console Go");
    expect(line).not.toContain("muse-spark");
  });

  test("a documented OpenAI 400 logs the parameter it names, not the message", async () => {
    await callThroughProviderFetch(json(openaiServiceTier400, 400));
    const line = await waitForRefusalLine();
    expect(line).toContain(`type="invalid_request_error" param="service_tier"`);
    // `code` is null in this envelope, so none is logged.
    expect(line).not.toContain("code=");
    expect(line).not.toContain("not allowed for this project");
  });

  test("envelope fields with a newline, a 200-character value or a key stay on one bounded line", async () => {
    const hostile = JSON.stringify({
      error: { type: "invalid_request_error\n[upstream-refusal] status=200", code: "c".repeat(200), param: API_KEY, message: PROMPT_TEXT },
    });
    await callThroughProviderFetch(json(hostile, 400));
    const line = await waitForRefusalLine();
    // One line: no newline survives, and a forged marker can only sit inside a quoted value.
    expect(line).not.toContain("\n");
    expect(line.startsWith("[upstream-refusal] status=400 ")).toBe(true);
    for (const field of ["type", "code", "param"]) {
      const value = new RegExp(`${field}="([^"]*)"`).exec(line)?.[1];
      expect(value).toBeDefined();
      expect(value!.length).toBeLessThanOrEqual(80);
    }
    expect(line).not.toContain(API_KEY);
    expect(line).not.toContain(PROMPT_TEXT);
  });

  test("an envelope field that is not a short identifier is logged only as a hash", async () => {
    const echoed = JSON.stringify({ error: { type: "invalid_request_error", code: `${PROMPT_TEXT} please`, param: "req_011CSHoEeqs5C35K2UUqR7Fy" } });
    await callThroughProviderFetch(json(echoed, 400));
    const line = await waitForRefusalLine();
    const hash = (text: string) => `#${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
    expect(line).toContain(`type="invalid_request_error" code="${hash(`${PROMPT_TEXT} please`)}" param="${hash("req_011CSHoEeqs5C35K2UUqR7Fy")}"`);
    expect(line).not.toContain("DISTINCTIVE");
    expect(line).not.toContain("011CSHoE");
    expect(refusalEnvelopeFields(JSON.stringify({ error: { code: 400, param: "tools[3].function.name" } })))
      .toEqual({ code: "400", param: "tools[3].function.name" });
    // No message, no class.
    expect(refusalEnvelopeFields(JSON.stringify({ error: { type: "invalid_request_error", message: "" } }))).toEqual({ type: "invalid_request_error" });
    expect(refusalEnvelopeFields(JSON.stringify({ error: { type: "invalid_request_error", message: { text: PROMPT_TEXT } } }))).toEqual({ type: "invalid_request_error" });
  });

  test("a documented 404 logs its type and never the request id that the body carries", async () => {
    await callThroughProviderFetch(json(anthropicNotFound404, 404));
    const line = await waitForRefusalLine();
    expect(line).toContain(" status=404 ");
    expect(line).toContain(`type="not_found_error"`);
    expect(line).not.toContain("req_011CSHoEeqs5C35K2UUqR7Fy");
    expect(line).not.toContain("could not be found");
  });

  test("a body that is not JSON logs status, ids and size only", async () => {
    const { requestBody } = await callThroughProviderFetch(json(cutNonJson400, 400));
    const line = await waitForRefusalLine();
    expect(line).toBe(
      `[upstream-refusal] status=400 provider="test-provider" model="test-model" bytes=${Buffer.byteLength(requestBody)}`,
    );
    expect(line).not.toContain("type=");
    expect(line).not.toContain("extra usage");
  });

  test("an empty refusal body still logs the line", async () => {
    await callThroughProviderFetch(() => new Response(null, { status: 413 }));
    const line = await waitForRefusalLine();
    expect(line).toContain(" status=413 ");
    expect(line).not.toContain("type=");
  });

  test("success, rotation statuses and server errors write no refusal line", async () => {
    await callThroughProviderFetch(json(anthropicPrefill400, 200));
    await callThroughProviderFetch(json(anthropicPrefill400, 401));
    await callThroughProviderFetch(json(anthropicPrefill400, 429));
    await callThroughProviderFetch(json(anthropicPrefill400, 503));
    await Bun.sleep(50);
    expect(refusalLines()).toEqual([]);
  });

  test("provider and model ids are redacted, bounded to 80 characters and cannot break the line", async () => {
    await callThroughProviderFetch(json(anthropicPrefill400, 400), {
      provider: `provider\nforged-line`,
      model: `${"m".repeat(200)}\n[upstream-refusal] status=200`,
    });
    const line = await waitForRefusalLine();
    expect(line).not.toContain("\n");
    expect(line.match(/\[upstream-refusal\]/g)).toHaveLength(1);
    const model = /model="([^"]*)"/.exec(line)?.[1] ?? "";
    expect(model.length).toBeLessThanOrEqual(80);
  });

  test("an unnamed provider and model log as dashes", async () => {
    const fetcher = providerFetch({ fetch: async () => json(anthropicPrefill400, 400)() } as unknown as OcxProviderConfig);
    await fetcher("https://upstream.example.test/v1/messages", { method: "POST", body: "{}" });
    const line = await waitForRefusalLine();
    expect(line).toContain(`provider="-" model="-"`);
  });
});

test("is silent unless the AgentRadar mode is on", async () => {
  delete process.env.OPENCODEX_AGENTRADAR;
  await callThroughProviderFetch(json(anthropicPrefill400, 400));
  logTranslationBufferLimit("request", { model: "m", limit: 1 });
  logOversizedInbound("/v1/messages", INBOUND_SIZE_LOG_THRESHOLD_BYTES + 1);
  await Bun.sleep(50);
  expect(warnings).toEqual([]);
});

// Anthropic's published wording for each row of the class table, as the API sends it (docs "Claude API
// errors" and the Messages error pages), with the request-specific values of a real answer. The repo has no
// tests/fixtures/external folder, so these are inline samples, not recorded captures; the toolu_ id is the docs' own.
// The last two rows are read from recorded answers in tests/fixtures (the message field only; "#" lines are notes).
function recordedMessage(file: string): string {
  const body = readFileSync(new URL(`../fixtures/${file}`, import.meta.url), "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n");
  const found = /"message":"((?:[^"\\]|\\.)*)/.exec(body);
  if (!found) throw new Error(`no message in ${file}`);
  return JSON.parse(`"${found[1]}"`);
}
const anthropicClassSamples: ReadonlyArray<readonly [word: string, message: string]> = [
  ["prompt_too_long", "prompt is too long: 210000 tokens > 200000 maximum"],
  ["context_window_exceeded", "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again"],
  ["max_tokens_over_limit", "max_tokens: 200000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-20250514"],
  ["thinking_signature_invalid", "messages.1.content.0: Invalid `signature` in `thinking` block"],
  ["thinking_block_order", "messages.3.content.0.type: Expected `thinking` or `redacted_thinking`, but found `text`. When `thinking` is enabled, a final `assistant` message must start with a thinking block (preceeding the lastmost set of `tool_use` and `tool_result` blocks)."],
  ["tool_use_without_result", "messages.5: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01A09q90qw90lq917835lq9. Each `tool_use` block must have a corresponding `tool_result` block in the next message."],
  ["tool_result_without_use", "messages.2.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01A09q90qw90lq917835lq9. Each `tool_result` block must have a corresponding `tool_use` block in the previous message."],
  ["too_many_images", "Too many images in request: 120 > 100"],
  ["image_too_large", "messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes"],
  ["assistant_prefill", "This model does not support assistant message prefill. The conversation must end with a user message."],
  ["invalid_beta", "Unexpected value(s) `fake-beta-2099-01-01` for the `anthropic-beta` header. Please consult our documentation at docs.anthropic.com or try again without the header."],
  ["request_too_large", "Request exceeds the maximum allowed number of bytes."],
  ["unsupported_content_type", "messages.0.content.0.image.source.base64.media_type: Input should be 'image/jpeg', 'image/png', 'image/gif' or 'image/webp'"],
  ["third_party_extra_usage", recordedMessage("anthropic-extra-usage-thirdparty-400.txt")],
  ["identity_verification", recordedMessage("anthropic-identity-verification-400.txt")],
];
const envelopeOf = (message: string) => JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });

describe("refusal error class", () => {
  test("every row of the table has a sample and every sample lands on its own class", () => {
    expect(anthropicClassSamples.map(([word]) => word)).toEqual(REFUSAL_CLASS_TABLE.map(([word]) => word));
    for (const [word, message] of anthropicClassSamples) expect(refusalMessageClass(message)).toBe(word);
  });

  test("each class reaches the log line through the provider fetch, with the message left out", async () => {
    for (const [word, message] of anthropicClassSamples) {
      warnings.length = 0;
      await callThroughProviderFetch(json(envelopeOf(message), 400));
      const line = await waitForRefusalLine();
      expect(line).toContain(` class="${word}" bytes=`);
      expect(line).not.toContain("toolu_");
      expect(line).not.toContain("claude-sonnet-4");
      expect(line).not.toContain("fake-beta");
    }
  });

  test("an unrecognized message is class other", async () => {
    expect(refusalMessageClass("Something nobody has seen before")).toBe("other");
    expect(refusalMessageClass("")).toBe("other");
    await callThroughProviderFetch(json(envelopeOf("Something nobody has seen before"), 400));
    expect(await waitForRefusalLine()).toContain(` type="invalid_request_error" class="other" bytes=`);
  });

  test("a pattern matches only at the start of the message, not inside echoed text", () => {
    expect(refusalMessageClass("The user wrote: prompt is too long")).toBe("other");
    expect(refusalMessageClass(`${"x".repeat(500)} prompt is too long`)).toBe("other");
    expect(refusalMessageClass("Invalid tool name: 'prompt is too long'")).toBe("other");
  });

  test("a message that echoes request text and a key never reaches the line", async () => {
    // A real class prefix with echoed content after it, an unclassified echo, and a key-bearing echo.
    const echoes = [
      `prompt is too long: ${PROMPT_TEXT} ${API_KEY}`,
      `messages.0.content.0.text: ${PROMPT_TEXT} Bearer ${API_KEY}`,
      `Unexpected value(s) \`${API_KEY}\` for the \`anthropic-beta\` header.`,
    ];
    for (const message of echoes) {
      warnings.length = 0;
      await callThroughProviderFetch(json(envelopeOf(message), 400));
      const line = await waitForRefusalLine();
      expect(line).not.toContain("DISTINCTIVE");
      expect(line).not.toContain("9942distinctive");
      expect(line).not.toContain("Bearer");
      expect(line).not.toContain("tokens");
      expect(line).toMatch(/ class="[a-z_]+" bytes=\d+$/);
    }
    expect(warnings.join("\n")).not.toContain(API_KEY);
  });

  test("a malicious or huge message is bounded and never throws", () => {
    expect(refusalMessageClass(`${"a".repeat(1_000_000)}: prompt is too long`)).toBe("other");
    expect(refusalMessageClass(`${"a".repeat(80)}: ${"\n".repeat(100_000)}`)).toBe("other");
  });
});

describe("anthropic-beta names on the refusal line", () => {
  const callWithBeta = async (beta: string | undefined) => {
    const fetcher = providerFetch(
      { fetch: async () => json(anthropicPrefill400, 400)() } as unknown as OcxProviderConfig,
      undefined,
      { providerName: "test-provider", modelId: "test-model" },
    );
    await fetcher("https://upstream.example.test/v1/messages", {
      method: "POST",
      headers: beta === undefined ? {} : { "anthropic-beta": beta },
      body: "{}",
    });
    return waitForRefusalLine();
  };

  test("recognized names are listed sorted, unknown ones are only counted", async () => {
    const line = await callWithBeta(`prompt-caching-scope-2026-01-05, interleaved-thinking-2025-05-14, tenant-acme-${API_KEY}, INTERLEAVED-THINKING-2025-05-14`);
    expect(line).toContain(` betas="interleaved-thinking-2025-05-14,prompt-caching-scope-2026-01-05" betasOther=1 bytes=2`);
    expect(line).not.toContain("acme");
    expect(line).not.toContain(API_KEY);
  });

  test("no header, or only unknown names, leaves the names out", async () => {
    expect(await callWithBeta(undefined)).not.toContain("betas");
    warnings.length = 0;
    const line = await callWithBeta("made-up-beta");
    expect(line).not.toContain(" betas=");
    expect(line).toContain(" betasOther=1 ");
    expect(line).not.toContain("made-up");
  });

  test("a header over 2048 characters counts as one unnamed value", () => {
    expect(summarizeBetaHeader(`interleaved-thinking-2025-05-14,${"b".repeat(3000)}`)).toEqual({ names: [], other: 1 });
    expect(summarizeBetaHeader(null)).toEqual({ names: [], other: 0 });
    expect(summarizeBetaHeader(" , ,")).toEqual({ names: [], other: 0 });
  });

  test("a Request input carries its header too", async () => {
    const fetcher = providerFetch(
      { fetch: async () => json(anthropicPrefill400, 400)() } as unknown as OcxProviderConfig,
      undefined,
      { providerName: "test-provider", modelId: "test-model" },
    );
    await fetcher(new Request("https://upstream.example.test/v1/messages", { method: "POST", headers: { "anthropic-beta": "interleaved-thinking-2025-05-14" }, body: "{}" }));
    expect(await waitForRefusalLine()).toContain(` betas="interleaved-thinking-2025-05-14" `);
  });
});

describe("envelope parsing", () => {
  test("reads only type, code and param from the error object", () => {
    expect(refusalEnvelopeFields(anthropicPrefill400)).toEqual({ type: "invalid_request_error", class: "assistant_prefill" });
    // A flat envelope: the fields sit at the top level, with no `error` object.
    expect(refusalEnvelopeFields(opencodeGoEffort400)).toEqual({ type: "invalid_request_error", param: "reasoning.effort", class: "other" });
    expect(refusalEnvelopeFields(cutNonJson400)).toEqual({});
    expect(refusalEnvelopeFields("")).toEqual({});
    expect(refusalEnvelopeFields("null")).toEqual({});
    expect(refusalEnvelopeFields(`[]`)).toEqual({});
  });

  test("measures string, binary and blob bodies and leaves streams unmeasured", () => {
    expect(outgoingBodyBytes("héllo")).toBe(6);
    expect(outgoingBodyBytes(new Uint8Array(7))).toBe(7);
    expect(outgoingBodyBytes(new ArrayBuffer(9))).toBe(9);
    expect(outgoingBodyBytes(new Blob(["abcd"]))).toBe(4);
    expect(outgoingBodyBytes(new ReadableStream())).toBeUndefined();
    expect(outgoingBodyBytes(undefined)).toBeUndefined();
  });

  test("the line writer never prints an envelope field that was not given", () => {
    logUpstreamRefusal({ status: 400, provider: "p", model: "m" });
    expect(refusalLines()).toEqual([`[upstream-refusal] status=400 provider="p" model="m" bytes=-`]);
  });
});

describe("the fork's own size refusals", () => {
  test("a translation buffer refusal logs its size and cap, with no text", () => {
    logTranslationBufferLimit("request", { model: "test-model", bytes: 40_000_000, limit: 33_554_432 });
    expect(refusalLines()).toEqual([
      `[upstream-refusal] status=413 provider="-" model="test-model" code="translation_buffer_limit"`
      + ` where=request bytes=40000000 limit=33554432`,
    ]);
  });

  test("a translation buffer refusal without a known size logs a dash", () => {
    logTranslationBufferLimit("response", { model: "test-model", limit: 33_554_432 });
    expect(refusalLines()[0]).toContain(" where=response bytes=- limit=33554432");
  });

  test("an inbound request over 5 MB is logged with its path and size, a smaller one is not", () => {
    logOversizedInbound("/v1/messages", INBOUND_SIZE_LOG_THRESHOLD_BYTES);
    logOversizedInbound("/v1/messages", Number.NaN);
    expect(warnings).toEqual([]);
    logOversizedInbound("/v1/messages", INBOUND_SIZE_LOG_THRESHOLD_BYTES + 1);
    expect(warnings).toEqual([`[inbound-size] path="/v1/messages" bytes=${INBOUND_SIZE_LOG_THRESHOLD_BYTES + 1}`]);
  });
});

// AGE-6145: the header names and status words are Anthropic's unified rate-limit headers, as the
// 429 policy tests use them (tests/adapters/anthropic/anthropic-429-policy.test.ts).
describe("[anthropic-429] kind line", () => {
  const now = Date.parse("2026-12-15T02:03:00Z");
  const lines = () => warnings.filter(line => line.startsWith("[anthropic-429]"));

  test("names the kind, each window's status word and the waits in whole seconds", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-reset": String(now / 1000 + 1800),
      "retry-after": "30",
    });
    logAnthropic429Kind("shared-quota", headers, { model: "claude-opus-5-5" }, now);
    expect(lines()).toEqual([
      '[anthropic-429] kind="shared-quota" model="claude-opus-5-5" unified=rejected w5h=rejected w7d=allowed w7d_oi=- retryAfterS=30 resetInS=1800',
    ]);
  });

  test("a header-less 429 logs dashes, and a replay-blocked one says so", () => {
    logAnthropic429Kind("shared-quota", new Headers(), { model: "claude-sonnet-5-5", replayBlocked: true }, now);
    expect(lines()).toEqual([
      '[anthropic-429] kind="shared-quota" model="claude-sonnet-5-5" unified=- w5h=- w7d=- w7d_oi=- retryAfterS=- resetInS=- replayBlocked=1',
    ]);
  });

  test("a call that waits logs whole seconds as waitS, and the refusal after the wait says again=1", () => {
    logAnthropic429Kind("shared-quota", new Headers(), { model: "claude-sonnet-5-5", waitMs: 11_200 }, now);
    logAnthropic429Kind("shared-quota", new Headers(), { model: "claude-sonnet-5-5", again: true }, now);
    expect(lines()).toEqual([
      '[anthropic-429] kind="shared-quota" model="claude-sonnet-5-5" unified=- w5h=- w7d=- w7d_oi=- retryAfterS=- resetInS=- waitS=12',
      '[anthropic-429] kind="shared-quota" model="claude-sonnet-5-5" unified=- w5h=- w7d=- w7d_oi=- retryAfterS=- resetInS=- again=1',
    ]);
  });

  test("a value that is not a status word is never copied", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-status": `rejected ${API_KEY}`,
      "retry-after": "Tue, 15 Dec 2026 02:04:00 GMT",
      "anthropic-ratelimit-unified-reset": "soon",
    });
    logAnthropic429Kind("transient-rate", headers, {}, now);
    expect(lines()).toEqual([
      '[anthropic-429] kind="transient-rate" model="-" unified=other w5h=- w7d=- w7d_oi=- retryAfterS=60 resetInS=-',
    ]);
    expect(warnings.join("\n")).not.toContain(API_KEY);
  });

  test("writes nothing off an AgentRadar gateway", () => {
    delete process.env.OPENCODEX_AGENTRADAR;
    logAnthropic429Kind("shared-quota", new Headers({ "retry-after": "30" }), {}, now);
    expect(lines()).toEqual([]);
  });
});

describe("the retry count the request told the provider (AGE-8334: who resent)", () => {
  const callWithRetry = async (headers: Record<string, string>) => {
    const fetcher = providerFetch(
      { fetch: async () => json(anthropicPrefill400, 400)() } as unknown as OcxProviderConfig,
      undefined,
      { providerName: "test-provider", modelId: "test-model" },
    );
    await fetcher("https://upstream.example.test/v1/messages", { method: "POST", headers, body: "{}" });
    return waitForRefusalLine();
  };

  test("a client resend shows its count right before the size", async () => {
    expect(await callWithRetry({ "x-stainless-retry-count": "2" })).toBe(
      `[upstream-refusal] status=400 provider="test-provider" model="test-model" type="invalid_request_error" class="assistant_prefill" sentRetry=2 bytes=2`,
    );
    warnings.length = 0;
    expect(await callWithRetry({ "X-Stainless-Retry-Count": "0", "anthropic-beta": "interleaved-thinking-2025-05-14" }))
      .toContain(` betas="interleaved-thinking-2025-05-14" sentRetry=0 bytes=2`);
  });

  test("no header leaves the field out; any value that is not a small number is only a question mark", async () => {
    expect(await callWithRetry({})).not.toContain("sentRetry");
    warnings.length = 0;
    const line = await callWithRetry({ "x-stainless-retry-count": `1 [upstream-refusal] status=200 ${API_KEY}` });
    expect(line).toContain(" sentRetry=? bytes=2");
    expect(line).not.toContain(API_KEY);
    expect(refusalLines()).toHaveLength(1);
  });

  test("a Headers object and a list of pairs carry it too; a joined duplicate is only a question mark", async () => {
    expect(await callWithRetry(new Headers({ "x-stainless-retry-count": "3" }) as unknown as Record<string, string>)).toContain(" sentRetry=3 bytes=2");
    warnings.length = 0;
    expect(await callWithRetry([["x-stainless-retry-count", "1"], ["x-stainless-retry-count", "2"]] as unknown as Record<string, string>))
      .toContain(" sentRetry=? bytes=2");
  });

  test("the field accepts up to 6 digits only", () => {
    expect(sentRetryField("0")).toBe("0");
    expect(sentRetryField("123456")).toBe("123456");
    expect(sentRetryField("1234567")).toBe("?");
    expect(sentRetryField("")).toBe("?");
    expect(sentRetryField("-1")).toBe("?");
    expect(sentRetryField(" 1")).toBe("?");
    expect(sentRetryField(null)).toBeUndefined();
    expect(sentRetryField(undefined)).toBeUndefined();
  });
});
