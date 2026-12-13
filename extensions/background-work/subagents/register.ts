import { resolve } from "node:path";
import {
  type ExtensionAPI,
  getAgentDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import {
  SUBAGENT_COST_CHANNEL,
  type SubagentCostEvent,
} from "../../../lib/subagent-cost.ts";
import {
  installedUserPackage,
  loadAgents,
  type PackageLocator,
  unavailableReason,
} from "./agents.ts";
import { loadConfig } from "./config.ts";
import { Limiter } from "./limiter.ts";
import { combinedText, overrunText, renderDetails } from "./render.ts";
import { interruptedResults, savedRuns, validResults } from "./restore.ts";
import type { NamedSkill } from "./run.ts";
import { isActive, RunRegistry, type SubagentRun } from "./runs.ts";
import { findSession, pruneSessions } from "./sessions.ts";
import { statusTool, watchSubagentStatus } from "./status.ts";
import { stopTool } from "./stop.ts";
import { extensionTool, type ToolServices } from "./tool.ts";
import { inScope } from "./tools/scope.ts";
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
    .map(unavailableReason)
    .filter((notice): notice is string => notice !== undefined);
  // Tokens of background calls that may still deliver to this session.
  const pending = new Set<{ cancelled: boolean }>();
  const delivery: Delivery = {
    start() {
      const token = { cancelled: false };
      pending.add(token);
      return token;
    },
    deliver(token, details, { triggerTurn = true } = {}) {
      if (!pending.delete(token) || token.cancelled) return;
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
      if (!pending.has(token) || token.cancelled) return;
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
  // The newest recorded usage of each run on the current branch, by run ID.
  let usages = new Map<string, UsageStats>();
  let reportedCost: number | undefined;
  // The old runtime's pi is invalid after shutdown, while stopping children
  // still report events.
  let closed = false;
  const reportCost = () => {
    let cost = 0;
    for (const usage of usages.values()) cost += usage.cost;
    if (cost === reportedCost) return;
    reportedCost = cost;
    pi.events.emit(SUBAGENT_COST_CHANNEL, { cost } satisfies SubagentCostEvent);
  };
  const readBranchUsage = (entries: readonly unknown[]) => {
    usages = branchUsage(entries);
    reportCost();
  };
  const recordUsage = (result: AgentResult) => {
    if (closed || !result.id) return;
    const usage = { ...result.usage };
    pi.appendEntry<UsageEntryData>(USAGE_ENTRY_TYPE, { id: result.id, usage });
    usages.set(result.id, usage);
    reportCost();
  };
  // Pi offers the loaded skills to tools only through the agent start.
  let loadedSkills: NamedSkill[] = [];
  pi.on("before_agent_start", (event) => {
    loadedSkills = (event.systemPromptOptions.skills ?? []).map(
      ({ name, filePath }) => ({ name, filePath }),
    );
  });
  // Follows the user's setting, which the TUI also changes at runtime.
  const hideThinking = () => pi.getSettings().hideThinkingBlock === true;
  const services: ToolServices = {
    recordUsage,
    loadedSkills: () => loadedSkills,
    registry,
    delivery,
    hideThinking,
    limiter: new Limiter(config.maxConcurrency),
    enabledModels:
      SettingsManager.create(process.cwd(), getAgentDir()).getEnabledModels() ??
      [],
  };
  pi.registerTool(extensionTool(config, agents, services));
  pi.registerTool(statusTool(registry));
  pi.registerTool(stopTool(registry));

  pi.registerMessageRenderer<SubagentDetails>(
    RESULT_MESSAGE_TYPE,
    (message, options, theme) => {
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
      if (message.details && results.length) {
        container.addChild(
          renderDetails(
            { ...message.details, results },
            options.expanded,
            theme,
            {
              invalidate: () => {},
              hideThinking: hideThinking(),
            },
          ),
        );
      }
      return container;
    },
  );
  // The parent stays out of the files a running implementer may change,
  // whichever extension provides its edit and write tools.
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const input = event.input as { path?: unknown };
    if (typeof input.path !== "string") return;
    const target = resolve(ctx.cwd, input.path);
    for (const run of registry.list()) {
      const { scope, sessionId } = run.result;
      if (!scope || !isActive(run) || !inScope(target, scope)) continue;
      return {
        block: true,
        reason: `${input.path} is in the scope of running implementer ${sessionId}. Wait for its result, stop it, or change other files.`,
      };
    }
  });
  let disposeStatus: (() => void) | undefined;
  pi.on("session_shutdown", () => {
    closed = true;
    disposeStatus?.();
    disposeStatus = undefined;
    for (const token of pending) token.cancelled = true;
    pending.clear();
    for (const run of registry.list()) registry.stop(run);
  });

  pi.on("session_tree", (_event, ctx) => {
    readBranchUsage(ctx.sessionManager.getBranch());
  });

  // Background runs stop when their session closes. Their launches in this
  // branch have no result, so the model learns of them here, once: the
  // saved message pairs each launch with a result.
  const reportInterrupted = (runs: SubagentRun[]) => {
    const live = new Set(
      registry
        .list()
        .filter(isActive)
        .map((run) => run.result.runId),
    );
    const results = interruptedResults(
      runs.filter((run) => !live.has(run.result.runId)),
      (sessionId) => findSession(sessionId),
      (id) => usages.get(id),
    );
    if (!results.length) return;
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
  };

  let pruned = false;
  pi.on("session_start", (_event, ctx) => {
    for (const notice of unavailableNotices) ctx.ui.notify(notice, "warning");
    const branch = ctx.sessionManager.getBranch();
    readBranchUsage(branch);
    const runs = savedRuns(branch, RESULT_MESSAGE_TYPE);
    // A reload or a session switch starts with an empty registry.
    if (registry.list().length === 0) {
      for (const run of runs) registry.add(run);
    }
    reportInterrupted(runs);
    disposeStatus?.();
    disposeStatus =
      ctx.mode === "tui" ? watchSubagentStatus(registry, ctx.ui) : undefined;
    if (pruned) return;
    pruned = true;
    pruneSessions(config.sessionRetentionDays).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Subagent session cleanup failed: ${message}`, "warning");
    });
  });
  return { registry, hideThinking };
}
