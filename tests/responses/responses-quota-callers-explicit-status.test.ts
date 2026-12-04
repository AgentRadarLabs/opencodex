/**
 * AGE-2689: the four callers that used to read quota out of message words (compact, subagent health
 * from adapter dispatch, runTurn preflight, incomplete terminal status) now rest on an explicit
 * status or a field. This table pins every row of the provider table that is caught today and has
 * either a bare explicit status or a recorded body: the verdict after the change equals the verdict
 * before it. Rows with no recorded body in this repo are listed in NOT_COVERED, never invented.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  isModelHealthBlocked,
  recordSubagentQuotaFailureForThreadSpawn,
  resetSubagentModelFallbackStateForTests,
  subagentQuotaFailureEvidence,
} from "../../src/codex/subagent-model-fallback";
import { isRateLimitOrQuotaFailureMessage, providerBodyMayCarryQuotaEvidence } from "../../src/lib/errors";
import { inspectResponseLogSsePayload, type RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { fixturePath } from "../helpers/repo-root";

// The recorded Anthropic 400 (tests/fixtures/anthropic-extra-usage-thirdparty-400.txt): a gateway log
// line cut at 200 chars; only the closing quote and braces the cut removed are added.
const RECORDED_LINE = readFileSync(fixturePath("anthropic-extra-usage-thirdparty-400.txt"), "utf8");
const RECORDED_BODY = `${RECORDED_LINE.slice("Provider error 400: ".length)}"}}`;

// What the callers computed before AGE-2689 for a buffered non-ok body.
const before = (status: number, body: string): boolean => (
  status === 429 || status === 402 || isRateLimitOrQuotaFailureMessage(`Provider error ${status}: ${body}`)
);
// What compact and subagent health compute now.
const after = (status: number, body: string): boolean => (
  status === 429 || status === 402
  || (providerBodyMayCarryQuotaEvidence(status, body) && isRateLimitOrQuotaFailureMessage(`Provider error ${status}: ${body}`))
);

const config = {
  port: 0,
  providers: { kimi: { adapter: "openai-chat", baseUrl: "https://kimi.example/v1", apiKey: "k", models: ["k3"] } },
} as unknown as OcxConfig;

function subagentMarks(status: number, body: string): boolean {
  resetSubagentModelFallbackStateForTests();
  recordSubagentQuotaFailureForThreadSpawn(
    new Headers({ "x-openai-subagent": "collab_spawn" }), "kimi/k3",
    subagentQuotaFailureEvidence(status, body), config,
  );
  return isModelHealthBlocked("kimi/k3", config);
}

afterEach(() => resetSubagentModelFallbackStateForTests());

// Rows of /paperclip/home/work/age2689/TABLE.md marked caught today whose evidence is the status itself.
const STATUS_ROWS: Array<[row: string, status: number]> = [
  ["Claude subscription rate limit (OAuth pool)", 429],
  ["Anthropic tier spend cap", 429],
  ["Codex / ChatGPT usage limit", 429],
  ["Codex / ChatGPT usage limit (payment form)", 402],
  ["OpenAI API key rate limit or credit balance", 429],
  ["xAI rate limit", 429],
  ["Moonshot API key quota or rate", 429],
  ["OpenRouter rate limited", 429],
  ["OpenRouter insufficient credits", 402],
  ["Gemini / Google RESOURCE_EXHAUSTED", 429],
  ["Z.ai / Zhipu business codes", 429],
  ["Volcengine QuotaExceeded / RateLimitExceeded", 429],
  ["DeepSeek insufficient balance", 402],
  ["OpenCode Go / Zen GoUsageLimitError", 429],
];

describe("AGE-2689 rows caught today by an explicit status stay caught", () => {
  for (const [row, status] of STATUS_ROWS) {
    test(`${row} (${status})`, () => {
      expect(before(status, "")).toBe(true);
      expect(after(status, "")).toBe(true);
      expect(subagentMarks(status, "")).toBe(true);
      const log: RequestLogContext = { model: "m", provider: "p" };
      // The incomplete-terminal caller reads a numeric status message the same way.
      inspectResponseLogSsePayload(log, JSON.stringify({ type: "response.incomplete", response: { incomplete_details: { message: String(status) } } }));
      expect(log.terminalHttpStatus).toBe(status);
    });
  }
});

describe("AGE-2689 rows caught today by a recorded body stay caught", () => {
  test("Claude plan and extra usage spent: the recorded Anthropic 400 (field rule)", () => {
    expect(before(400, RECORDED_BODY)).toBe(true);
    expect(after(400, RECORDED_BODY)).toBe(true);
    expect(subagentMarks(400, RECORDED_BODY)).toBe(true);
    expect(subagentQuotaFailureEvidence(400, RECORDED_BODY)).toBe(`Provider error 400: ${RECORDED_BODY}`);
  });

  test("the same recorded 400 with a 413 or 404 status is not read for quota words", () => {
    for (const status of [404, 413]) expect(subagentMarks(status, RECORDED_BODY)).toBe(false);
  });
});

/**
 * Rows caught today for which this repo holds NO recorded provider body (CODE or DOCS evidence
 * only in TABLE.md). Their 400/422 JSON path goes through the same classifier call as before (the
 * gate only checks that a 400/422 body is a JSON object), and the unit tests in
 * responses-compact-400-quota-echo.test.ts and subagent-model-fallback.test.ts pin the
 * insufficient_quota code field. The rest are listed, not invented.
 */
export const NOT_COVERED = [
  "Claude API key spend limit 400 (message starts 'You have reached your specified API usage limits')",
  "Claude API key prepaid credit balance empty 400",
  "Claude 'You're out of extra usage' 400 (derived wording only, no recording)",
  "Volcengine InvalidSubscription 400",
  "OpenRouter err_free_prompt_cap 400/422",
  "Codex 502 'The usage limit has been reached' behind a 5xx (synthetic in the existing compact test only)",
] as const;

test("the not-covered list is explicit", () => {
  expect(NOT_COVERED.length).toBe(6);
});
