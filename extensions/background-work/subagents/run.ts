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
import { RunStopError, type SubagentRun } from "./runs.ts";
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
import { settingsThinkingLevel } from "./thinking.ts";
import { SCOPE_FLAG } from "./tools/scope.ts";
import { releaseTranscript } from "./transcript-view.ts";
import { applyTranscriptEvent, contentText, emptyTranscript } from "./transcript.ts";
import type { AgentDefinition, AgentResult, ToolEvent } from "./types.ts";
import { addUsage, emptyUsage } from "./usage.ts";

const MAX_ARGS_CHARS = 100;
const MAX_RECENT_TOOLS = 20;
/** How much of a run's latest message, output, or error a preview keeps. */
export const PREVIEW_CHARS = 240;

function resolvePiInvocation(args: string[]): {
  command: string;
  args: string[];
} {
  const [, currentScript] = process.argv;
  if (currentScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const runtime = basename(process.execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/u.test(runtime)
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
  if (!isRecord(args)) {
    return "";
  }
  for (const key of ["command", "path", "query", "url", "pattern"]) {
    if (typeof args[key] === "string") {
      return String(args[key]).slice(0, MAX_ARGS_CHARS);
    }
  }
  return JSON.stringify(args).slice(0, MAX_ARGS_CHARS);
}

// By call id: a model can run several tools at once.
const runningTools = new WeakMap<AgentResult, Map<string, ToolEvent>>();

function showLatestRunningTool(result: AgentResult): void {
  const latest = [...(runningTools.get(result)?.values() ?? [])].at(-1);
  result.progress.currentTool = latest?.tool;
  result.progress.currentToolArgs = latest?.args;
}

export function applyEvent(result: AgentResult, event: RpcRecord): void {
  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
  if (event.type === "tool_execution_start") {
    startTool(result, callId, event);
    return;
  }
  if (event.type === "tool_execution_end") {
    endTool(result, callId, event);
    return;
  }
  if (event.type === "auto_retry_end" && event.success === false) {
    result.progress.error =
      typeof event.finalError === "string" ? event.finalError : "Retries failed";
    return;
  }
  if (event.type !== "message_end" || !isRecord(event.message)) {
    return;
  }
  if (event.message.role !== "assistant") {
    return;
  }
  applyAssistantMessage(result, event.message);
}

function runningToolsOf(result: AgentResult): Map<string, ToolEvent> {
  const running = runningTools.get(result) ?? new Map<string, ToolEvent>();
  runningTools.set(result, running);
  return running;
}

function startTool(result: AgentResult, callId: string, event: RpcRecord): void {
  result.progress.toolCount += 1;
  runningToolsOf(result).set(callId, {
    tool: typeof event.toolName === "string" ? event.toolName : "tool",
    args: toolArgsPreview(event.args),
  });
  showLatestRunningTool(result);
}

function endTool(result: AgentResult, callId: string, event: RpcRecord): void {
  const running = runningTools.get(result);
  const tool = running?.get(callId);
  if (tool) {
    running?.delete(callId);
    result.progress.recentTools.push(tool);
    result.progress.recentTools = result.progress.recentTools.slice(-MAX_RECENT_TOOLS);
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
}

function applyAssistantMessage(result: AgentResult, message: Record<string, unknown>): void {
  result.usage.turns += 1;
  // A turn after the question means the run went on without the answer.
  result.question = undefined;
  addUsage(result.usage, message.usage);
  if (typeof message.model === "string") {
    result.model = message.model;
  }
  const { errorMessage, stopReason } = message;
  if (typeof errorMessage === "string" || stopReason === "error" || stopReason === "aborted") {
    result.progress.error =
      typeof errorMessage === "string" ? errorMessage : `Agent stopped: ${String(stopReason)}`;
  } else {
    // A successful turn after a failed one means Pi's retry worked.
    result.progress.error = undefined;
  }
  const text = contentText(message.content);
  if (text) {
    result.output = text;
    result.progress.lastMessage = text
      .replaceAll(/```[\s\S]*?```/gu, "")
      .replaceAll(/\s+/gu, " ")
      .trim()
      .slice(0, PREVIEW_CHARS);
  }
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
  if (requested) {
    return requested;
  }
  return preferences.find((model) => availableModels.has(model)) ?? parentModel;
}

/**
 * Finds the loaded skills a task names. A name Pi has not loaded fails,
 * so a subagent never works without the method it was meant to use.
 */
export function namedSkills(names: readonly string[], loaded: readonly NamedSkill[]): NamedSkill[] {
  return names.map((name) => {
    const skill = loaded.find((candidate) => candidate.name === name);
    if (!skill) {
      const known = loaded.map((candidate) => candidate.name).toSorted();
      throw new Error(
        known.length > 0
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
  if (availableModels.has(model)) {
    return;
  }
  if (availableModels.size === 0) {
    throw new Error(`Model ${model} is not available: no model has credentials in Pi`);
  }
  const options = suggested.filter((name) => availableModels.has(name));
  const shown = options.length > 0 ? options : [...availableModels].toSorted();
  throw new Error(
    `Model ${model} is not available. Use provider/id, for example: ${shown.join(", ")}`,
  );
}

interface SubagentArgumentOptions {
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
  const args = [
    "--mode",
    "rpc",
    ...options.sessionArgs,
    "--no-skills",
    "--no-extensions",
    ...(options.tools.length > 0 ? ["--tools", options.tools.join(",")] : ["--no-tools"]),
  ];
  for (const extension of options.extensions) {
    args.push("--extension", extension);
  }
  for (const skill of options.skills) {
    args.push("--skill", skill.filePath);
  }
  if (options.scope) {
    args.push(`--${SCOPE_FLAG}`, JSON.stringify(options.scope));
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.thinkingLevel) {
    args.push("--thinking", options.thinkingLevel);
  }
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
export function taskMessage(task: string, skills: readonly NamedSkill[]): string {
  if (skills.length === 0) {
    return `Task: ${task}`;
  }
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
      throw new Error(`${agent.name} takes no scope; only implementer changes files`);
    }
    return undefined;
  }
  if (!scope?.length) {
    throw new Error(`${agent.name} needs a scope: the files and directories it may change`);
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
    if (!request.agent) {
      throw new Error("Provide an agent or a session");
    }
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
  if (!agentName) {
    throw new Error(`Malformed subagent session id ${session}`);
  }
  if (request.agent && request.agent !== agentName) {
    throw new Error(`Subagent session ${session} belongs to ${agentName}, not ${request.agent}`);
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
  // Records the run's usage so far, after each of its assistant messages.
  recordUsage: (result: AgentResult) => void;
  signal: AbortSignal | undefined;
  // The parent UI, or undefined when it has none.
  ui: ParentUI | undefined;
}

export type ParentUI = Pick<ExtensionUIContext, "notify">;

/** The time limit of one run and the callbacks that follow it. */
interface RunOptions {
  /** The time limit in milliseconds, or 0 for none. */
  timeoutMs: number;
  /** Called whenever the run's result changes. */
  onUpdate: (result: AgentResult) => void;
  /** Called at the time limit instead of stopping the run, which then stops at twice the limit. */
  onOverrun?: (result: AgentResult) => void;
}

function forwardNotification(ui: ParentUI, request: RpcRecord, label: string): void {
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

class RunTimeoutError extends Error {
  override name = "RunTimeoutError";
  constructor(timeoutMs: number) {
    super(`Subagent exceeded its ${timeoutMs} ms runtime limit`);
  }
}

/** A stop on request, as opposed to a timeout or a failure. */
function wasStopped(run: SubagentRun, context: RunContext): boolean {
  return Boolean(context.signal?.aborted) || run.stop.signal.reason instanceof RunStopError;
}

function abortReason(run: SubagentRun, context: RunContext): string | undefined {
  if (context.signal?.aborted) {
    return "Subagent was aborted";
  }
  const { reason } = run.stop.signal;
  if (reason instanceof RunTimeoutError || reason instanceof RunStopError) {
    return reason.message;
  }
  return undefined;
}

/** A run's time limit, and the output it saved when the limit stopped the run. */
interface Deadline {
  /** Cancels the pending timer. */
  clear: () => void;
  /** The output saved at the timeout, or "" before one. */
  savedOutput: () => string;
}

/** The state that the phases of one run share. */
interface ActiveRun {
  plan: RunPlan;
  run: SubagentRun;
  context: RunContext;
  signal: AbortSignal;
  onUpdate: (result: AgentResult) => void;
  model: string | undefined;
  thinkingLevel: string | undefined;
  startedAt: number;
  deadline: Deadline;
  // Whether the child reported agent_settled.
  settled: boolean;
}

async function runAgent(
  plan: RunPlan,
  run: SubagentRun,
  context: RunContext,
  signal: AbortSignal,
  options: RunOptions,
): Promise<AgentResult> {
  const { result } = run;
  const { model, thinkingLevel, startedAt } = startRun(plan, run, context, options.onUpdate);
  const active: ActiveRun = {
    plan,
    run,
    context,
    signal,
    onUpdate: options.onUpdate,
    model,
    thinkingLevel,
    startedAt,
    deadline: startDeadline(run, startedAt, options),
    settled: false,
  };
  let temporaryDirectory: string | undefined;
  try {
    signal.throwIfAborted();
    temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-subagent-"));
    const promptPath = join(temporaryDirectory, `${plan.agent.name}.md`);
    await writeFile(promptPath, plan.agent.systemPrompt, {
      encoding: "utf8",
      mode: 0o600,
    });
    signal.throwIfAborted();
    await runChild(active, promptPath);
  } finally {
    active.deadline.clear();
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
  finishRun(
    run,
    context,
    result.progress.error,
    finalStatus(
      result.exitCode,
      active.settled,
      result.progress.warning !== undefined,
      result.progress.error,
    ),
    active.deadline.savedOutput(),
  );
  options.onUpdate(result);
  return result;
}

/** Picks the run's model and thinking level, and marks the run as running. */
function startRun(
  plan: RunPlan,
  run: SubagentRun,
  context: RunContext,
  onUpdate: (result: AgentResult) => void,
): Pick<ActiveRun, "model" | "thinkingLevel" | "startedAt"> {
  const { agent, cwd, target } = plan;
  const { result } = run;
  const model = selectSubagentModel(
    plan.model,
    agent.modelPreferences,
    context.availableModels,
    context.parentModel,
  );
  // Passed even on a resume, where Pi would otherwise keep the session's level.
  const thinkingLevel = model ? settingsThinkingLevel(model, cwd) : undefined;
  result.model = model;
  result.thinkingLevel = thinkingLevel;
  result.progress.status = "running";
  result.cwd = cwd;
  result.live = emptyTranscript();
  if (target.kind === "resume") {
    result.sessionFile = target.path;
  }
  const startedAt = Date.now();
  run.startedAt = startedAt;
  if (result.runId) {
    onUpdate(result);
  }
  return { model, thinkingLevel, startedAt };
}

/**
 * Without onOverrun, a run stops at its budget. With it, the budget calls
 * onOverrun once, and the run stops at twice the budget.
 */
function startDeadline(
  run: SubagentRun,
  startedAt: number,
  { timeoutMs, onOverrun }: RunOptions,
): Deadline {
  const { result } = run;
  // Snapshots at the timeout: Pi's abort later ends the streaming message
  // with the same text, which would otherwise appear twice.
  let completed = "";
  let unfinished = "";
  const stopAt = (limitMs: number) => {
    completed = result.output;
    unfinished = contentText(result.live?.streaming?.content);
    run.stop.abort(new RunTimeoutError(limitMs));
  };
  let timer =
    timeoutMs > 0
      ? setTimeout(() => {
          if (!onOverrun) {
            return stopAt(timeoutMs);
          }
          result.progress.durationMs = Date.now() - startedAt;
          onOverrun(result);
          timer = setTimeout(() => stopAt(2 * timeoutMs), timeoutMs).unref();
        }, timeoutMs).unref()
      : undefined;
  return {
    clear: () => clearTimeout(timer),
    savedOutput: () =>
      [completed, unfinished && `Unfinished message:\n${unfinished}`].filter(Boolean).join("\n\n"),
  };
}

/** Runs the task in a Pi child process until the child has exited. */
async function runChild(active: ActiveRun, promptPath: string): Promise<void> {
  const { plan, run, signal } = active;
  const { result } = run;
  const invocation = resolvePiInvocation(
    subagentArguments({
      tools: plan.agent.tools,
      extensions: plan.agent.extensions,
      skills: plan.skills ?? [],
      scope: plan.scope,
      systemPromptPath: promptPath,
      model: active.model,
      thinkingLevel: active.thinkingLevel,
      sessionArgs: sessionArguments(plan.target),
    }),
  );
  const child = new RpcChild(invocation.command, invocation.args, plan.cwd);

  const settled = Promise.withResolvers<void>();
  child.onRecord((record) => applyRecord(active, record, () => settled.resolve()));

  const abort = () => void child.abort();
  if (signal.aborted) {
    abort();
  } else {
    signal.addEventListener("abort", abort, { once: true });
  }
  try {
    await promptChild(child, taskMessage(plan.task, plan.skills ?? []), settled.promise);
  } catch (error) {
    result.progress.error ??= error instanceof Error ? error.message : String(error);
  } finally {
    active.deadline.clear();
    signal.removeEventListener("abort", abort);
    result.exitCode = await child.close();
  }
  recordExit(active, child);
}

/** Applies one record from the child to the run's result. */
function applyRecord(active: ActiveRun, record: RpcRecord, onSettled: () => void): void {
  const { result } = active.run;
  const { ui, recordUsage } = active.context;
  if (record.type === "agent_settled") {
    active.deadline.clear();
    active.settled = true;
    onSettled();
    return;
  }
  if (ui && record.type === "extension_ui_request" && record.method === "notify") {
    forwardNotification(ui, record, active.plan.target.id);
  }
  applyEvent(result, record);
  if (
    record.type === "message_end" &&
    isRecord(record.message) &&
    record.message.role === "assistant"
  ) {
    recordUsage(result);
  }
  if (result.live) {
    applyTranscriptEvent(result.live, record);
  }
  result.progress.durationMs = Date.now() - active.startedAt;
  active.onUpdate(result);
}

/** Sends the task, and waits until the child settles or exits. */
async function promptChild(
  child: RpcChild,
  message: string,
  settled: Promise<void>,
): Promise<void> {
  const data = await child.send({ type: "prompt", message });
  const disposition = isRecord(data) ? data.disposition : undefined;
  if (disposition !== "started") {
    throw new Error(`Subagent did not start a run (${String(disposition)})`);
  }
  const finished = await Promise.race([settled.then(() => true), child.exited.then(() => false)]);
  if (!finished) {
    throw new Error(
      `Subagent exited before finishing${child.stderr() ? `: ${child.stderr()}` : ""}`,
    );
  }
}

/** Records the child's session file, and a forced stop or its stderr. */
function recordExit(active: ActiveRun, child: RpcChild): void {
  const { target } = active.plan;
  const { result } = active.run;
  result.sessionFile = target.kind === "resume" ? target.path : findSession(target.id);
  const forced = child.forcedStop;
  if (forced && active.settled) {
    const detail = child.stderr() ? `: ${child.stderr()}` : "";
    result.progress.warning = `Pi did not exit after the run and was stopped with ${forced}${detail}`;
  } else if (result.exitCode !== 0 && !result.progress.error && child.stderr()) {
    result.progress.error = child.stderr();
  }
}

/**
 * Gives an ended run its final status, error, and output, and frees its
 * transcript. A timeout or a stop decides the status first; otherwise the
 * run ends as `ended`. `timeoutOutput` is the output saved at a timeout.
 */
function finishRun(
  run: SubagentRun,
  context: RunContext,
  error: string | undefined,
  ended: "completed" | "failed",
  timeoutOutput?: string,
): void {
  const { result } = run;
  result.progress.error = abortReason(run, context) ?? error;
  if (run.startedAt !== undefined) {
    result.progress.durationMs = Date.now() - run.startedAt;
  }
  if (run.stop.signal.reason instanceof RunTimeoutError) {
    result.progress.status = "timed_out";
    if (timeoutOutput !== undefined) {
      result.output = timeoutOutput;
      result.question = undefined;
    }
  } else if (wasStopped(run, context)) {
    result.progress.status = "stopped";
    result.output ||= `${result.progress.error}.`;
  } else {
    result.progress.status = ended;
    if (result.progress.error) {
      result.output ||= `Error: ${result.progress.error}`;
    }
  }
  const truncated = truncateHead(result.output, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  result.output = truncated.content;
  if (truncated.truncated) {
    result.output += "\n\n[Subagent output truncated]";
  }
  if (result.live) {
    releaseTranscript([...result.live.messages, result.live.streaming]);
  }
  result.live = undefined;
}

/**
 * A run that throws becomes a failed result,
 * so every run reaches a final status.
 */
export async function runOne(
  plan: RunPlan,
  run: SubagentRun,
  limiter: Limiter,
  context: RunContext,
  options: RunOptions,
): Promise<AgentResult> {
  const signal = context.signal
    ? AbortSignal.any([context.signal, run.stop.signal])
    : run.stop.signal;
  try {
    await limiter.run(() => runAgent(plan, run, context, signal, options), signal);
  } catch (error) {
    finishRun(run, context, error instanceof Error ? error.message : String(error), "failed");
  }
  options.onUpdate(run.result);
  return run.result;
}
