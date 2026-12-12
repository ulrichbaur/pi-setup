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
import { combinedText, renderDetails } from "./render.ts";
import {
  interruptedResults,
  resultKey,
  savedRuns,
  validResults,
} from "./restore.ts";
import { isActive, RunRegistry, type SubagentRun } from "./runs.ts";
import { findSession, pruneSessions } from "./sessions.ts";
import { statusTool, watchSubagentStatus } from "./status.ts";
import { stopTool } from "./stop.ts";
import { extensionTool, type ToolServices } from "./tool.ts";
import {
  type Delivery,
  RESULT_MESSAGE_TYPE,
  type SubagentDetails,
} from "./types.ts";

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
  };
  // Follows the user's setting, which the TUI also changes at runtime.
  const hideThinking = () => pi.getSettings().hideThinkingBlock === true;
  const services: ToolServices = {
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
  let disposeStatus: (() => void) | undefined;
  pi.on("session_shutdown", () => {
    // The old runtime's pi is invalid after shutdown, while stopping children
    // still report events.
    unsubscribeCost();
    disposeStatus?.();
    disposeStatus = undefined;
    for (const token of pending) token.cancelled = true;
    pending.clear();
    for (const run of registry.list()) registry.stop(run);
  });

  let savedCost = 0;
  let savedKeys = new Set<string>();
  let reportedCost: number | undefined;
  const reportCost = () => {
    const unsaved = registry
      .list()
      .filter((run) => !savedKeys.has(resultKey(run.result)))
      .reduce((sum, run) => sum + run.result.usage.cost, 0);
    const cost = savedCost + unsaved;
    if (cost === reportedCost) return;
    reportedCost = cost;
    pi.events.emit(SUBAGENT_COST_CHANNEL, { cost } satisfies SubagentCostEvent);
  };
  const branchRuns = (entries: readonly unknown[]) => {
    const runs = savedRuns(entries, RESULT_MESSAGE_TYPE);
    // A result can appear twice when a message is both saved and pending.
    const costs = new Map(
      runs
        .filter((run) => !run.undelivered)
        .map((run) => [resultKey(run.result), run.result.usage.cost]),
    );
    savedKeys = new Set(costs.keys());
    savedCost = [...costs.values()].reduce((sum, cost) => sum + cost, 0);
    reportCost();
    return runs;
  };
  const unsubscribeCost = registry.subscribe(reportCost);
  pi.on("session_tree", (_event, ctx) => {
    branchRuns(ctx.sessionManager.getBranch());
  });
  pi.on("message_end", (event, ctx) => {
    const message = event.message as {
      role?: string;
      toolName?: string;
      customType?: string;
      details?: unknown;
    };
    // Pi saves a message after extensions see its message_end, so the
    // message joins the saved entries here.
    let entry: unknown;
    if (message.role === "toolResult" && message.toolName === "subagent") {
      entry = { type: "message", message };
    } else if (
      message.role === "custom" &&
      message.customType === RESULT_MESSAGE_TYPE
    ) {
      entry = {
        type: "custom_message",
        customType: message.customType,
        details: message.details,
      };
    }
    if (entry) branchRuns([...ctx.sessionManager.getBranch(), entry]);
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
    const runs = branchRuns(ctx.sessionManager.getBranch());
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
