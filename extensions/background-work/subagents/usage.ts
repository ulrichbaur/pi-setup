import { isRecord } from "../../../lib/is-record.ts";
import type { UsageStats } from "./types.ts";

export function emptyUsage(): UsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 0,
  };
}

/** Adds the usage Pi reports for one assistant message. */
export function addUsage(target: UsageStats, value: unknown): void {
  if (!isRecord(value)) {
    return;
  }
  target.input += typeof value.input === "number" ? value.input : 0;
  target.output += typeof value.output === "number" ? value.output : 0;
  target.cacheRead += typeof value.cacheRead === "number" ? value.cacheRead : 0;
  target.cacheWrite += typeof value.cacheWrite === "number" ? value.cacheWrite : 0;
  if (isRecord(value.cost) && typeof value.cost.total === "number") {
    target.cost += value.cost.total;
  }
}

/** The custom entry type that records a run's usage in the parent's session. */
export const USAGE_ENTRY_TYPE = "subagent-usage";

/** One usage entry: a run's usage so far, after one of its turns. */
export interface UsageEntryData {
  id: string;
  usage: UsageStats;
}

function isUsage(value: unknown): value is UsageStats {
  return (
    isRecord(value) &&
    ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"].every(
      (key) => typeof value[key] === "number" && Number.isFinite(value[key]),
    )
  );
}

/**
 * The newest recorded usage of each run in a branch, by run ID.
 * Entries that do not match the usage entry shape are skipped.
 */
export function branchUsage(entries: readonly unknown[]): Map<string, UsageStats> {
  const usages = new Map<string, UsageStats>();
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== USAGE_ENTRY_TYPE ||
      !isRecord(entry.data)
    ) {
      continue;
    }
    const { id, usage } = entry.data;
    if (typeof id === "string" && isUsage(usage)) {
      usages.set(id, { ...usage });
    }
  }
  return usages;
}
