import { createHash } from "node:crypto";
import { isLoggableAnthropicBeta } from "../adapters/anthropic/beta-allowlist";
import { sanitizeLogMetadataString } from "./redact";

/**
 * One structured log line per upstream 4xx, so an operator can learn which parameter or size limit
 * a provider refuses without reading anything a client sent.
 *
 * The line carries only the HTTP status, the provider and model ids, the `type` / `code` / `param`
 * of the provider's JSON error envelope, a fixed error `class`, the recognized `anthropic-beta` flag
 * names, the retry count the request told the provider (`x-stainless-retry-count`, digits only: 1 or more
 * proves a client resend; 0 proves nothing, as lanes that do not forward the client's headers send the
 * gateway's own default 0) and the outgoing body size. It never carries the envelope's `message`, a
 * request or response body, any other header value, a credential or an account id: `message` is free text that providers echo
 * client content into. It is read only to be matched against {@link REFUSAL_CLASS_TABLE}, and the
 * line carries the matching row's fixed word (or `other`), never a matched substring. `type`, `code`
 * and `param` are provider strings too, so each is logged verbatim only when it is a short
 * identifier (`invalid_request_error`, `reasoning.effort`, `tools[3].name`); anything else is
 * logged as `#` plus 8 hex of SHA-256 over its redacted value, which still groups repeats.
 *
 * Written only on an AgentRadar gateway (`OPENCODEX_AGENTRADAR=1`), so a self-hosted gateway gains
 * no new output.
 */
const enabled = () => process.env.OPENCODEX_AGENTRADAR === "1";

/** Each envelope field is cut to this many characters, newlines and control characters removed. */
export const REFUSAL_FIELD_MAX_CHARS = 80;
/** An error envelope is small; read no more than this of a refusal body. */
const ENVELOPE_READ_LIMIT_BYTES = 64 * 1024;
/** A refusal body that never finishes is abandoned, not held. */
const ENVELOPE_READ_TIMEOUT_MS = 2_000;
/** Statuses the account and key rotation logs already report (`[key-failover]`, `[anthropic-pool]`). */
const ROTATION_LOGGED_STATUSES: ReadonlySet<number> = new Set([401, 429]);
/** An inbound body above this is logged at the gateway entry (a 6 MB request cap sits just above it). */
export const INBOUND_SIZE_LOG_THRESHOLD_BYTES = 5 * 1024 * 1024;

export interface RefusalEnvelopeFields {
  type?: string;
  code?: string;
  param?: string;
  /** Fixed word from {@link REFUSAL_CLASS_TABLE}, or `other`; present only when the envelope had a text message. */
  class?: string;
}

/** Only the start of a message is matched; a longer text is never scanned further. */
const CLASS_MESSAGE_SCAN_CHARS = 400;
/** Anthropic prefixes some messages with a field path (`messages.3.content.0.type: `, `max_tokens: `). */
const FIELD_PATH_PREFIX = String.raw`(?:[A-Za-z_][\w.\[\]]{0,80}: )?`;
const anchored = (body: string) => new RegExp(`^${FIELD_PATH_PREFIX}(?:${body})`, "i");

/**
 * Closed table of Anthropic `invalid_request_error` messages (wording published in Anthropic's API
 * docs and seen from the API), first match wins. Each pattern is anchored at the start of the message;
 * the row's word is all that is ever logged, so nothing the message echoes can reach the log.
 */
