import { resolve } from "node:path";

import { type ExtensionAPI, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";

import { SUBAGENT_COST_CHANNEL, type SubagentCostEvent } from "../../../lib/subagent-cost.ts";
import {
  installedUserPackage,
  loadAgents,
  type PackageLocator,
  unavailableReason,
} from "./agents.ts";
import { loadConfig, type SubagentConfig } from "./config.ts";
import { Limiter } from "./limiter.ts";
import { combinedText, overrunText, renderDetails } from "./render.ts";
import { interruptedResults, savedRuns, validResults } from "./restore.ts";
import type { NamedSkill } from "./run.ts";
import { isActive, RunRegistry, type SubagentRun } from "./runs.ts";
import { findSession, pruneSessions } from "./sessions.ts";
import { statusTool, watchSubagentStatus } from "./status.ts";
import { stopTool } from "./stop.ts";
import { extensionTool, type ToolServices } from "./tool.ts";
import { EDITING_TOOLS, inScope } from "./tools/scope.ts";
import {
  type AgentResult,
  type Delivery,
  OVERRUN_MESSAGE_TYPE,
  RESULT_MESSAGE_TYPE,
  type SubagentDetails,
  type UsageStats,
} from "./types.ts";
import { branchUsage, USAGE_ENTRY_TYPE, type UsageEntryData } from "./usage.ts";

/** What the background-work view needs from the subagent feature. */
export interface SubagentsHandle {
  registry: RunRegistry;
  hideThinking: () => boolean;
}

export function registerSubagents(
  pi: ExtensionAPI,
  registry: RunRegistry = new RunRegistry(),
  locate: PackageLocator = installedUserPackage,
): SubagentsHandle {
  const config = loadConfig();
  const agents = loadAgents(config, locate);
  const unavailableNotices = agents
    .map((agent) => unavailableReason(agent))
    .filter((notice): notice is string => notice !== undefined);
  // Tokens of background calls that may still deliver to this session.
  const pending = new Set<{ cancelled: boolean }>();
  const delivery = createDelivery(pi, pending);
  const usage = usageTracker(pi);
  const loadedSkills = trackLoadedSkills(pi);
  // Follows the user's setting, which the TUI also changes at runtime.
  const hideThinking = () => pi.getSettings().hideThinkingBlock === true;
  const services: ToolServices = {
    recordUsage: usage.record,
    loadedSkills,
    registry,
    delivery,
    hideThinking,
    limiter: new Limiter(config.maxConcurrency),
    enabledModels: SettingsManager.create(process.cwd(), getAgentDir()).getEnabledModels() ?? [],
  };
  pi.registerTool(extensionTool(config, agents, services));
  pi.registerTool(statusTool(registry));
  pi.registerTool(stopTool(registry));
  registerResultRenderer(pi, hideThinking);
  registerScopeGuard(pi, registry);
  registerSessionEvents(pi, { config, registry, delivery, pending, usage, unavailableNotices });
  return { registry, hideThinking };
}

function createDelivery(pi: ExtensionAPI, pending: Set<{ cancelled: boolean }>): Delivery {
  return {
    start() {
      const token = { cancelled: false };
      pending.add(token);
      return token;
    },
    deliver(token, details, { triggerTurn = true } = {}) {
      if (!pending.delete(token) || token.cancelled) {
        return;
      }
      pi.sendMessage(
        {
          customType: RESULT_MESSAGE_TYPE,
          content: `${details.interrupted ? "Background subagent interrupted" : "Background subagent result"}:\n\n${combinedText(details)}`,
          display: true,
          details,
        },
        { triggerTurn, deliverAs: "steer" },
      );
    },
    overrun(token, result, budgetMs) {
      if (!pending.has(token) || token.cancelled) {
        return;
      }
      pi.sendMessage(
        {
          customType: OVERRUN_MESSAGE_TYPE,
          content: overrunText(result, budgetMs),
          display: true,
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    },
  };
}

/** Keeps the usage of the runs on the current branch, and reports their total cost. */
interface UsageTracker {
  readBranch: (entries: readonly unknown[]) => void;
  record: (result: AgentResult) => void;
  recorded: (id: string) => UsageStats | undefined;
  close: () => void;
}

function usageTracker(pi: ExtensionAPI): UsageTracker {
  // The newest recorded usage of each run on the current branch, by run ID.
  let usages = new Map<string, UsageStats>();
  let reportedCost: number | undefined;
  // The old runtime's pi is invalid after shutdown, while stopping children
  // still report events.
  let closed = false;
  const reportCost = () => {
    let cost = 0;
    for (const usage of usages.values()) {
      cost += usage.cost;
    }
    if (cost === reportedCost) {
      return;
    }
    reportedCost = cost;
    pi.events.emit(SUBAGENT_COST_CHANNEL, { cost } satisfies SubagentCostEvent);
  };
  return {
    readBranch: (entries) => {
      usages = branchUsage(entries);
      reportCost();
    },
    record: (result) => {
      if (closed || !result.id) {
        return;
      }
      const usage = { ...result.usage };
      pi.appendEntry<UsageEntryData>(USAGE_ENTRY_TYPE, { id: result.id, usage });
      usages.set(result.id, usage);
      reportCost();
    },
    recorded: (id) => usages.get(id),
    close: () => {
      closed = true;
    },
  };
}

// Pi offers the loaded skills to tools only through the agent start.
function trackLoadedSkills(pi: ExtensionAPI): () => readonly NamedSkill[] {
  let loadedSkills: NamedSkill[] = [];
  pi.on("before_agent_start", (event) => {
    loadedSkills = (event.systemPromptOptions.skills ?? []).map(({ name, filePath }) => ({
      name,
      filePath,
    }));
  });
  return () => loadedSkills;
}

function registerResultRenderer(pi: ExtensionAPI, hideThinking: () => boolean): void {
  pi.registerMessageRenderer<SubagentDetails>(RESULT_MESSAGE_TYPE, (message, options, theme) => {
    const container = new Container();
    container.addChild(
      new Text(
        theme.fg(
          "toolTitle",
          theme.bold(
            message.details?.interrupted
              ? "Background subagent interrupted"
              : "Background subagent finished",
          ),
        ),
        0,
        0,
      ),
    );
    // Saved details may come from an older version of this extension.
    const results = validResults(message.details);
    if (message.details && results.length > 0) {
      container.addChild(
        renderDetails({ ...message.details, results }, options.expanded, theme, {
          invalidate: () => {},
          hideThinking: hideThinking(),
        }),
      );
    }
    return container;
  });
}

// The parent stays out of the files a running implementer may change,
// whichever extension provides its edit and write tools.
function registerScopeGuard(pi: ExtensionAPI, registry: RunRegistry): void {
  pi.on("tool_call", (event, ctx) => {
    if (!EDITING_TOOLS.has(event.toolName)) {
      return;
    }
    const input = event.input as { path?: unknown };
    if (typeof input.path !== "string") {
      return;
    }
    const target = resolve(ctx.cwd, input.path);
    for (const run of registry.list()) {
      const { scope, sessionId } = run.result;
      if (!scope || !isActive(run) || !inScope(target, scope)) {
        continue;
      }
      return {
        block: true,
        reason: `${input.path} is in the scope of running implementer ${sessionId}. Wait for its result, stop it, or change other files.`,
      };
    }
  });
}

interface SessionEventServices {
  config: SubagentConfig;
  registry: RunRegistry;
  delivery: Delivery;
  pending: Set<{ cancelled: boolean }>;
  usage: UsageTracker;
  unavailableNotices: readonly string[];
}

function registerSessionEvents(
  pi: ExtensionAPI,
  { config, registry, delivery, pending, usage, unavailableNotices }: SessionEventServices,
): void {
  let disposeStatus: (() => void) | undefined;
  pi.on("session_shutdown", () => {
    usage.close();
    disposeStatus?.();
    disposeStatus = undefined;
    for (const token of pending) {
      token.cancelled = true;
    }
    pending.clear();
    for (const run of registry.list()) {
      registry.stop(run);
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    usage.readBranch(ctx.sessionManager.getBranch());
  });

  // Pi binds a fresh instance for each session, so this runs once, with an
  // empty registry.
  pi.on("session_start", (_event, ctx) => {
    for (const notice of unavailableNotices) {
      ctx.ui.notify(notice, "warning");
    }
    const branch = ctx.sessionManager.getBranch();
    usage.readBranch(branch);
    const runs = savedRuns(branch);
    for (const run of runs) {
      registry.add(run);
    }
    reportInterrupted(runs, delivery, usage);
    if (ctx.mode === "tui") {
      disposeStatus = watchSubagentStatus(registry, ctx.ui);
    }
    pruneSessions(config.sessionRetentionDays).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Subagent session cleanup failed: ${message}`, "warning");
    });
  });
}

/**
 * Background runs stop when their session closes. Their launches in this
 * branch have no result, so the model learns of them here, once: the
 * saved message pairs each launch with a result.
 */
function reportInterrupted(runs: SubagentRun[], delivery: Delivery, usage: UsageTracker): void {
  const results = interruptedResults(
    runs,
    (sessionId) => findSession(sessionId),
    (id) => usage.recorded(id),
  );
  if (results.length === 0) {
    return;
  }
  const token = delivery.start();
  // Sent after session_start returns, like the shell-task notices.
  setImmediate(() =>
    delivery.deliver(
      token,
      {
        mode: results.length > 1 ? "parallel" : "single",
        results,
        interrupted: true,
      },
      { triggerTurn: false },
    ),
  );
}
