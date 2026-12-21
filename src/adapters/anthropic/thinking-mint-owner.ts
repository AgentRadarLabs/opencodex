import { anthropicOpaqueFingerprint } from "../anthropic-rejection-memo";
import { OCX_REASONING_PREFIX } from "../../responses/reasoning-envelope";

/**
 * Which Anthropic account minted a signed `thinking` block (or a `redacted_thinking` blob).
 * Anthropic binds those to the account that produced them: replayed to another account they
 * answer 400 "Invalid `signature` in `thinking` block". The client re-sends every earlier
 * assistant turn, so after an account change the old account's blocks come back on every later
 * turn, mixed with the new account's own. Only blocks known to be minted by a different account
 * are dropped; a block of unknown origin (another process, a restart, evicted) is always kept.
 * AGE-2440 (12-20): a thinking block whose signature is the proxy's own `ocxr1:` envelope was made
 * for a turn another AI served (the Claude-facing form of its reasoning) and was never signed by
 * Anthropic, so it is dropped for every Anthropic account, in this process or after a restart.
 * Process-local and bounded.
 */
type Rec = Record<string, unknown>;

const MAX_ENTRIES = 4096;
const TTL_MS = 24 * 60 * 60 * 1000;
const mints = new Map<string, { owner: string; at: number }>();

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Records that `owner` minted `block`; a non-opaque block is ignored. */
export function rememberAnthropicThinkingMint(block: unknown, owner: string, now = Date.now()): void {
  if (!isRec(block) || !owner) return;
  const fingerprint = anthropicOpaqueFingerprint(block);
  if (!fingerprint) return;
  mints.delete(fingerprint);
  mints.set(fingerprint, { owner, at: now });
  while (mints.size > MAX_ENTRIES) mints.delete(mints.keys().next().value!);
}

function foreign(block: unknown, owner: string, now: number): boolean {
  if (!isRec(block) || (block.type !== "thinking" && block.type !== "redacted_thinking")) return false;
  if (block.type === "thinking" && typeof block.signature === "string" && block.signature.startsWith(OCX_REASONING_PREFIX)) return true;
  if (!owner) return false;
  const fingerprint = anthropicOpaqueFingerprint(block);
  const mint = fingerprint ? mints.get(fingerprint) : undefined;
  if (!mint) return false;
  if (now - mint.at > TTL_MS) {
    mints.delete(fingerprint!);
    return false;
  }
  return mint.owner !== owner;
}

/**
 * The body to send on `owner`: assistant blocks minted by another account, and thinking blocks
 * carrying the proxy's `ocxr1:` envelope, removed; an assistant turn left empty removed. With no
 * owner (no account binding) only the `ocxr1:` blocks go. Returns `body` itself when nothing is
 * dropped, so a conversation that stayed on Claude sends the same bytes.
 */
export function dropForeignAnthropicThinking(body: Readonly<Rec>, owner: string | undefined, now = Date.now()): { body: Readonly<Rec>; dropped: number } {
  const source = body.messages;
  if (!Array.isArray(source)) return { body, dropped: 0 };
  let dropped = 0;
  let messages: unknown[] | undefined;
  source.forEach((message, index) => {
    let next: unknown = message;
    if (isRec(message) && message.role === "assistant" && Array.isArray(message.content)) {
      const kept = message.content.filter(block => !foreign(block, owner ?? "", now));
      if (kept.length !== message.content.length) {
        dropped += message.content.length - kept.length;
        next = kept.length > 0 ? { ...message, content: kept } : undefined;
      }
    }
    if (next !== message && !messages) messages = source.slice(0, index);
    if (messages && next !== undefined) messages.push(next);
  });
  return messages ? { body: { ...body, messages }, dropped } : { body, dropped: 0 };
}

/**
 * Feeds the mint map from one parsed upstream SSE event: a `redacted_thinking` block start, a
 * `thinking` block start that already carries its signature, or a `signature_delta`.
 */
export function anthropicThinkingMintRecorder(owner: string): (data: Rec) => void {
  return data => {
    if (data.type === "content_block_start" && isRec(data.content_block)) {
      const block = data.content_block;
      if (block.type === "redacted_thinking" || (block.type === "thinking" && typeof block.signature === "string" && block.signature)) {
        rememberAnthropicThinkingMint(block, owner);
      }
    } else if (data.type === "content_block_delta" && isRec(data.delta) && data.delta.type === "signature_delta"
      && typeof data.delta.signature === "string") {
      rememberAnthropicThinkingMint({ type: "thinking", signature: data.delta.signature }, owner);
    }
  };
}

/** Records every opaque block of a complete Messages result. */
export function rememberAnthropicThinkingMintsInMessage(message: unknown, owner: string): void {
  if (!isRec(message) || !Array.isArray(message.content)) return;
  for (const block of message.content) rememberAnthropicThinkingMint(block, owner);
}

export function clearAnthropicThinkingMintsForTests(): void {
  mints.clear();
}
