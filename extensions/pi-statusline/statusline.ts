/** Maintains the TUI footer and derives its session data from Pi's runtime context. */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  formatModelStatus,
  formatQuotaLine,
  formatStatusStats,
  type StatuslineStyles,
  type StatusSnapshot,
} from "./format.ts";
import type { QuotaAdapter, QuotaStatus } from "./quota/types.ts";

// Countdowns age while Pi is idle and no event redraws the footer.
const TICK_MS = 30_000;

type StatuslineRuntime = {
  update(ctx: ExtensionContext): Promise<void>;
  setSubagentCost(cost: number): void;
  dispose(ctx: ExtensionContext): void;
};

export function createStatuslineRuntime(
  pi: ExtensionAPI,
  adapters: QuotaAdapter[],
): StatuslineRuntime {
  const lastQuotaByProvider = new Map<string, QuotaStatus>();
  let footerInstalled = false;
  let latestSnapshot: StatusSnapshot = {};
  // Reported by the subagents extension; kept across snapshot rebuilds.
  let subagentCost: number | undefined;
  let requestRender: (() => void) | undefined;
  let updateVersion = 0;
  let lastCtx: ExtensionContext | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  let refreshedResetAt = 0;
  // Quota requests outlive the turn that triggered them; only shutdown cancels them.
  let shutdown = new AbortController();

  // Redraw countdowns, and refresh once when a shown window has reset.
  function onTick(): void {
    requestRender?.();
    const now = Date.now();
    const passed = (latestSnapshot.quota?.windows ?? [])
      .map((window) => window.resetsAt?.getTime() ?? 0)
      .filter((time) => time > 0 && time <= now);
    const latest = Math.max(0, ...passed);
    if (latest > refreshedResetAt && lastCtx) {
      refreshedResetAt = latest;
      void update(lastCtx);
    }
  }

  // Pi owns one footer; install it once and update the closed-over rendered values.
  function installFooter(ctx: ExtensionContext): void {
    if (footerInstalled || ctx.mode !== "tui") return;
    footerInstalled = true;
    tick = setInterval(onTick, TICK_MS);
    // The timer only serves the footer; it must not keep Pi running.
    tick.unref?.();
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender();
      const unsubscribe = footerData.onBranchChange?.(() =>
        tui.requestRender(),
      );
      return {
        invalidate() {},
        render(width: number): string[] {
          const pad = width > 1 ? " " : "";
          const avail = width > 1 ? width - 1 : width;
          const styles: StatuslineStyles = {
            dim: (text) => theme.fg("muted", text),
            accent: (text) => theme.fg("accent", text),
            success: (text) => theme.fg("success", text),
            warning: (text) => theme.fg("warning", text),
            error: (text) => theme.fg("error", text),
          };
          const stats = formatStatusStats(latestSnapshot, styles);
          const model = formatModelStatus(latestSnapshot, styles);
          const latestLine = alignStatusLine(stats, model, avail);
          const latestQuotaLine = formatQuotaLine(latestSnapshot, styles);
          const lines: string[] = [
            pad +
              truncateToWidth(
                formatLocationLine(ctx, footerData.getGitBranch(), (text) =>
                  theme.fg("muted", text),
                ),
                avail,
                theme.fg("muted", "..."),
              ),
            pad + latestLine,
          ];
          const quota = truncateToWidth(latestQuotaLine, avail, "");
          if (quota) lines.push(pad + quota);
          const statuses = [...footerData.getExtensionStatuses()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => text.replace(/\s+/g, " ").trim())
            .filter(Boolean)
            // Statuses use "·" inside, so a different mark separates them.
            .join(theme.fg("muted", " │ "));
          if (statuses)
            lines.push(pad + truncateToWidth(statuses, avail, "..."));
          return lines;
        },
        dispose() {
          unsubscribe?.();
          if (requestRender) requestRender = undefined;
        },
      };
    });
  }

  async function update(ctx: ExtensionContext): Promise<void> {
    // TUI-only: the footer is the sole display surface.
    if (!ctx.hasUI || ctx.mode !== "tui") return;

    lastCtx = ctx;
    const provider = ctx.model?.provider;
    const version = ++updateVersion;

    // Replace Pi's default footer immediately; quota I/O must not block the
    // statusline's model, context, and session details from becoming visible.
    latestSnapshot = createStatusSnapshot(pi, ctx, {
      quota: provider ? lastQuotaByProvider.get(provider) : undefined,
      subagentCost,
    });
    installFooter(ctx);
    requestRender?.();

    const quota = await resolveQuota(ctx, adapters, shutdown.signal).catch(
      () => undefined,
    );
    // A model/session event may have started a newer update while quota I/O was pending.
    if (version !== updateVersion) return;
    // Keep the last usable reading visible while a refresh is temporarily unavailable.
    if (quota && provider && (quota.windows.length > 0 || quota.error)) {
      lastQuotaByProvider.set(provider, quota);
    }
    if (!quota) return;

    latestSnapshot = createStatusSnapshot(pi, ctx, { quota, subagentCost });
    requestRender?.();
  }

  function setSubagentCost(cost: number): void {
    subagentCost = cost;
    latestSnapshot = { ...latestSnapshot, subagentCost };
    requestRender?.();
  }

  function dispose(ctx: ExtensionContext): void {
    updateVersion++;
    clearInterval(tick);
    tick = undefined;
    lastCtx = undefined;
    shutdown.abort();
    shutdown = new AbortController();
    if (ctx.mode === "tui" && footerInstalled) {
      ctx.ui.setFooter(undefined);
      footerInstalled = false;
      requestRender = undefined;
    }
  }

  return { update, setSubagentCost, dispose };
}

