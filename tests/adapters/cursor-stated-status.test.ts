import { describe, expect, test } from "bun:test";
import { safeCursorErrorMessage } from "../../src/adapters/cursor/cursor-errors";
import { cursorStatedStatus } from "../../src/adapters/cursor";

// AGE-2689: callers rotate accounts on 429 and replay an OAuth refresh on 401 only when the adapter
// states the status, so Cursor states it from the label it composed itself.
describe("Cursor states the status of its own quota and auth labels", () => {
  test("gRPC RESOURCE_EXHAUSTED reads as 429 rate_limit_error", () => {
    const message = safeCursorErrorMessage("[resource_exhausted] Error: usage limit reached for this billing period");
    expect(message.startsWith("Cursor rate limit exceeded")).toBe(true);
    expect(cursorStatedStatus(message)).toEqual({ status: 429, errorType: "rate_limit_error" });
  });

  test("gRPC unauthenticated reads as 401 authentication_error", () => {
    const message = safeCursorErrorMessage("[unauthenticated] Error: token expired");
    expect(message.startsWith("Cursor authentication failed")).toBe(true);
    expect(cursorStatedStatus(message)).toEqual({ status: 401, errorType: "authentication_error" });
  });

  test("only the label's start decides: upstream detail after it never does", () => {
    expect(cursorStatedStatus("Cursor upstream error: rate limit exceeded and authentication failed")).toEqual({});
    expect(cursorStatedStatus("Cursor invalid request: Cursor rate limit exceeded")).toEqual({});
  });
});
