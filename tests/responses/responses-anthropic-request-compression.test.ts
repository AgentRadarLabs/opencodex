import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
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

// AgentRadar fork: opt-in gzip or zstd of Anthropic Messages request bodies (AGE-6145 cost cut, AGE-8743 zstd probe).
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

  test("zstd sends one compressed request whose decoded bytes equal the original body", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "zstd" });
    expect(currentAnthropicRequestCompression()).toBe("zstd");
    const capture = captureFetch();
    const body = json(8192);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body, headers: { "content-length": String(body.length) } });
    expect(capture.calls).toHaveLength(1);
    const sent = capture.calls[0]!.init!;
    expect(headersOf(sent).get("content-encoding")).toBe("zstd");
    expect(headersOf(sent).has("content-length")).toBe(false);
    const decoded = zstdDecompressSync(Buffer.from(sent.body as Uint8Array)).toString("utf8");
    expect(decoded).toBe(body);
    expect((sent.body as Uint8Array).byteLength).toBeLessThan(Buffer.byteLength(body, "utf8"));
  });

  test("zstd follows the gzip rules: beta form, other destinations, threshold, coded and failing bodies", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "zstd" });
    const capture = captureFetch();
    await sendWithConnectionPolicy(capture.execute, `${messages}?beta=true`, { method: "POST", body: json(4096) });
    expect(headersOf(capture.calls[0]!.init).get("content-encoding")).toBe("zstd");
    const body = json(4096);
    for (const target of [codex, "https://api.openai.com/v1/responses", "https://anthropic-proxy.example/v1/messages", `${messages}/count_tokens`, "https://api.anthropic.com/v1/messages?beta=false"]) {
      const other = captureFetch();
      await sendWithConnectionPolicy(other.execute, target, { method: "POST", body });
      expect(other.calls[0]!.init?.body).toBe(body);
      expect(headersOf(other.calls[0]!.init).has("content-encoding")).toBe(false);
    }
    // The same 1 KiB floor as gzip: 1023 bytes stay identity, 1024 bytes are coded, in both codecs.
    for (const mode of ["gzip", "zstd"] as const) {
      bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: mode });
      const edge = captureFetch();
      await sendWithConnectionPolicy(edge.execute, messages, { method: "POST", body: json(1023) });
      await sendWithConnectionPolicy(edge.execute, messages, { method: "POST", body: json(1024) });
      expect(edge.calls[0]!.init?.body).toBe(json(1023));
      expect(headersOf(edge.calls[0]!.init).has("content-encoding")).toBe(false);
      expect(headersOf(edge.calls[1]!.init).get("content-encoding")).toBe(mode);
    }
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "zstd" });
    const small = captureFetch();
    await sendWithConnectionPolicy(small.execute, messages, { method: "POST", body: json(512) });
    await sendWithConnectionPolicy(small.execute, messages, { method: "POST", body, headers: { "content-encoding": "zstd" } });
    setUpstreamRequestCompressionForTests({ compressor: () => { throw new Error("codec down"); } });
    await sendWithConnectionPolicy(small.execute, messages, { method: "POST", body });
    expect(small.calls[0]!.init?.body).toBe(json(512));
    expect(small.calls[1]!.init?.body).toBe(body);
    expect(small.calls[2]!.init?.body).toBe(body);
    expect(headersOf(small.calls[2]!.init).has("content-encoding")).toBe(false);
  });

  test("off, gzip and zstd are the valid settings; a typo degrades to off and is refused on a live write", () => {
    expect(isCanonicalAnthropicMessagesUrl(messages)).toBe(true);
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "br" as never });
    expect(currentAnthropicRequestCompression()).toBe("off");
    expect(configSchema.parse({ ...getDefaultConfig(), anthropicRequestCompression: "br" }).anthropicRequestCompression).toBeUndefined();
    for (const value of ["off", "gzip", "zstd"] as const) {
      expect(configSchema.parse({ ...getDefaultConfig(), anthropicRequestCompression: value }).anthropicRequestCompression).toBe(value);
      expect(validateConfigCandidate({ ...getDefaultConfig(), anthropicRequestCompression: value as never }).ok).toBe(true);
    }
    for (const value of ["br", "ZSTD", "GZIP", 1, null]) {
      const result = validateConfigCandidate({ ...getDefaultConfig(), anthropicRequestCompression: value as never });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("anthropicRequestCompression");
        expect(result.error).toContain('must be "off", "gzip" or "zstd"');
      }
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

  test("zstd: a wrapper below the final send reads the same JSON it would have seen uncompressed", async () => {
    bindUpstreamRequestCompressionConfig({ anthropicRequestCompression: "zstd" });
    const capture = captureFetch();
    const body = json(4096);
    await sendWithConnectionPolicy(capture.execute, messages, { method: "POST", body });
    const sent = capture.calls[0]!.init!.body;
    expect(typeof sent).not.toBe("string");
    expect(originalUpstreamBody(sent)).toBe(body);
  });

  test("an explicit codec argument follows the same destination rules: gzip or zstd for Anthropic and Codex, nothing else", () => {
    const body = json(4096);
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "gzip")?.encoding).toBe("gzip");
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "zstd")?.encoding).toBe("zstd");
    expect(compressUpstreamRequestBody(messages, body, new Headers(), "off")).toBeNull();
    expect(compressUpstreamRequestBody("https://api.openai.com/v1/responses", body, new Headers(), "gzip")).toBeNull();
    expect(compressUpstreamRequestBody(codex, body, new Headers(), "zstd")?.encoding).toBe("zstd");
  });
});