async function resolveQuota(
  ctx: ExtensionContext,
  adapters: QuotaAdapter[],
  signal: AbortSignal,
): Promise<QuotaStatus | undefined> {
  const provider = ctx.model?.provider;
  const adapter = adapters.find(
    (candidate) =>
      candidate.provider === provider || provider?.includes(candidate.provider),
  );
  if (!adapter) return undefined;
  return adapter.getQuota({
    signal,
    baseUrl: ctx.model?.baseUrl,
    modelRegistry: ctx.modelRegistry,
  });
}

function alignStatusLine(left: string, right: string, width: number): string {
  if (!right) return truncateToWidth(left, width, "...");
  if (!left) {
    const fittedRight = truncateToWidth(right, width, "");
    return (
      " ".repeat(Math.max(0, width - visibleWidth(fittedRight))) + fittedRight
    );
  }

  const minPadding = 2;
  const rightWidth = visibleWidth(right);
  const fittedLeft = truncateToWidth(left, width, "...");
  const leftWidth = visibleWidth(fittedLeft);

  if (leftWidth + minPadding + rightWidth <= width) {
    return fittedLeft + " ".repeat(width - leftWidth - rightWidth) + right;
  }

  const availableForRight = Math.max(0, width - leftWidth - minPadding);
  const fittedRight = truncateToWidth(right, availableForRight, "");
  return (
    fittedLeft +
    " ".repeat(Math.max(0, width - leftWidth - visibleWidth(fittedRight))) +
    fittedRight
  );
}

function formatLocationLine(
  ctx: ExtensionContext,
  branch: string | null,
  muted: (text: string) => string,
): string {
  const cwd = formatCwdForFooter(
    ctx.cwd,
    process.env.HOME || process.env.USERPROFILE,
  );
  let line = muted(cwd);
  if (branch) line += ` (${branch})`;

  const sessionName = ctx.sessionManager.getSessionName();
  if (sessionName) line += muted(` • ${sessionName}`);

  return line;
}

function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;

  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  // `relative` alone can escape through `..`; reject those paths before abbreviating.
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));

  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export function createStatusSnapshot(
  pi: Pick<ExtensionAPI, "getThinkingLevel">,
  ctx: ExtensionContext,
  overrides: Pick<StatusSnapshot, "quota" | "subagentCost"> = {},
): StatusSnapshot {
  const totals = readSessionTotals(ctx);
  return {
    provider: ctx.model?.provider,
    model: ctx.model?.id,
    thinkingLevel: pi.getThinkingLevel(),
    context: readContextUsage(ctx),
    inputTokens: totals.input,
    outputTokens: totals.output,
    sessionCost: totals.cost,
    cacheHitRate: readCacheHitRate(ctx),
    ...overrides,
  };
}

function readContextUsage(ctx: ExtensionContext): StatusSnapshot["context"] {
  const usage = ctx.getContextUsage() as
    | { tokens: number | null; contextWindow?: number }
    | undefined;
  if (usage?.tokens == null) return undefined;
  return {
    tokens: usage.tokens,
    maxTokens: usage.contextWindow ?? ctx.model?.contextWindow,
  };
}

// Sum the active branch only, excluding messages from abandoned conversation branches.
function readSessionTotals(ctx: ExtensionContext): {
  input: number;
  output: number;
  cost: number;
} {
  let input = 0;
  let output = 0;
  let cost = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "assistant")
      continue;
    const usage = (entry.message as AssistantMessage).usage;
    input += usage?.input ?? 0;
    output += usage?.output ?? 0;
    cost += usage?.cost?.total ?? 0;
  }
  return { input, output, cost };
}

function readCacheHitRate(ctx: ExtensionContext): number | undefined {
  // Match Pi's default footer by showing the latest assistant response's cache ratio.
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message" || entry.message.role !== "assistant")
      continue;
    const usage = (entry.message as AssistantMessage).usage;
    if (!usage) continue;
    const promptTokens =
      (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    if (promptTokens > 0) return ((usage.cacheRead ?? 0) / promptTokens) * 100;
    break;
  }
  return undefined;
}