export const REFUSAL_CLASS_TABLE: ReadonlyArray<readonly [word: string, pattern: RegExp]> = [
  ["prompt_too_long", anchored("prompt is too long")],
  ["context_window_exceeded", anchored("input length and `?max_tokens`? exceed context limit")],
  ["max_tokens_over_limit", anchored("\\d+ > \\d+, which is the maximum allowed number of output tokens")],
  ["thinking_signature_invalid", anchored("invalid `?signature`? in `?thinking`? block")],
  ["thinking_block_order", anchored("expected `?thinking`? or `?redacted_thinking`?, but found")],
  ["tool_use_without_result", anchored("`?tool_use`? ids were found without `?tool_result`? blocks")],
  ["tool_result_without_use", anchored("unexpected `?tool_use_id`? found in `?tool_result`? blocks")],
  ["too_many_images", anchored("too many images")],
  ["image_too_large", anchored("image (?:exceeds|dimensions exceed)")],
  ["assistant_prefill", anchored("this model does not support assistant message prefill")],
  ["invalid_beta", anchored("unexpected value\\(s\\) `[^`]{0,100}` for the `?anthropic-beta`? header")],
  ["request_too_large", anchored("request (?:exceeds the maximum|too large)")],
  ["unsupported_content_type", anchored("(?:unsupported (?:content|media) type|input should be 'image/)")],
  // Recorded from real answers (tests/fixtures/anthropic-extra-usage-thirdparty-400.txt, anthropic-identity-verification-400.txt).
  ["third_party_extra_usage", anchored("third-party apps now draw from your extra usage")],
  ["identity_verification", anchored("identity verification is required")],
];

/** The fixed class word for a provider message; `other` when no row matches. The message is not returned or logged. */
export function refusalMessageClass(message: string): string {
  const head = message.slice(0, CLASS_MESSAGE_SCAN_CHARS).trim();
  for (const [word, pattern] of REFUSAL_CLASS_TABLE) if (pattern.test(head)) return word;
  return "other";
}

/** A short identifier; a 20+ character alphanumeric run (request id, token) is not one. */
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:[\]-]{0,63}$/;
const OPAQUE_RUN_RE = /[A-Za-z0-9]{20,}/;

