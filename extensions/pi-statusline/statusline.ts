/** Maintains the TUI footer and derives its session data from Pi's runtime context. */

import { isAbsolute, relative, resolve, sep } from "node:path";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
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
  update: (ctx: ExtensionContext) => Promise<void>;
  setSubagentCost: (cost: number) => void;
  dispose: (ctx: ExtensionContext) => void;
};

export function createStatuslineRuntime(
  pi: ExtensionAPI,
  adapters: QuotaAdapter[],
): StatuslineRuntime {
  const lastQuotaByProvider = new Map<string, QuotaStatus>();
  let latestSnapshot: StatusSnapshot = {};
  // Reported by the subagents extension; kept across snapshot rebuilds.
  let subagentCost: number | undefined;
  let updateVersion = 0;
  let lastCtx: ExtensionContext | undefined;
  let refreshedResetAt = 0;
  // Quota requests outlive the turn that triggered them; only shutdown cancels them.
  const shutdown = new AbortController();
  const footer = createFooterHost(() => latestSnapshot, onTick);

  // Redraw countdowns, and refresh once when a shown window has reset.
  function onTick(): void {
    footer.requestRender();
    const latest = latestPassedReset(latestSnapshot, Date.now());
    if (latest > refreshedResetAt && lastCtx) {
      refreshedResetAt = latest;
      void update(lastCtx);
    }
  }

  async function update(ctx: ExtensionContext): Promise<void> {
    // TUI-only: the footer is the sole display surface.
    if (!ctx.hasUI || ctx.mode !== "tui") {
      return;
    }

    lastCtx = ctx;
    const provider = ctx.model?.provider;
    const version = ++updateVersion;

    // Replace Pi's default footer immediately; quota I/O must not block the
    // statusline's model, context, and session details from becoming visible.
    latestSnapshot = createStatusSnapshot(pi, ctx, {
      quota: provider ? lastQuotaByProvider.get(provider) : undefined,
      subagentCost,
    });
    footer.install(ctx);
    footer.requestRender();

    const quota = await resolveQuota(ctx, adapters, shutdown.signal).catch(() => undefined);
    // A model/session event may have started a newer update while quota I/O was pending.
    if (version !== updateVersion) {
      return;
    }
    // Keep the last usable reading visible while a refresh is temporarily unavailable.
    if (!quota) {
      return;
    }
    if (provider) {
      lastQuotaByProvider.set(provider, quota);
    }

    latestSnapshot = createStatusSnapshot(pi, ctx, { quota, subagentCost });
    footer.requestRender();
  }

  function setSubagentCost(cost: number): void {
    subagentCost = cost;
    latestSnapshot = { ...latestSnapshot, subagentCost };
    footer.requestRender();
  }

  // Pi discards this runtime after shutdown, so nothing is reset for reuse.
  function dispose(ctx: ExtensionContext): void {
    updateVersion++;
    footer.stopTick();
    lastCtx = undefined;
    shutdown.abort();
    footer.remove(ctx);
  }

  return { update, setSubagentCost, dispose };
}

/** The latest reset time among the snapshot's windows that has passed, or 0. */
function latestPassedReset(snapshot: StatusSnapshot, now: number): number {
  const passed = (snapshot.quota?.windows ?? [])
    .map((window) => window.resetsAt?.getTime() ?? 0)
    .filter((time) => time > 0 && time <= now);
  return Math.max(0, ...passed);
}

type FooterHost = {
  install: (ctx: ExtensionContext) => void;
  requestRender: () => void;
  stopTick: () => void;
  remove: (ctx: ExtensionContext) => void;
};

// Pi owns one footer; install it once and render the latest snapshot on each draw.
function createFooterHost(snapshot: () => StatusSnapshot, onTick: () => void): FooterHost {
  let footerInstalled = false;
  let requestRender: (() => void) | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;

  function install(ctx: ExtensionContext): void {
    if (footerInstalled || ctx.mode !== "tui") {
      return;
    }
    footerInstalled = true;
    tick = setInterval(onTick, TICK_MS);
    // The timer only serves the footer; it must not keep Pi running.
    tick.unref?.();
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestRender = () => tui.requestRender();
      const unsubscribe = footerData.onBranchChange?.(() => tui.requestRender());
      return {
        invalidate() {},
        render(width: number): string[] {
          return renderFooter({ ctx, theme, footerData }, snapshot(), width);
        },
        dispose() {
          unsubscribe?.();
          if (requestRender) {
            requestRender = undefined;
          }
        },
      };
    });
  }

  function remove(ctx: ExtensionContext): void {
    if (ctx.mode === "tui" && footerInstalled) {
      ctx.ui.setFooter(undefined);
      requestRender = undefined;
    }
  }

  return {
    install,
    requestRender: () => requestRender?.(),
    stopTick: () => clearInterval(tick),
    remove,
  };
}

type FooterSources = {
  ctx: ExtensionContext;
  theme: Theme;
  footerData: ReadonlyFooterDataProvider;
};

