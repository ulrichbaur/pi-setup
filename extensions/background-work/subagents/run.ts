import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionUIContext,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "../../../lib/is-record.ts";
import { canEdit, findAgent } from "./agents.ts";
import type { Limiter } from "./limiter.ts";
import { RpcChild, type RpcRecord } from "./rpc.ts";
import { RunStop, type SubagentRun } from "./runs.ts";
import {
  findSession,
  newSessionId,
  readSessionCwd,
  SESSIONS_DIR,
  type SessionTarget,
  sessionAgent,
  sessionArguments,
  sessionName,
} from "./sessions.ts";
import type { ThinkingLevelFor } from "./thinking.ts";
import { SCOPE_FLAG } from "./tools/scope.ts";
import {
  applyTranscriptEvent,
  contentText,
  emptyTranscript,
} from "./transcript.ts";
import { releaseTranscript } from "./transcript-view.ts";
import type { AgentDefinition, AgentResult, ToolEvent } from "./types.ts";
import { addUsage, emptyUsage } from "./usage.ts";

interface JsonEvent {
  type?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  args?: unknown;
  result?: unknown;
  message?: unknown;
}

function resolvePiInvocation(args: string[]): {
  command: string;
  args: string[];
} {
  const currentScript = process.argv[1];
  if (currentScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const runtime = basename(process.execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(runtime)
    ? { command: "pi", args }
    : { command: process.execPath, args };
}

export function pendingResult(
  agent: string,
  task: string,
  sessionId: string,
  runId?: string,
): AgentResult {
  return {
    agent,
    task,
    sessionId,
    id: runId ?? randomUUID(),
    ...(runId && { runId }),
    output: "",
    exitCode: -1,
    usage: emptyUsage(),
    progress: {
      status: "pending",
      recentTools: [],
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
    },
  };
}

function toolArgsPreview(args: unknown): string {
  if (!isRecord(args)) return "";
  for (const key of ["command", "path", "query", "url", "pattern"]) {
    if (typeof args[key] === "string") return String(args[key]).slice(0, 100);
  }
  return JSON.stringify(args).slice(0, 100);
}

// By call id: a model can run several tools at once.
const runningTools = new WeakMap<AgentResult, Map<string, ToolEvent>>();

function showLatestRunningTool(result: AgentResult): void {
  const latest = [...(runningTools.get(result)?.values() ?? [])].at(-1);
  result.progress.currentTool = latest?.tool;
  result.progress.currentToolArgs = latest?.args;
}

export function applyEvent(result: AgentResult, record: RpcRecord): void {
  const event = record as JsonEvent;
  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
  if (event.type === "tool_execution_start") {
    result.progress.toolCount += 1;
    let running = runningTools.get(result);
    if (!running) {
      running = new Map();
      runningTools.set(result, running);
    }
    running.set(callId, {
      tool: typeof event.toolName === "string" ? event.toolName : "tool",
      args: toolArgsPreview(event.args),
    });
    showLatestRunningTool(result);
    return;
  }
  if (event.type === "tool_execution_end") {
    const running = runningTools.get(result);
    const tool = running?.get(callId);
    if (tool) {
      running?.delete(callId);
      result.progress.recentTools.push(tool);
      result.progress.recentTools = result.progress.recentTools.slice(-20);
    }
    if (
      event.toolName === "ask_parent" &&
      isRecord(event.result) &&
      isRecord(event.result.details) &&
      typeof event.result.details.question === "string"
    ) {
      result.question = event.result.details.question;
    }
    showLatestRunningTool(result);
    return;
  }
  if (event.type === "auto_retry_end" && record.success === false) {
    result.progress.error =
      typeof record.finalError === "string"
        ? record.finalError
        : "Retries failed";
    return;
  }
  if (event.type !== "message_end" || !isRecord(event.message)) return;
  if (event.message.role !== "assistant") return;

  result.usage.turns += 1;
  // A turn after the question means the run went on without the answer.
  result.question = undefined;
  addUsage(result.usage, event.message.usage);
  if (typeof event.message.model === "string") {
    result.model = event.message.model;
  }
  const { errorMessage, stopReason } = event.message;
  if (
    typeof errorMessage === "string" ||
    stopReason === "error" ||
    stopReason === "aborted"
  ) {
    result.progress.error =
      typeof errorMessage === "string"
        ? errorMessage
        : `Agent stopped: ${String(stopReason)}`;
  } else {
    // A successful turn after a failed one means Pi's retry worked.
    result.progress.error = undefined;
  }
  const text = contentText(event.message.content);
  if (text) {
    result.output = text;
    result.progress.lastMessage = text
      .replace(/```[\s\S]*?```/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
  }
}

export function subagentToolSelectionArgs(tools: string[]): string[] {
  return tools.length > 0 ? ["--tools", tools.join(",")] : ["--no-tools"];
}

/**
 * Picks a run's model: the one the call asked for, else the first available
 * preference, else the parent's model.
 */
export function selectSubagentModel(
  requested: string | undefined,
  preferences: string[],
  availableModels: ReadonlySet<string>,
  parentModel: string | undefined,
): string | undefined {
  if (requested) return requested;
  return preferences.find((model) => availableModels.has(model)) ?? parentModel;
}

/**
 * Finds the loaded skills a task names. A name Pi has not loaded fails,
 * so a subagent never works without the method it was meant to use.
 */
export function namedSkills(
  names: readonly string[],
  loaded: readonly NamedSkill[],
): NamedSkill[] {
  return names.map((name) => {
    const skill = loaded.find((candidate) => candidate.name === name);
    if (!skill) {
      const known = loaded.map((candidate) => candidate.name).sort();
      throw new Error(
        known.length
          ? `Skill ${name} is not loaded. Loaded skills: ${known.join(", ")}`
          : `Skill ${name} is not loaded: Pi has no skills loaded`,
      );
    }
    return { name: skill.name, filePath: skill.filePath };
  });
}

/** Rejects a requested model that is malformed or has no credentials. */
export function assertAvailableModel(
  model: string,
  availableModels: ReadonlySet<string>,
  suggested: readonly string[],
): void {
  if (availableModels.has(model)) return;
  if (availableModels.size === 0) {
    throw new Error(
      `Model ${model} is not available: no model has credentials in Pi`,
    );
  }
  const options = suggested.filter((name) => availableModels.has(name));
  const shown = options.length ? options : [...availableModels].sort();
  throw new Error(
    `Model ${model} is not available. Use provider/id, for example: ${shown.join(", ")}`,
  );
}

export interface SubagentArgumentOptions {
  tools: string[];
  extensions: string[];
  skills: readonly NamedSkill[];
  // Absolute paths that an implementer's edit and write may change.
  scope?: readonly string[];
  systemPromptPath: string;
  model?: string;
  thinkingLevel?: string;
  sessionArgs: string[];
}

export function subagentArguments(options: SubagentArgumentOptions): string[] {
  const args = ["--mode", "rpc", ...options.sessionArgs];
  args.push("--no-skills", "--no-extensions");
  args.push(...subagentToolSelectionArgs(options.tools));
  for (const extension of options.extensions) {
    args.push("--extension", extension);
  }
  for (const skill of options.skills) {
    args.push("--skill", skill.filePath);
  }
  if (options.scope) {
    args.push(`--${SCOPE_FLAG}`, JSON.stringify(options.scope));
  }
  if (options.model) args.push("--model", options.model);
  if (options.thinkingLevel) args.push("--thinking", options.thinkingLevel);
  args.push("--append-system-prompt", options.systemPromptPath);
  return args;
}

export interface TaskRequest {
  agent?: string;
  task: string;
  cwd?: string;
  session?: string;
  model?: string;
  skills?: string[];
  scope?: string[];
  timeoutMs?: number;
}

/** A skill the parent named for a task, and the file Pi loaded it from. */
export interface NamedSkill {
  name: string;
  filePath: string;
}

/**
 * The prompt a child receives. Named skills come with the instruction
 * for skills written for a conversation with the user.
 */
export function taskMessage(
  task: string,
  skills: readonly NamedSkill[],
): string {
  if (!skills.length) return `Task: ${task}`;
  const names = skills.map((skill) => skill.name).join(", ");
  return [
    `Task: ${task}`,
    `Apply these skills: ${names}. Read each skill's instructions before you start.`,
    "Skills may describe a conversation with the user. Do their analysis steps and return the results; skip the discussion steps, which the parent handles.",
  ].join("\n\n");
}

interface RunPlan {
  agent: AgentDefinition;
  task: string;
  cwd: string;
  target: SessionTarget;
  model?: string;
  skills?: NamedSkill[];
  // Absolute paths; set for agents that edit files, which need a scope.
  scope?: string[];
}

/**
 * An agent that edits files needs a scope, resolved against the run's
 * working directory. Other agents take none.
 */
function planScope(
  agent: AgentDefinition,
  scope: string[] | undefined,
  cwd: string,
): string[] | undefined {
  if (!canEdit(agent)) {
    if (scope?.length) {
      throw new Error(
        `${agent.name} takes no scope; only implementer changes files`,
      );
    }
    return undefined;
  }
  if (!scope?.length) {
    throw new Error(
      `${agent.name} needs a scope: the files and directories it may change`,
    );
  }
  return scope.map((path) => resolve(cwd, path));
}

export function planRun(
  request: TaskRequest,
  agents: AgentDefinition[],
  defaultCwd: string,
  directory: string = SESSIONS_DIR,
): RunPlan {
  const { task, session } = request;
  if (!session) {
    if (!request.agent) throw new Error("Provide an agent or a session");
    const agent = findAgent(agents, request.agent);
    const cwd = request.cwd ?? defaultCwd;
    return {
      agent,
      task,
      model: request.model,
      scope: planScope(agent, request.scope, cwd),
      cwd,
      target: {
        kind: "new",
        id: newSessionId(agent.name),
        name: sessionName(agent.name, task),
      },
    };
  }

  const agentName = sessionAgent(session);
  if (!agentName) throw new Error(`Malformed subagent session id ${session}`);
  if (request.agent && request.agent !== agentName) {
    throw new Error(
      `Subagent session ${session} belongs to ${agentName}, not ${request.agent}`,
    );
  }
  if (request.cwd) {
    throw new Error(
      "cwd cannot be combined with session; a resumed subagent keeps its working directory",
    );
  }
  const path = findSession(session, directory);
  if (!path) {
    throw new Error(`Unknown subagent session ${session} in ${directory}`);
  }
  const agent = findAgent(agents, agentName);
  const cwd = readSessionCwd(path);
  return {
    agent,
    task,
    model: request.model,
    scope: planScope(agent, request.scope, cwd),
    cwd,
    target: { kind: "resume", id: session, path },
  };
}

export interface RunContext {
  parentModel: string | undefined;
  availableModels: ReadonlySet<string>;
  thinkingLevelFor: ThinkingLevelFor;
  // Records the run's usage so far, after each of its assistant messages.
  recordUsage: (result: AgentResult) => void;
  signal: AbortSignal | undefined;
  // The parent UI, or undefined when it has none.
  ui: ParentUI | undefined;
}

export type ParentUI = Pick<ExtensionUIContext, "notify">;

function forwardNotification(
  ui: ParentUI,
  request: RpcRecord,
  label: string,
): void {
  const type =
    request.notifyType === "warning" || request.notifyType === "error"
      ? request.notifyType
      : "info";
  const message = typeof request.message === "string" ? request.message : "";
  ui.notify(`${label}: ${message}`, type);
}

/**
 * A run that reached agent_settled keeps its answer when Pi then had to be
 * stopped: the session is complete, because Pi writes each entry at once.
 */
export function finalStatus(
  exitCode: number,
  settled: boolean,
  forcedStop: boolean,
  error: string | undefined,
): "completed" | "failed" {
  const exitedCleanly = exitCode === 0 || (settled && forcedStop);
  return exitedCleanly && !error ? "completed" : "failed";
}

class RunTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Subagent exceeded its ${timeoutMs} ms runtime limit`);
  }
}

/** A stop on request, as opposed to a timeout or a failure. */
function wasStopped(run: SubagentRun, context: RunContext): boolean {
  return (
    Boolean(context.signal?.aborted) ||
    run.stop.signal.reason instanceof RunStop
  );
}

function abortReason(
  run: SubagentRun,
  context: RunContext,
): string | undefined {
  if (context.signal?.aborted) return "Subagent was aborted";
  const { reason } = run.stop.signal;
  if (reason instanceof RunTimeout || reason instanceof RunStop)
    return reason.message;
  if (run.stop.signal.aborted) return "Stopped by the user";
  return undefined;
}

/**
 * Without onOverrun, a run stops at its budget. With it, the budget calls
 * onOverrun once, and the run stops at twice the budget.
 */
async function runAgent(
  plan: RunPlan,
  run: SubagentRun,
  context: RunContext,
  signal: AbortSignal,
  timeoutMs: number,
  onUpdate?: (result: AgentResult) => void,
  onOverrun?: (result: AgentResult) => void,
): Promise<AgentResult> {
  const { agent, task, cwd, target } = plan;
  const { parentModel, availableModels, thinkingLevelFor, recordUsage, ui } =
    context;
  const { result } = run;
  const selectedModel = selectSubagentModel(
    plan.model,
    agent.modelPreferences,
    availableModels,
    parentModel,
  );
  // Passed even on a resume, where Pi would otherwise keep the session's level.
  const thinkingLevel = selectedModel
    ? thinkingLevelFor(selectedModel, cwd)
    : undefined;
  result.model = selectedModel;
  result.thinkingLevel = thinkingLevel;
  result.progress.status = "running";
  result.cwd = cwd;
  result.live = emptyTranscript();
  if (target.kind === "resume") result.sessionFile = target.path;
  const startedAt = Date.now();
  run.startedAt = startedAt;
  if (result.runId) onUpdate?.(result);

  // Snapshots at the timeout: Pi's abort later ends the streaming message
  // with the same text, which would otherwise appear twice.
  let completed = "";
  let unfinished = "";
  const stopAt = (limitMs: number) => {
    completed = result.output;
    unfinished = contentText(result.live?.streaming?.content);
    run.stop.abort(new RunTimeout(limitMs));
  };
  let timer =
    timeoutMs > 0
      ? setTimeout(() => {
          if (!onOverrun) return stopAt(timeoutMs);
          result.progress.durationMs = Date.now() - startedAt;
          onOverrun(result);
          timer = setTimeout(() => stopAt(2 * timeoutMs), timeoutMs).unref();
        }, timeoutMs).unref()
      : undefined;
  let runSettled = false;
  let temporaryDirectory: string | undefined;
  try {
    signal.throwIfAborted();
    temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-subagent-"));
    const promptPath = join(temporaryDirectory, `${agent.name}.md`);
    await writeFile(promptPath, agent.systemPrompt, {
      encoding: "utf8",
      mode: 0o600,
    });
    signal.throwIfAborted();
    const invocation = resolvePiInvocation(
      subagentArguments({
        tools: agent.tools,
        extensions: agent.extensions,
        skills: plan.skills ?? [],
        scope: plan.scope,
        systemPromptPath: promptPath,
        model: selectedModel,
        thinkingLevel,
        sessionArgs: sessionArguments(target),
      }),
    );
    const child = new RpcChild(invocation.command, invocation.args, cwd);

    let settle = () => {};
    let settledRun = false;
    const settled = new Promise<void>((resolve) => {
      settle = () => {
        settledRun = true;
        resolve();
      };
    });
    child.onRecord((record) => {
      if (record.type === "agent_settled") {
        clearTimeout(timer);
        settle();
        return;
      }
      if (
        ui &&
        record.type === "extension_ui_request" &&
        record.method === "notify"
      ) {
        forwardNotification(ui, record, target.id);
      }
      applyEvent(result, record);
      if (
        record.type === "message_end" &&
        isRecord(record.message) &&
        record.message.role === "assistant"
      ) {
        recordUsage(result);
      }
      if (result.live) applyTranscriptEvent(result.live, record);
      result.progress.durationMs = Date.now() - startedAt;
      onUpdate?.(result);
    });

    const abort = () => void child.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      const data = await child.send({
        type: "prompt",
        message: taskMessage(task, plan.skills ?? []),
      });
      const disposition = isRecord(data) ? data.disposition : undefined;
      if (disposition !== "started") {
        throw new Error(
          `Subagent did not start a run (${String(disposition)})`,
        );
      }
      const finished = await Promise.race([
        settled.then(() => true),
        child.exited.then(() => false),
      ]);
      if (!finished) {
        throw new Error(
          `Subagent exited before finishing${child.stderr() ? `: ${child.stderr()}` : ""}`,
        );
      }
    } catch (error) {
      result.progress.error ??=
        error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      result.exitCode = await child.close();
    }
    result.sessionFile =
      target.kind === "resume" ? target.path : findSession(target.id);
    const forced = child.forcedStop;
    if (forced && settledRun) {
      const detail = child.stderr() ? `: ${child.stderr()}` : "";
      result.progress.warning = `Pi did not exit after the run and was stopped with ${forced}${detail}`;
    } else if (
      result.exitCode !== 0 &&
      !result.progress.error &&
      child.stderr()
    ) {
      result.progress.error = child.stderr();
    }
    runSettled = settledRun;
  } finally {
    clearTimeout(timer);
    if (temporaryDirectory)
      await rm(temporaryDirectory, { recursive: true, force: true });
  }
  result.progress.error = abortReason(run, context) ?? result.progress.error;

  result.progress.durationMs = Date.now() - startedAt;
  if (run.stop.signal.reason instanceof RunTimeout) {
    result.progress.status = "timed_out";
    result.output = [
      completed,
      unfinished && `Unfinished message:\n${unfinished}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    result.question = undefined;
  } else if (wasStopped(run, context)) {
    result.progress.status = "stopped";
    result.output ||= `${result.progress.error}.`;
  } else {
    result.progress.status = finalStatus(
      result.exitCode,
      runSettled,
      result.progress.warning !== undefined,
      result.progress.error,
    );
    if (!result.output && result.progress.error) {
      result.output = `Error: ${result.progress.error}`;
    }
  }
  const truncated = truncateHead(result.output, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  result.output = truncated.content;
  if (truncated.truncated) result.output += "\n\n[Subagent output truncated]";
  if (result.live) {
    releaseTranscript([...result.live.messages, result.live.streaming]);
  }
  result.live = undefined;
  onUpdate?.(result);
  return result;
}

/**
 * A run that throws becomes a failed result,
 * so every run reaches a final status.
 */
export async function runAll(
  plans: RunPlan[],
  runs: SubagentRun[],
  limiter: Limiter,
  context: RunContext,
  update: () => void,
  timeouts: number[] = [],
): Promise<AgentResult[]> {
  return Promise.all(
    plans.map((plan, index) =>
      runOne(plan, runs[index], limiter, context, update, timeouts[index]),
    ),
  );
}

export async function runOne(
  plan: RunPlan,
  run: SubagentRun,
  limiter: Limiter,
  context: RunContext,
  update: () => void,
  timeoutMs = 0,
  onOverrun?: (result: AgentResult) => void,
): Promise<AgentResult> {
  const signal = context.signal
    ? AbortSignal.any([context.signal, run.stop.signal])
    : run.stop.signal;
  try {
    await limiter.run(
      () => runAgent(plan, run, context, signal, timeoutMs, update, onOverrun),
      signal,
    );
  } catch (error) {
    const { result, startedAt } = run;
    const timedOut = run.stop.signal.reason instanceof RunTimeout;
    const stopped = !timedOut && wasStopped(run, context);
    if (result.live)
      releaseTranscript([...result.live.messages, result.live.streaming]);
    result.live = undefined;
    result.progress.status = timedOut
      ? "timed_out"
      : stopped
        ? "stopped"
        : "failed";
    if (startedAt !== undefined)
      result.progress.durationMs = Date.now() - startedAt;
    result.progress.error =
      abortReason(run, context) ??
      (error instanceof Error ? error.message : String(error));
    if (stopped) result.output ||= `${result.progress.error}.`;
    else if (!timedOut) result.output ||= `Error: ${result.progress.error}`;
  }
  update();
  return run.result;
}
