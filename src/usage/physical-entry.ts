/**
 * AgentRadar: a ledger row read as its real upstream sends. Lives beside `summary.ts`, which is at
 * the file size limit.
 */
import { cacheTokensFromUsage } from "./cache-provenance";
import { normalizeServerToolUsage, physicalUsageAttempts, type PersistedUsageEntry, type UsageStatus } from "./log";
import { usageDisplayTotalTokens } from "./totals";

export const REQUEST_REPORTED = 1 << 0;
export const REQUEST_ESTIMATED = 1 << 1;
export const REQUEST_UNREPORTED = 1 << 2;
export const REQUEST_UNSUPPORTED = 1 << 3;
export const REQUEST_STATUS_MASK = REQUEST_REPORTED | REQUEST_ESTIMATED | REQUEST_UNREPORTED | REQUEST_UNSUPPORTED;

export function requestStatusFact(status: UsageStatus): number {
  if (status === "reported") return REQUEST_REPORTED;
  if (status === "estimated") return REQUEST_ESTIMATED;
  if (status === "unsupported") return REQUEST_UNSUPPORTED;
  return REQUEST_UNREPORTED;
}

export function projectedComboUsage(
  attempts: readonly NonNullable<PersistedUsageEntry["attempts"]>[number][],
): { usage?: PersistedUsageEntry["usage"]; totalTokens?: number } {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let cacheCreation1hInputTokens = 0;
  let hasCacheWrite1h = false;
  let reasoningOutputTokens = 0;
  let hasUsage = false;
  let hasCacheTelemetry = false;
  let hasReasoningTelemetry = false;
  let totalTokens = 0;
  let hasTotalTokens = false;
  let estimated = false;
  let contextTotalTokens: number | undefined;
  const anthropicServerToolUse: Record<string, number> = {};

  for (const attempt of attempts) {
    if (attempt.usage) {
      hasUsage = true;
      // A context checkpoint is absolute, so the latest wins; server-tool counters add.
      if (typeof attempt.usage.contextTotalTokens === "number"
        && Number.isFinite(attempt.usage.contextTotalTokens) && attempt.usage.contextTotalTokens >= 0) {
        contextTotalTokens = attempt.usage.contextTotalTokens;
      }
      for (const [name, value] of Object.entries(normalizeServerToolUsage(attempt.usage.anthropicServerToolUse) ?? {})) {
        anthropicServerToolUse[name] = (anthropicServerToolUse[name] ?? 0) + value;
      }
      inputTokens += attempt.usage.inputTokens;
      outputTokens += attempt.usage.outputTokens;
      const cache = cacheTokensFromUsage(attempt.usage);
      if (cache.hasCacheTelemetry) hasCacheTelemetry = true;
      if (typeof cache.read === "number") {
        cachedInputTokens += cache.read;
        cacheReadInputTokens += cache.read;
      }
      if (typeof cache.creation === "number") cacheCreationInputTokens += cache.creation;
      if (typeof attempt.usage.cacheCreation1hInputTokens === "number") {
        hasCacheWrite1h = true;
        cacheCreation1hInputTokens += attempt.usage.cacheCreation1hInputTokens;
      }
      if (typeof attempt.usage.reasoningOutputTokens === "number") {
        hasReasoningTelemetry = true;
        reasoningOutputTokens += attempt.usage.reasoningOutputTokens;
      }
      if (attempt.usage.estimated === true) estimated = true;
    }
    const attemptTotal = usageDisplayTotalTokens(attempt.usage, attempt.totalTokens);
    if (attemptTotal !== undefined) {
      hasTotalTokens = true;
      totalTokens += attemptTotal;
    }
  }

  if (!hasUsage && !hasTotalTokens) return {};
  const boundedServerToolUse = normalizeServerToolUsage(anthropicServerToolUse);
  const usage = hasUsage
    ? {
      inputTokens,
      outputTokens,
      ...(contextTotalTokens !== undefined ? { contextTotalTokens } : {}),
      ...(hasCacheTelemetry ? { cachedInputTokens, cacheReadInputTokens, cacheCreationInputTokens } : {}),
      ...(hasCacheWrite1h ? { cacheCreation1hInputTokens } : {}),
      ...(hasReasoningTelemetry ? { reasoningOutputTokens } : {}),
      ...(boundedServerToolUse ? { anthropicServerToolUse: boundedServerToolUse } : {}),
      ...(estimated ? { estimated: true } : {}),
    }
    : undefined;
  return {
    ...(usage ? { usage } : {}),
    ...(hasTotalTokens ? { totalTokens } : {}),
  };
}

/**
 * The row as its real upstream sends: locally answered, unsent and duplicate-ordinal attempts are
 * dropped, legacy root usage with no per-attempt usage lands on the final physical attempt, and the
 * row's totals and status are recomputed from those attempts. Rows without `attempts` are unchanged.
 */
export function normalizePhysicalEntry(entry: PersistedUsageEntry): PersistedUsageEntry {
  if (entry.attempts === undefined) return entry;
  const attempts = physicalUsageAttempts(entry.attempts).map(attempt => ({ ...attempt }));
  // Attempts the ledger had no room for carry no tokens here, so only the row knows its whole total.
  if (entry.droppedAttempts?.some(group => group.missing)) {
    return { ...entry, attempts, ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}) };
  }
  const finalAttempt = attempts.at(-1);
  if (finalAttempt && entry.usage && !attempts.some(attempt => attempt.usage !== undefined)) {
    finalAttempt.usage = entry.usage;
    finalAttempt.usageStatus = entry.usageStatus;
    if (entry.totalTokens !== undefined) finalAttempt.totalTokens = entry.totalTokens;
  }
  const { usage: _usage, totalTokens: _totalTokens, ...rest } = entry;
  return {
    ...rest,
    attempts,
    usageStatus: statusFromRequestFacts(attempts.reduce((facts, attempt) => facts | requestStatusFact(attempt.usageStatus), 0)),
    ...projectedComboUsage(attempts),
    // Normalization loss can be non-enumerable and must survive the spread.
    ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}),
  };
}

export function statusFromRequestFacts(facts: number): UsageStatus {
  const statuses = facts & REQUEST_STATUS_MASK;
  if (statuses === REQUEST_UNSUPPORTED) return "unsupported";
  if ((statuses & (REQUEST_UNREPORTED | REQUEST_UNSUPPORTED)) !== 0) return "unreported";
  if ((statuses & REQUEST_ESTIMATED) !== 0) return "estimated";
  return (statuses & REQUEST_REPORTED) !== 0 ? "reported" : "unreported";
}
