import { isRecord } from "../../../lib/is-record.ts";
import { isActive, type SubagentRun } from "./runs.ts";
import { type AgentResult, RESULT_MESSAGE_TYPE, type UsageStats } from "./types.ts";

const SUBAGENT_TOOL = "subagent";

/** The results in saved details that match today's result shape. */
export function validResults(details: unknown): AgentResult[] {
  if (!isRecord(details) || !Array.isArray(details.results)) {
    return [];
  }
  return details.results.filter(
    (result): result is AgentResult =>
      isRecord(result) &&
      typeof result.agent === "string" &&
      typeof result.task === "string" &&
      typeof result.sessionId === "string" &&
      isRecord(result.progress),
  );
}

/**
 * Identifies one run's result, saved or live, without object identity.
 * A result saved without an ID has no key.
 */
export function resultKey(result: AgentResult): string | undefined {
  return result.id ?? result.runId;
}

function finishedRun(result: AgentResult): SubagentRun {
  return { result, stop: new AbortController() };
}

/**
 * The results to report for background launches that never delivered,
 * because their session closed. `sessionFile` finds the subagent's session
 * file: a run with one can be continued and shows that file as its
 * transcript. `recordedUsage` gives the run's newest recorded usage.
 */
export function interruptedResults(
  runs: readonly SubagentRun[],
  sessionFile: (sessionId: string) => string | undefined,
  recordedUsage: (id: string) => UsageStats | undefined,
): AgentResult[] {
  const results: AgentResult[] = [];
  for (const run of runs) {
    if (!run.undelivered) {
      continue;
    }
    const { result } = run;
    const { sessionId } = result;
    const path = sessionFile(sessionId);
    const usage = (result.id && recordedUsage(result.id)) || result.usage;
    const hint = path
      ? `Interrupted: the session closed before this run ended, by quitting Pi, /reload, or a session switch. Its subagent session ${sessionId} is saved. To finish the work, call subagent with that session and a follow-up task.`
      : "Interrupted: the session closed before this run ended, by quitting Pi, /reload, or a session switch. No subagent session was saved, so it cannot be continued. Launch it again if you still need it.";
    results.push({
      ...result,
      ...(path && { sessionFile: path }),
      usage,
      output: hint,
      progress: { ...result.progress, lastMessage: hint },
    });
  }
  return results;
}

/**
 * The runs saved in the branch, oldest first. A restored run is never
 * active: one still pending or running ended when its session closed.
 */
export function savedRuns(entries: readonly unknown[]): SubagentRun[] {
  const runs: SubagentRun[] = [];
  const undelivered = new Map<string, SubagentRun>();
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const { message } = entry;
    if (
      entry.type === "message" &&
      isRecord(message) &&
      message.role === "toolResult" &&
      message.toolName === SUBAGENT_TOOL
    ) {
      addLaunches(runs, undelivered, message.details);
    } else if (entry.type === "custom_message" && entry.customType === RESULT_MESSAGE_TYPE) {
      addDeliveries(runs, undelivered, entry.details);
    }
  }
  markInterrupted(runs);
  return runs;
}

/** Adds the runs of a subagent tool result. */
function addLaunches(
  runs: SubagentRun[],
  undelivered: Map<string, SubagentRun>,
  details: unknown,
): void {
  const background = isRecord(details) && details.background === true;
  for (const result of validResults(details)) {
    const id = result.runId;
    const run = {
      ...finishedRun({ ...result }),
      undelivered: background && Boolean(id),
    };
    runs.push(run);
    if (background && id) {
      undelivered.set(id, run);
    }
  }
}

/** Adds delivered results, each in place of its launch's placeholder. */
function addDeliveries(
  runs: SubagentRun[],
  undelivered: Map<string, SubagentRun>,
  details: unknown,
): void {
  for (const result of validResults(details)) {
    const id = result.runId;
    const placeholder = id ? undelivered.get(id) : undefined;
    if (id && placeholder) {
      runs.splice(runs.indexOf(placeholder), 1);
      undelivered.delete(id);
    }
    runs.push(finishedRun(result));
  }
}

/**
 * A run read back from a saved session cannot still run in this process.
 * That covers launches whose result never arrived, with or without a run ID.
 */
function markInterrupted(runs: readonly SubagentRun[]): void {
  for (const run of runs) {
    if (!isActive(run)) {
      continue;
    }
    run.result.progress = {
      ...run.result.progress,
      status: "interrupted",
      error: "Interrupted when its session closed",
    };
  }
}