function envelopeScalar(value: unknown): string | undefined {
  const text = sanitizeLogMetadataString(typeof value === "number" && Number.isFinite(value) ? String(value) : value, REFUSAL_FIELD_MAX_CHARS);
  if (text === undefined) return undefined;
  return IDENTIFIER_RE.test(text) && !OPAQUE_RUN_RE.test(text)
    ? text
    : `#${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

/**
 * Read `type`, `code` and `param` from a provider's JSON error envelope (`error.*`, or the top level
 * of a flat envelope), plus the fixed class of its `message` (the text is matched, never returned).
 * A body that is not JSON yields no fields.
 */
export function refusalEnvelopeFields(text: string): RefusalEnvelopeFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  // Some providers wrap the envelope in a one-element array.
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  if (root === null || typeof root !== "object") return {};
  // `{"error": {...}}` is the common envelope. Some gateways answer flat, with the fields at the top
  // level and no `error` object; an `error` that is a bare string is that flat shape too.
  const nested = (root as { error?: unknown }).error;
  const source = nested !== null && typeof nested === "object" && !Array.isArray(nested) ? nested : root;
  const { type, code, param, message } = source as { type?: unknown; code?: unknown; param?: unknown; message?: unknown };
  const fields: RefusalEnvelopeFields = {};
  const t = envelopeScalar(type);
  const c = envelopeScalar(code);
  const p = envelopeScalar(param);
  if (t !== undefined) fields.type = t;
  if (c !== undefined) fields.code = c;
  if (p !== undefined) fields.param = p;
  if (typeof message === "string" && message.trim() !== "") fields.class = refusalMessageClass(message);
  return fields;
}

/** Byte length of an outgoing request body, or undefined when it is a stream or form that cannot be measured without reading it. */
export function outgoingBodyBytes(body: unknown): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString());
  return undefined;
}

export interface UpstreamRefusal extends RefusalEnvelopeFields {
  status: number;
  provider?: string;
  model?: string;
  /** Outgoing request body size in bytes, when known. */
  bytes?: number;
  /** Recognized `anthropic-beta` flag names the request carried (sorted, allow-listed). */
  betas?: string[];
  /** `anthropic-beta` values that are not on the allow-list: counted, never printed. */
  betasOther?: number;
  /** The request's `x-stainless-retry-count` as sent upstream: up to 6 digits, `?` for any other value; absent when not sent.
   * 1 or more is a client resend; 0 can also be the gateway's own default (client-fingerprint), so it does not prove a first send. */
  sentRetry?: string;
}

/** The retry count the request carried, as a log-safe token: digits only, else `?`. */
export function sentRetryField(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return /^\d{1,6}$/.test(value) ? value : "?";
}

/** A caller header longer than this is not parsed and counts as one unnamed value. */
const MAX_BETA_HEADER_CHARS = 2048;
const MAX_LOGGED_BETAS = 16;

/** Split an `anthropic-beta` header into allow-listed names and a count of every other value. */
export function summarizeBetaHeader(header: string | null | undefined): { names: string[]; other: number } {
  if (typeof header !== "string" || header.trim() === "") return { names: [], other: 0 };
  if (header.length > MAX_BETA_HEADER_CHARS) return { names: [], other: 1 };
  const names = new Set<string>();
  let other = 0;
  for (const part of header.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (isLoggableAnthropicBeta(token) && names.size < MAX_LOGGED_BETAS) names.add(token);
    else other++;
  }
  return { names: [...names].sort(), other };
}

function idField(value: string | undefined): string {
  // Ids are configuration-controlled and can be token-shaped: redacted, bounded and JSON-escaped.
  return JSON.stringify(sanitizeLogMetadataString(value, REFUSAL_FIELD_MAX_CHARS) ?? "-");
}

function envelopeField(name: string, value: string | undefined): string {
  return value === undefined ? "" : ` ${name}=${JSON.stringify(value)}`;
}

/** Write the one line. `console.warn`, like the rotation logs this complements. */
export function logUpstreamRefusal(refusal: UpstreamRefusal): void {
  if (!enabled()) return;
  console.warn(
    `[upstream-refusal] status=${refusal.status} provider=${idField(refusal.provider)} model=${idField(refusal.model)}`
    + envelopeField("type", refusal.type) + envelopeField("code", refusal.code) + envelopeField("param", refusal.param)
    + envelopeField("class", refusal.class)
    + (refusal.betas && refusal.betas.length > 0 ? ` betas=${JSON.stringify(refusal.betas.join(","))}` : "")
    + (refusal.betasOther ? ` betasOther=${refusal.betasOther}` : "")
    + (refusal.sentRetry !== undefined ? ` sentRetry=${refusal.sentRetry}` : "")
    + ` bytes=${refusal.bytes ?? "-"}`,
  );
}

async function readEnvelopeText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const timer = setTimeout(() => { void reader.cancel().catch(() => undefined); }, ENVELOPE_READ_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < ENVELOPE_READ_LIMIT_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Log the refusal shape of an upstream 4xx without disturbing it. The caller's response is returned
 * untouched; the envelope is read from a clone, off the request path, and a failure to read it
 * degrades to a line with the status, ids and size only.
 */
export function observeUpstreamRefusal(
  response: Response,
  context: { provider?: string; model?: string; body?: unknown; headers?: HeadersInit },
): void {
  const { status } = response;
  if (!enabled()) return;
  if (status < 400 || status >= 500 || ROTATION_LOGGED_STATUSES.has(status)) return;
  const base: UpstreamRefusal = { status, provider: context.provider, model: context.model };
  const bytes = outgoingBodyBytes(context.body);
  if (bytes !== undefined) base.bytes = bytes;
  try {
    const headers = context.headers === undefined ? undefined : new Headers(context.headers);
    const beta = summarizeBetaHeader(headers?.get("anthropic-beta"));
    if (beta.names.length > 0) base.betas = beta.names;
    if (beta.other > 0) base.betasOther = beta.other;
    const sentRetry = sentRetryField(headers?.get("x-stainless-retry-count"));
    if (sentRetry !== undefined) base.sentRetry = sentRetry;
  } catch { /* an unreadable header set adds nothing to the line */ }
  let copy: Response;
  try {
    copy = response.clone();
  } catch {
    logUpstreamRefusal(base);
    return;
  }
  readEnvelopeText(copy).then(
    text => logUpstreamRefusal({ ...base, ...refusalEnvelopeFields(text) }),
    () => logUpstreamRefusal(base),
  );
}

/**
 * The fork's own 413: a request or response that would not fit the translation buffer.
 * `limit` is the cap that was hit; `bytes` is the size when the caller knows it.
 */
export function logTranslationBufferLimit(
  where: "request" | "response" | "stream",
  context: { model?: string; bytes?: number; limit?: number },
): void {
  if (!enabled()) return;
  console.warn(
    `[upstream-refusal] status=413 provider="-" model=${idField(context.model)} code="translation_buffer_limit"`
    + ` where=${where} bytes=${context.bytes ?? "-"} limit=${context.limit ?? "-"}`,
  );
}

/** Log an inbound request above the threshold, from its declared Content-Length, before any body is read. */
export function logOversizedInbound(pathname: string, declaredBytes: number): void {
  if (!enabled()) return;
  if (!Number.isFinite(declaredBytes) || declaredBytes <= INBOUND_SIZE_LOG_THRESHOLD_BYTES) return;
  console.warn(`[inbound-size] path=${JSON.stringify(sanitizeLogMetadataString(pathname, REFUSAL_FIELD_MAX_CHARS) ?? "-")} bytes=${declaredBytes}`);
}

/** The status words Anthropic sends in its unified rate-limit headers; any other value is logged as `other`. */
const ANTHROPIC_RATE_STATUS: ReadonlySet<string> = new Set(["allowed", "allowed_warning", "rejected"]);

function anthropicRateStatus(value: string | null): string {
  if (value === null) return "-";
  const word = value.trim();
  return ANTHROPIC_RATE_STATUS.has(word) ? word : "other";
}

/** Whole seconds from now to a Retry-After (delay-seconds or HTTP-date), or `-` when absent or unreadable. */
function retryAfterSeconds(value: string | null, now: number): string {
  if (value === null) return "-";
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return String(Math.round(Number(text)));
  const at = Date.parse(text);
  return Number.isFinite(at) ? String(Math.max(0, Math.round((at - now) / 1000))) : "-";
}

/** Whole seconds from now to the unified reset (epoch seconds), or `-` when absent or unreadable. */
function resetInSeconds(value: string | null, now: number): string {
  const at = Number(value?.trim());
  return value !== null && at > 0 && Number.isFinite(at) ? String(Math.max(0, Math.round(at - now / 1000))) : "-";
}

/**
 * AGE-6145 (GigRadar2, 12-14 and 12-15): one line per Anthropic 429 the account path classifies, so an operator can tell a
 * short admission pause from a spent 5-hour or 7-day window without the body. The 429 skips `[upstream-refusal]` (the
 * rotation logs report it) and those logs never said which kind it was. Each header is logged only as one of Anthropic's
 * status words (anything else is `other`); Retry-After and the unified reset only as whole seconds from now. No account id,
 * body, message or any other header.
 */
export function logAnthropic429Kind(
  kind: string,
  headers: { get(name: string): string | null },
  context: { model?: string; replayBlocked?: boolean; waitMs?: number; again?: boolean },
  now = Date.now(),
): void {
  if (!enabled()) return;
  console.warn(
    `[anthropic-429] kind=${idField(kind)} model=${idField(context.model)}`
    + ` unified=${anthropicRateStatus(headers.get("anthropic-ratelimit-unified-status"))}`
    + ` w5h=${anthropicRateStatus(headers.get("anthropic-ratelimit-unified-5h-status"))}`
    + ` w7d=${anthropicRateStatus(headers.get("anthropic-ratelimit-unified-7d-status"))}`
    + ` w7d_oi=${anthropicRateStatus(headers.get("anthropic-ratelimit-unified-7d_oi-status"))}`
    + ` retryAfterS=${retryAfterSeconds(headers.get("retry-after"), now)}`
    + ` resetInS=${resetInSeconds(headers.get("anthropic-ratelimit-unified-reset"), now)}`
    + (context.replayBlocked ? " replayBlocked=1" : "")
    // AGE-10110: this call waits and tries its account once more; `again` marks the refusal after that wait.
    + (context.waitMs === undefined ? "" : ` waitS=${Math.ceil(context.waitMs / 1000)}`) + (context.again ? " again=1" : ""),
  );
}
