// AgentRadar (AGE-10110): the header-only rule behind the one more try after a short pause.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { agentRadarShortPauseMs, classifyAnthropic429 } from "../../../src/oauth/anthropic-rate-limit-policy";

const ENV = ["OPENCODEX_AGENTRADAR", "OPENCODEX_AGENTRADAR_SHORT_PAUSE"] as const;
const originalEnv = ENV.map(key => process.env[key]);
beforeEach(() => { for (const key of ENV) process.env[key] = "1"; });
afterEach(() => {
  ENV.forEach((key, i) => { if (originalEnv[i] === undefined) delete process.env[key]; else process.env[key] = originalEnv[i]; });
});
const NOW = 1_800_000_000_000;
const resetIn = (seconds: number) => ({ "anthropic-ratelimit-unified-reset": String(NOW / 1000 + seconds) });
const pause = (values: Record<string, string> = {}, model = "claude-sonnet-5-5") => {
  const headers = new Headers(values);
  return agentRadarShortPauseMs(headers, classifyAnthropic429(headers, NOW, model), NOW);
};

describe("agentRadarShortPauseMs", () => {
  test("a named Retry-After up to 30 s is the wait", () => {
    expect(pause({ "retry-after": "2" })).toBe(2_000);
    expect(pause({ "retry-after": "30" })).toBe(30_000);
    expect(pause({ "retry-after": new Date(NOW + 12_000).toUTCString() })).toBe(12_000);
    // The named time decides, whatever the reset says.
    expect(pause({ "retry-after": "12", ...resetIn(3 * 86_400) })).toBe(12_000);
  });
  test("a named time over 30 s is a limit", () => {
    expect(pause({ "retry-after": "31" })).toBeUndefined();
    expect(pause({ "retry-after": "3600" })).toBeUndefined();
  });
  test("no time named: 10 s, unless the unified reset is further than 30 s away", () => {
    expect(pause()).toBe(10_000);
    expect(pause(resetIn(30))).toBe(10_000);
    expect(pause(resetIn(31))).toBeUndefined();
    expect(pause(resetIn(3 * 86_400))).toBeUndefined();
  });
  test("a spent window, a rejected status or the model's own quota is a limit", () => {
    for (const name of ["status", "5h-status", "7d-status", "7d_oi-status"]) {
      expect(pause({ "retry-after": "2", [`anthropic-ratelimit-unified-${name}`]: "rejected" })).toBeUndefined();
    }
  });
  test("off without either switch", () => {
    for (const key of ENV) {
      delete process.env[key];
      expect(pause({ "retry-after": "2" })).toBeUndefined();
      process.env[key] = "1";
    }
    process.env.OPENCODEX_AGENTRADAR_SHORT_PAUSE = "0";
    expect(pause({ "retry-after": "2" })).toBeUndefined();
  });
});
