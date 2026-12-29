/** Pure deadline parsing for Anthropic account holds. */
export function delayUntil(timestamp: number, now: number): number | undefined {
  const delay = timestamp - now;
  return Number.isFinite(new Date(timestamp).getTime()) && Number.isFinite(delay) && delay > 0
    ? delay : undefined;
}

export function parseRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return delayUntil(now + Math.max(Math.ceil(seconds * 1000), 1), now);
  }
  return delayUntil(Date.parse(text), now);
}
