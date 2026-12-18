import { type ExtensionContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

import { formatCost } from "../../../lib/subagent-cost.ts";
import { MS_PER_MINUTE, MS_PER_SECOND } from "../../../lib/units.ts";
import { type TranscriptDisplay, transcriptView } from "./transcript-view.ts";
import type { AgentResult, SubagentDetails } from "./types.ts";

const TASK_PREVIEW_CHARS = 160;
const RECENT_TOOLS_SHOWN = 5;

function formatTokens(value: number): string {
  return value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`;
}

function formatDuration(milliseconds: number): string {
  return milliseconds < MS_PER_MINUTE
    ? `${(milliseconds / MS_PER_SECOND).toFixed(1)}s`
    : `${Math.floor(milliseconds / MS_PER_MINUTE)}m ${Math.floor((milliseconds % MS_PER_MINUTE) / MS_PER_SECOND)}s`;
}

export type Theme = ExtensionContext["ui"]["theme"];

export function statusIcon(result: AgentResult, theme: Theme): string {
  switch (result.progress.status) {
    case "running": {
      return theme.fg("warning", "⟳");
    }
    case "pending": {
      return theme.fg("dim", "○");
    }
    case "completed": {
      return theme.fg("success", "✓");
    }
    // A single-width clock: the run ran out of time and may have partial output.
    case "timed_out": {
      return theme.fg("warning", "◷");
    }
    // A stop on request or by Pi closing is neither success nor failure.
    case "stopped":
    case "interrupted": {
      return theme.fg("muted", "■");
    }
    default: {
      return theme.fg("error", "✗");
    }
  }
}

/** The status as words, for lists. */
export function statusLabel(result: AgentResult): string {
  return result.progress.status.replaceAll("_", " ");
}

const STATUS_HEADINGS: Partial<Record<AgentResult["progress"]["status"], string>> = {
  failed: " (FAILED)",
  timed_out: " (TIMED OUT)",
  stopped: " (STOPPED)",
  interrupted: " (INTERRUPTED)",
};

function renderAgent(
  result: AgentResult,
  expanded: boolean,
  theme: Theme,
  display: TranscriptDisplay,
): Container {
  const container = new Container();
  container.addChild(new Text(headerText(result, theme), 0, 0));
  if (expanded) {
    const { transcript, unavailable } = readTranscript(result, display);
    // The transcript starts with the task, so it needs no task line.
    if (transcript) {
      container.addChild(transcript);
      addFooter(container, result, theme);
      return container;
    }
    if (unavailable) {
      container.addChild(
        new Text(theme.fg("warning", `Transcript unavailable: ${unavailable}`), 0, 0),
      );
    }
  }
  const task = expanded
    ? result.task
    : result.task.replaceAll(/\s+/gu, " ").slice(0, TASK_PREVIEW_CHARS);
  container.addChild(new Text(theme.fg("dim", `Task: ${task}`), 0, 0));
  addTools(container, result, theme, expanded);
  addOutput(container, result, theme, expanded);
  addFooter(container, result, theme, expanded);
  return container;
}

/** The status, agent, model, counts, cost, and session id of a run. */
function headerText(result: AgentResult, theme: Theme): string {
  const tokens = result.usage.input + result.usage.output;
  return `${statusIcon(result, theme)} ${theme.fg("toolTitle", theme.bold(result.agent))} ${theme.fg("dim", `${modelLabel(result)}${result.progress.toolCount} tools · ${formatTokens(tokens)} tok · ${formatDuration(result.progress.durationMs)}${result.usage.cost > 0 ? ` · ${formatCost(result.usage.cost)}` : ""} · ${result.sessionId}`)}`;
}

/** The run's transcript, or the reason it cannot be read. */
function readTranscript(
  result: AgentResult,
  display: TranscriptDisplay,
): { transcript?: Container; unavailable?: string } {
  try {
    return { transcript: transcriptView(result, display) };
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) };
  }
}

/** Adds the run's recent tools and the tool it is running. */
function addTools(
  container: Container,
  result: AgentResult,
  theme: Theme,
  expanded: boolean,
): void {
  const tools = expanded
    ? result.progress.recentTools
    : result.progress.recentTools.slice(-RECENT_TOOLS_SHOWN);
  for (const tool of tools) {
    container.addChild(new Text(theme.fg("muted", `  ${tool.tool}: ${tool.args}`), 0, 0));
  }
  if (result.progress.currentTool) {
    container.addChild(
      new Text(
        theme.fg(
          "warning",
          `▸ ${result.progress.currentTool}: ${result.progress.currentToolArgs ?? ""}`,
        ),
        0,
        0,
      ),
    );
  }
}

/** Adds the output of an ended run when expanded, else its latest message. */
function addOutput(
  container: Container,
  result: AgentResult,
  theme: Theme,
  expanded: boolean,
): void {
  if (expanded && result.output && result.progress.status !== "running") {
    container.addChild(new Spacer(1));
    if (result.progress.status === "timed_out") {
      container.addChild(new Text(theme.fg("warning", "Partial output:"), 0, 0));
    }
    container.addChild(new Markdown(result.output, 0, 0, getMarkdownTheme()));
  } else if (result.progress.lastMessage) {
    container.addChild(new Text(theme.fg("text", result.progress.lastMessage), 0, 0));
  }
}

function addFooter(
  container: Container,
  result: AgentResult,
  theme: Theme,
  showSession = true,
): void {
  if (result.progress.error) {
    container.addChild(new Text(theme.fg("error", `Error: ${result.progress.error}`), 0, 0));
  }
  if (result.progress.warning) {
    container.addChild(new Text(theme.fg("warning", `Warning: ${result.progress.warning}`), 0, 0));
  }
  if (result.question) {
    container.addChild(
      new Text(theme.fg("warning", `? Asks the parent: ${result.question}`), 0, 0),
    );
  }
  if (showSession && result.sessionFile) {
    container.addChild(new Text(theme.fg("dim", `Session: ${result.sessionFile}`), 0, 0));
  }
}

/** The run's model id and thinking level, ending in a separator, or "". */
function modelLabel(result: AgentResult): string {
  if (!result.model) {
    return "";
  }
  const id = result.model.slice(result.model.indexOf("/") + 1);
  return `${id}${result.thinkingLevel ? ` ${result.thinkingLevel}` : ""} · `;
}

/** The text the parent model receives for one subagent run. */
export function resultText(result: AgentResult): string {
  let text = result.output || (result.question ? "" : "(no output)");
  if (result.progress.status === "timed_out") {
    text = `Timed out: ${result.progress.error ?? "Runtime limit reached"}.${result.output ? `\n\nPartial output:\n${result.output}` : ""}`;
  }
  if (result.question) {
    text += `${text ? "\n\n" : ""}The subagent asks: ${result.question}\nAnswer it by continuing the subagent: call subagent with session ${result.sessionId} and your answer as the task.`;
  }
  if (result.sessionFile) {
    text += `\n\nSession: ${result.sessionId}`;
  }
  if (result.runId) {
    text += `\n\nRun ID: ${result.runId}`;
  }
  return text;
}

/** The text the parent model receives for one tool call's runs. */
export function combinedText(details: SubagentDetails): string {
  if (details.mode === "single") {
    return resultText(details.results[0]);
  }
  return details.results
    .map(
      (result) =>
        `## ${result.agent}${STATUS_HEADINGS[result.progress.status] ?? ""}\n\n${resultText(result)}`,
    )
    .join("\n\n---\n\n");
}

