// AgentRadar (Vadym 23379): the header-only rules behind the one same-account retry of a short 429 and the
// `[anthropic-429]` log facts. Headers only; no provider body.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { anthropicAgentRadarShort429WaitMs, describeAnthropic429 } from "../../../src/oauth/anthropic-rate-limit-policy";

const original = process.env.OPENCODEX_AGENTRADAR;
beforeEach(() => { process.env.OPENCODEX_AGENTRADAR = "1"; });
afterEach(() => {
  if (original === undefined) delete process.env.OPENCODEX_AGENTRADAR; else process.env.OPENCODEX_AGENTRADAR = original;
});
const h = (values: Record<string, string> = {}) => new Headers(values);
const NOW = 1_800_000_000_000;

describe("anthropicAgentRadarShort429WaitMs", () => {
  test("no headers: the short retry wait", () => {
    expect(anthropicAgentRadarShort429WaitMs(h(), NOW)).toBe(100);
  });
  test("unified allowed with a Retry-After inside the inline cap uses that wait", () => {
    expect(anthropicAgentRadarShort429WaitMs(h({ "anthropic-ratelimit-unified-status": "allowed", "retry-after": "1" }), NOW)).toBe(1000);
  });
  test("a Retry-After above the cap, a rejected status or a rejected window is not short", () => {
    expect(anthropicAgentRadarShort429WaitMs(h({ "retry-after": "30" }), NOW)).toBeUndefined();
    expect(anthropicAgentRadarShort429WaitMs(h({ "anthropic-ratelimit-unified-status": "rejected" }), NOW)).toBeUndefined();
    expect(anthropicAgentRadarShort429WaitMs(h({ "anthropic-ratelimit-unified-5h-status": "rejected" }), NOW)).toBeUndefined();
    expect(anthropicAgentRadarShort429WaitMs(h({ "anthropic-ratelimit-unified-7d-status": "rejected" }), NOW)).toBeUndefined();
    expect(anthropicAgentRadarShort429WaitMs(h({ "anthropic-ratelimit-unified-7d_oi-status": "rejected" }), NOW)).toBeUndefined();
  });
  test("outside an AgentRadar gateway there is never a short-retry decision", () => {
    delete process.env.OPENCODEX_AGENTRADAR;
    expect(anthropicAgentRadarShort429WaitMs(h(), NOW)).toBeUndefined();
  });
});

describe("describeAnthropic429", () => {
  test("headerless 429", () => {
    expect(describeAnthropic429(h(), NOW)).toEqual({ kind: "shared-quota", unified: "none", window: "none", retryAfterS: "none" });
  });
  test("rejected 5h window with Retry-After", () => {
    expect(describeAnthropic429(h({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "90" }), NOW))
      .toEqual({ kind: "shared-quota", unified: "rejected", window: "5h", retryAfterS: "90" });
  });
  test("only whitelisted words are ever printed", () => {
    const d = describeAnthropic429(h({ "anthropic-ratelimit-unified-status": "free text from upstream", "anthropic-ratelimit-unified-representative-claim": "other words" }), NOW);
    expect(d.unified).toBe("other");
    expect(d.window).toBe("none");
  });
  test("a claimed family window", () => {
    expect(describeAnthropic429(h({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "seven_day_opus" }), NOW, "claude-opus-4-6").window)
      .toBe("family");
  });
});
