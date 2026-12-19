import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { getDefaultConfig, validateConfigCandidate } from "../../src/config";
import { configSchema } from "../../src/config/schema/config-schema";
import { sendWithConnectionPolicy } from "../../src/server/responses/fetch-helpers";
import {
  bindUpstreamRequestCompressionConfig,
  compressUpstreamRequestBody,
  currentAnthropicRequestCompression,
  originalUpstreamBody,
  isCanonicalAnthropicMessagesUrl,
  setUpstreamRequestCompressionForTests,
} from "../../src/server/responses/request-compression";

// AgentRadar fork: opt-in gzip of Anthropic Messages request bodies (AGE-6145 cost cut).
const messages = "https://api.anthropic.com/v1/messages";
const codex = "https://chatgpt.com/backend-api/codex/responses";

function captureFetch() {
  const calls: { input: Parameters<typeof fetch>[0]; init?: RequestInit }[] = [];
  const execute = (async (input, init) => {
    calls.push({ input, init });
    return new Response("ok");
  }) as typeof fetch;
  return { calls, execute };
}

function json(bytes: number): string {
  const head = '{"model":"claude-sonnet-5-5","messages":[{"role":"user","content":"';
  return head + "x".repeat(Math.max(0, bytes - head.length - 4)) + '"}]}';
}

const headersOf = (init?: RequestInit) => new Headers(init?.headers);

afterEach(() => {
  bindUpstreamRequestCompressionConfig(null);
  setUpstreamRequestCompressionForTests({ compressor: null, maxBodyBytes: null });
});

describe("anthropicRequestCompression", () => {
  test("gzip sends one compressed request whose decoded bytes equal the original body", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "gzip" });
    const capture = captureFetch();
    const body = json(8192);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body, headers: { "content-length": String(body.length) } });
    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!.init!;
    expect(headersOf(sent).get("content-encoding")).toBe("gzip");
    expect(headersOf(sent).has("content-length")).toBe(false);
    const decoded = gunzipSync(Buffer.from(sent.body as Uint8Array)).toString("utf8");
    expect(decoded).toBe(body);
    expect((sent.body as Uint8Array).byteLength).toBeLessThan(Buffer.byteLength(body, "utf8"));
  });

  test("the beta query form of the Messages endpoint is the same destination", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "gzip" });
    const capture = captureFetch();
    await sendWithConnectionPolicy(capture.execute, `${messages}?beta=true`, { method: "POST", body: json(4096) });
    expect(headersOf(capture.calls[0]!.init).get("content-encoding")).toBe("gzip");
  });

  test("omitted, off, or a Codex-only setting leaves Anthropic sends identity-encoded", async () => {
    const body = json(4096);
    for (const config of [{}, { anthropicRequestCompression: "off" as const }, { upstreamRequestCompression: "gzip" as const }]) {
      bindUpstreamRequestCompressionConfig(config);
      const capture = captureFetch();
      await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body });
      expect(capture.calls).toHaveLength(1);
      expect(capture.calls[0]!.init?.body).toBe(body);
      expect(headersOf(capture.calls[0]!.init).has("content-encoding")).toBe(false);
    }
  });

  test("the Anthropic setting never compresses another destination", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "gzip" });
    const body = json(4096);
    for (const target of [codex, "https://api.openai.com/v1/responses", "https://anthropic-proxy.example/v1/messages", `${messages}/count_tokens`, "https://api.anthropic.com/v1/messages?beta=false"]) {
      const capture = captureFetch();
      await sendWithConnectionPolicy(capture.execute, target, { method: "POST", body });
      expect(capture.calls[0]!.init?.body).toBe(body);
      expect(headersOf(capture.calls[0]!.init).has("content-encoding")).toBe(false);
    }
  });

  test("small, already coded or failing bodies go out unchanged", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "gzip" });
    const capture = captureFetch();
    const small = json(512);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body: small });
    const body = json(4096);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body, headers: { "content-encoding": "gzip" } });
    setUpstreamRequestCompressionForTests({ compressor: () => { throw new Error("codec down"); } });
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body });
    expect(capture.calls).toHaveLength(3);
    expect(capture.calls[0]!.init?.body).toBe(small);
    expect(capture.calls[1]!.init?.body).toBe(body);
    expect(capture.calls[2]!.init?.body).toBe(body);
    expect(headersOf(capture.calls[2]!.init).has("content-encoding")).toBe(false);
  });

  test("only gzip is a valid setting; zstd and typos degrade to off and are refused on a live write", () => {
    expect(isCanonicalAnthropicMessagesUrl(messages)).toBe(true);
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "zstd" as never });
    expect(currentAnthropicRequestCompression()).toBe("off");
    expect(configSchema.parse({ ...getDefaultConfig(), anthropicRequestCompression: "zstd" }).anthropicRequestCompression).toBeUndefined();
    for (const value of ["off", "gzip"]) {
      expect(validateConfigCandidate({ ...getDefaultConfig(), anthropicRequestCompression: value as never }).ok).toBe(true);
    }
    for (const value of ["zstd", "GZIP", 1, null]) {
      const result = validateConfigCandidate({ ...getDefaultConfig(), anthropicRequestCompression: value as never });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("anthropicRequestCompression");
    }
  });

  test("a wrapper below the final send can still read the JSON it would have seen uncompressed", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "gzip" });
    const capture = captureFetch();
    const body = json(4096);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body });
    const sent = capture.calls[0]!.init!.body;
    expect(typeof sent).not.toBe("string");
    expect(originalUpstreamBody(sent)).toBe(body);
    expect(originalUpstreamBody(body)).toBe(body);
    expect(originalUpstreamBody(new Uint8Array([1, 2, 3]))).toBeInstanceOf(Uint8Array);
  });

  test("an explicit codec argument follows the same destination rules: gzip for Anthropic, nothing else there", () => {
    const body = json(4096);
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "gzip")?.encoding).toBe("gzip");
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "zstd")).toBeNull();
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "off")).toBeNull();
    expect(compressUpstreamRequestBody("https://api.openai.com/v1/responses", body, new Headers(), "gzip")).toBeNull();
    expect(compressUpstreamRequestBody(codex, body, new Headers(), "zstd")?.encoding).toBe("zstd");
  });
});