/** The text the parent model receives when a run passes its budget. */
export function overrunText(result: AgentResult, budgetMs: number): string {
  const { currentTool, currentToolArgs, recentTools, toolCount } = result.progress;
  const last = recentTools.at(-1);
  let activity = "It has not used a tool yet";
  if (currentTool) {
    activity = `It has used ${toolCount} tools and is running ${currentTool}: ${currentToolArgs ?? ""}`;
  } else if (last) {
    activity = `It has used ${toolCount} tools, the last was ${last.tool}: ${last.args}`;
  }
  return [
    `Background subagent ${result.agent} (${result.sessionId}, run ID: ${result.runId}) has run ${formatDuration(result.progress.durationMs)}, past its ${formatDuration(budgetMs)} budget, and keeps running.`,
    `${activity.trim()}.`,
    `It stops at ${formatDuration(2 * budgetMs)} with its partial output.`,
    `If it is stuck or no longer needed, stop it with subagent_stop and runId ${result.runId}. Otherwise its result arrives when it ends; do not poll.`,
  ].join("\n");
}

export function backgroundText(results: AgentResult[]): string {
  const ids = results.map((result) => `${result.sessionId} (run ID: ${result.runId})`).join(", ");
  return `Started in the background: ${ids}. Each run sends a message when it ends; if your next step needs a result, end your turn without a tool call. Use subagent_status for an on-demand check, not to poll for results. The user can follow it with /tasks.`;
}

export function renderDetails(
  details: SubagentDetails,
  expanded: boolean,
  theme: Theme,
  display: TranscriptDisplay,
): Container {
  const container = new Container();
  if (details.background) {
    for (const result of details.results) {
      container.addChild(
        new Text(
          `${theme.fg("accent", "⇢")} ${theme.fg("toolTitle", theme.bold(result.agent))} ${theme.fg("dim", `${result.sessionId} started in the background`)}`,
          0,
          0,
        ),
      );
      container.addChild(
        new Text(
          theme.fg(
            "dim",
            `Task: ${result.task.replaceAll(/\s+/gu, " ").slice(0, TASK_PREVIEW_CHARS)}`,
          ),
          0,
          0,
        ),
      );
    }
    container.addChild(new Text(theme.fg("dim", "Follow it with /tasks."), 0, 0));
    return container;
  }
  if (details.mode === "parallel") {
    const done = details.results.filter((item) => item.progress.status === "completed").length;
    container.addChild(
      new Text(
        theme.fg("toolTitle", theme.bold(`parallel ${done}/${details.results.length}`)),
        0,
        0,
      ),
    );
    container.addChild(new Spacer(1));
  }
  details.results.forEach((item, index) => {
    container.addChild(renderAgent(item, expanded, theme, display));
    if (index < details.results.length - 1) {
      container.addChild(new Spacer(1));
    }
  });
  return container;
}
