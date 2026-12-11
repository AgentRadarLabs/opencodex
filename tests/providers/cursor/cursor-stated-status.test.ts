import { describe, expect, test } from "bun:test";
import { safeCursorErrorMessage } from "../../../src/adapters/cursor/cursor-errors";
import { cursorStatedStatus } from "../../../src/adapters/cursor";

// AGE-2689: callers rotate accounts on 429 and replay an OAuth refresh on 401 only when the adapter
// states the status, so Cursor states it from the label it composed itself. Inputs are the shapes
// live-transport throws ("Cursor Connect error <code>: <message>").
describe("Cursor states the status of its own quota and auth labels", () => {
  test("RESOURCE_EXHAUSTED with a quota cue reads as 429 rate_limit_error", () => {
    const message = safeCursorErrorMessage("Cursor Connect error resource_exhausted: too many requests");
    expect(message.startsWith("Cursor rate limit exceeded")).toBe(true);
    expect(cursorStatedStatus(message)).toEqual({ status: 429, errorType: "rate_limit_error" });
  });

  test("unauthenticated reads as 401 authentication_error", () => {
    const message = safeCursorErrorMessage("Cursor Connect error unauthenticated: invalid bearer token");
    expect(message.startsWith("Cursor authentication failed")).toBe(true);
    expect(cursorStatedStatus(message)).toEqual({ status: 401, errorType: "authentication_error" });
  });

  test("a bare RESOURCE_EXHAUSTED is 429 only when the request was proven small", () => {
    const bare = "Cursor Connect error resource_exhausted: Error";
    expect(cursorStatedStatus(safeCursorErrorMessage(bare, { estimatedInputTokens: 1_000, contextWindow: 200_000 })))
      .toEqual({ status: 429, errorType: "rate_limit_error" });
    // Large or unknown size is payload overflow: no stated status, so no account rotation.
    expect(cursorStatedStatus(safeCursorErrorMessage(bare, { estimatedInputTokens: 150_000, contextWindow: 200_000 }))).toEqual({});
    expect(cursorStatedStatus(safeCursorErrorMessage(bare))).toEqual({});
  });

  test("only the adapter's own label decides, never where the words sit in it", () => {
    expect(cursorStatedStatus("Cursor upstream error: rate limit exceeded and authentication failed")).toEqual({});
    expect(cursorStatedStatus("Cursor invalid request: Cursor rate limit exceeded")).toEqual({});
  });
});