function renderFooter(
  { ctx, theme, footerData }: FooterSources,
  snapshot: StatusSnapshot,
  width: number,
): string[] {
  const pad = width > 1 ? " " : "";
  const avail = width > 1 ? width - 1 : width;
  const styles = footerStyles(theme);
  const stats = formatStatusStats(snapshot, styles);
  const model = formatModelStatus(snapshot, styles);
  const latestLine = alignStatusLine(stats, model, avail);
  const latestQuotaLine = formatQuotaLine(snapshot, styles);
  const lines: string[] = [
    pad +
      truncateToWidth(
        formatLocationLine(ctx, footerData.getGitBranch(), (text) => theme.fg("muted", text)),
        avail,
        theme.fg("muted", "..."),
      ),
    pad + latestLine,
  ];
  const quota = truncateToWidth(latestQuotaLine, avail, "");
  if (quota) {
    lines.push(pad + quota);
  }
  const statuses = formatExtensionStatuses(footerData, theme);
  if (statuses) {
    lines.push(pad + truncateToWidth(statuses, avail, "..."));
  }
  return lines;
}

function footerStyles(theme: Theme): StatuslineStyles {
  return {
    dim: (text) => theme.fg("muted", text),
    accent: (text) => theme.fg("accent", text),
    success: (text) => theme.fg("success", text),
    warning: (text) => theme.fg("warning", text),
    error: (text) => theme.fg("error", text),
  };
}

function formatExtensionStatuses(footerData: ReadonlyFooterDataProvider, theme: Theme): string {
  return (
    [...footerData.getExtensionStatuses()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([, text]) => text.replaceAll(/\s+/gu, " ").trim())
      .filter(Boolean)
      // Statuses use "·" inside, so a different mark separates them.
      .join(theme.fg("muted", " │ "))
  );
}

async function resolveQuota(
  ctx: ExtensionContext,
  adapters: QuotaAdapter[],
  signal: AbortSignal,
): Promise<QuotaStatus | undefined> {
  const provider = ctx.model?.provider;
  const adapter = adapters.find((candidate) => provider?.includes(candidate.provider));
  if (!adapter) {
    return undefined;
  }
  return adapter.getQuota({
    signal,
    baseUrl: ctx.model?.baseUrl,
    modelRegistry: ctx.modelRegistry,
  });
}

function alignStatusLine(left: string, right: string, width: number): string {
  if (!right) {
    return truncateToWidth(left, width, "...");
  }
  if (!left) {
    const fittedRight = truncateToWidth(right, width, "");
    return " ".repeat(Math.max(0, width - visibleWidth(fittedRight))) + fittedRight;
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
  const cwd = formatCwdForFooter(ctx.cwd, process.env.HOME || process.env.USERPROFILE);
  let line = muted(cwd);
  if (branch) {
    line += ` (${branch})`;
  }

  const sessionName = ctx.sessionManager.getSessionName();
  if (sessionName) {
    line += muted(` • ${sessionName}`);
  }

  return line;
}

function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) {
    return cwd;
  }

  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  // `relative` alone can escape through `..`; reject those paths before abbreviating.
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));

  if (!isInsideHome) {
    return cwd;
  }
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export function createStatusSnapshot(
  pi: Pick<ExtensionAPI, "getThinkingLevel">,
  ctx: ExtensionContext,
  overrides: Pick<StatusSnapshot, "quota" | "subagentCost"> = {},
): StatusSnapshot {
  const totals = readBranchUsage(ctx);
  return {
    provider: ctx.model?.provider,
    model: ctx.model?.id,
    thinkingLevel: pi.getThinkingLevel(),
    context: readContextUsage(ctx),
    inputTokens: totals.input,
    outputTokens: totals.output,
    sessionCost: totals.cost,
    cacheHitRate: totals.cacheHitRate,
    ...overrides,
  };
}

function readContextUsage(ctx: ExtensionContext): StatusSnapshot["context"] {
  const usage = ctx.getContextUsage();
  if (usage?.tokens == null) {
    return undefined;
  }
  return { tokens: usage.tokens, maxTokens: usage.contextWindow };
}

/**
 * Sums token use and cost over the active branch only, excluding abandoned
 * branches. The cache-hit rate is the latest assistant response's, as in
 * Pi's default footer.
 */
function readBranchUsage(ctx: ExtensionContext): {
  input: number;
  output: number;
  cost: number;
  cacheHitRate: number | undefined;
} {
  let input = 0;
  let output = 0;
  let cost = 0;
  const usages = ctx.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? [(entry.message as AssistantMessage).usage]
        : [],
    );
  for (const usage of usages) {
    input += usage?.input ?? 0;
    output += usage?.output ?? 0;
    cost += usage?.cost?.total ?? 0;
  }
  const latest = usages.findLast((usage) => usage !== undefined);
  const promptTokens = (latest?.input ?? 0) + (latest?.cacheRead ?? 0) + (latest?.cacheWrite ?? 0);
  const cacheHitRate =
    promptTokens > 0 ? ((latest?.cacheRead ?? 0) / promptTokens) * 100 : undefined;
  return { input, output, cost, cacheHitRate };
}
