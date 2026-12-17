/** Converts session and quota data into the ANSI-styled statusline footer. */

import { formatCost } from "../../lib/subagent-cost.ts";
import {
  MS_PER_SECOND,
  SECONDS_PER_DAY,
  SECONDS_PER_HOUR,
  SECONDS_PER_MINUTE,
} from "../../lib/units.ts";
import type { QuotaStatus, QuotaWindow } from "./quota/types.ts";

const WARNING_PERCENT = 60;
const ERROR_PERCENT = 85;

// ─── styling ────────────────────────────────────────────────────────────────

export type StatuslineStyles = {
  dim: (text: string) => string;
  accent: (text: string) => string;
  success: (text: string) => string;
  warning: (text: string) => string;
  error: (text: string) => string;
};

// Reserve warning colors for the final 40% and 15% of available capacity.
function fillStyle(percent: number, styles: StatuslineStyles) {
  if (percent < WARNING_PERCENT) {
    return styles.success;
  }
  if (percent < ERROR_PERCENT) {
    return styles.warning;
  }
  return styles.error;
}

// ─── snapshot / format ──────────────────────────────────────────────────────

export type StatusSnapshot = {
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  context?: {
    tokens?: number;
    maxTokens?: number;
  };
  inputTokens?: number;
  outputTokens?: number;
  sessionCost?: number;
  subagentCost?: number;
  cacheHitRate?: number;
  quota?: QuotaStatus;
};

export function formatStatusStats(snapshot: StatusSnapshot, styles: StatuslineStyles): string {
  const parts: string[] = [];

  if (snapshot.context?.tokens) {
    parts.push(formatContext(snapshot.context.tokens, snapshot.context.maxTokens, styles));
  }

  const tokenParts: string[] = [];
  if (snapshot.inputTokens) {
    tokenParts.push(`↑${formatNumber(snapshot.inputTokens)}`);
  }
  if (snapshot.outputTokens) {
    tokenParts.push(`↓${formatNumber(snapshot.outputTokens)}`);
  }
  if (tokenParts.length > 0) {
    parts.push(tokenParts.join(" "));
  }

  if (typeof snapshot.cacheHitRate === "number" && !Number.isNaN(snapshot.cacheHitRate)) {
    parts.push(`CH${snapshot.cacheHitRate.toFixed(1)}%`);
  }

  if (typeof snapshot.sessionCost === "number" && snapshot.sessionCost > 0) {
    parts.push(formatCost(snapshot.sessionCost));
  }
  if (typeof snapshot.subagentCost === "number" && snapshot.subagentCost > 0) {
    parts.push(`sub ${formatCost(snapshot.subagentCost)}`);
  }

  return parts.join(` ${styles.dim("·")} `);
}

export function formatModelStatus(snapshot: StatusSnapshot, styles: StatuslineStyles): string {
  const parts: string[] = [];
  if (snapshot.provider) {
    parts.push(styles.dim(`(${snapshot.provider})`));
  }

  // Provider APIs sometimes prefix IDs with this redundant registry namespace.
  const model = snapshot.model?.replace(/^models\//u, "");
  if (model) {
    parts.push(styles.accent(model));
  }
  if (parts.length === 0) {
    return "";
  }

  const thinking =
    !snapshot.thinkingLevel || snapshot.thinkingLevel === "off"
      ? "thinking off"
      : snapshot.thinkingLevel;
  return `${parts.join(" ")} ${styles.dim(`• ${thinking}`)}`;
}

export function formatQuotaLine(snapshot: StatusSnapshot, styles: StatuslineStyles): string {
  const { quota } = snapshot;
  if (quota?.error) {
    return styles.error(quota.error);
  }
  if (!quota?.windows.length) {
    return "";
  }
  const line = quota.windows
    .map((window) => formatQuotaWindow(window, styles))
    .join(` ${styles.dim("|")} `);
  return quota.stale ? `${line} ${styles.dim("(stale)")}` : line;
}

function formatContext(
  tokens: number,
  maxTokens: number | undefined,
  styles: StatuslineStyles,
): string {
  if (maxTokens && maxTokens > 0) {
    const percent = (tokens / maxTokens) * 100;
    return `${fillStyle(percent, styles)(formatPercentValue(percent))}/${formatNumber(maxTokens)}`;
  }
  return formatNumber(tokens);
}

function formatQuotaWindow(window: QuotaWindow, styles: StatuslineStyles): string {
  const percentUsed = 100 - window.percentRemaining;
  const reset = window.resetsAt
    ? ` ${styles.dim(`↺ ${formatResetCountdown(window.resetsAt)}`)}`
    : "";
  const usage = `${window.label}: ${percentUsed.toFixed(window.precision ?? 1)}%`;
  return `${fillStyle(percentUsed, styles)(usage)}${reset}`;
}

// Round to seconds so countdowns do not imply sub-second precision.
function formatResetCountdown(resetsAt: Date): string {
  const totalSeconds = Math.max(0, Math.round((resetsAt.getTime() - Date.now()) / MS_PER_SECOND));
  const days = Math.floor(totalSeconds / SECONDS_PER_DAY);
  const hours = Math.floor((totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR);
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  if (days > 0) {
    return `${days}d${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

function formatPercentValue(value: number): string {
  return value >= 1 ? `${value.toFixed(1)}%` : `${value.toFixed(2)}%`;
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) {
    return `${trimFixed(value / 1_000_000)}M`;
  }
  if (value >= 1000) {
    return `${trimFixed(value / 1000)}k`;
  }
  return String(Math.round(value));
}

function trimFixed(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
