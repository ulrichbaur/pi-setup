import { join, resolve, sep } from "node:path";

import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { MS_PER_SECOND } from "../../../lib/units.ts";
import { watchTaskFooter } from "./footer.ts";
import { sendTaskNotice } from "./notices.ts";
import { handOver, type JobRegistry, takeOver } from "./registry.ts";
import { DEFAULT_TIMEOUT_MS, type Job, jobDir, MAX_TIMER_MS, sessionDir } from "./runner.ts";
import { outputTail, taskStatus } from "./status.ts";
import { STOP_WAIT_MS, stopTask, stopText } from "./stop.ts";
import {
  displayJobId,
  interruptedTasks,
  markNoticeSent,
  sessionTasks,
  type TaskRow,
  terminalText,
} from "./task-store.ts";

const storageRoot = () => join(getAgentDir(), "background-tasks");

/** What the background-work view needs from the task feature. */
export interface TasksHandle {
  registry: JobRegistry;
  /** The directory that holds every session's job records. */
  root: () => string;
}

const TASK_TOOLS = new Set(["task_start", "task_stop", "task_status"]);

const NO_NOTICE_TEXT =
  "Background tasks run only in the terminal and in RPC mode, where a notice reports a job's end. In print and JSON mode, Pi exits after its answer and stops every job, so run the command with bash instead.";

/**
 * Pi stays open in the terminal and in RPC mode, so job ends are announced
 * there. Print and JSON mode exit after the answer.
 */
function announces(mode: string): boolean {
  return mode === "tui" || mode === "rpc";
}

/** The path prefix of the session's job folders, or why the session ID cannot have any. */
function sessionPrefix(root: string, sessionId: string): string | Error {
  try {
    return `${sessionDir(root, sessionId)}${sep}`;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Sends a notice about the rows; resolves to false when the runtime closed before it could. */
type Announce = (rows: TaskRow[], sessionId: string, triggerTurn: boolean) => Promise<boolean>;

/** What a session's task wiring shares with the handlers it registers. */
interface TaskSession {
  ctx: ExtensionContext;
  registry: JobRegistry;
  root: string;
  sessionId: string;
  announce: Announce;
  /** Whether this runtime has shut down. */
  closed: () => boolean;
  /** Runs `scan` after this runtime's earlier scans for interrupted jobs. */
  queueScan: (scan: () => Promise<void>) => void;
}

function registerStartTool(pi: ExtensionAPI, registry: JobRegistry): void {
  pi.registerTool({
    name: "task_start",
    label: "Background task",
    description:
      "Submit a non-interactive /bin/sh command to run in the background. Returns a job ID and output log path without waiting for the command to finish. A notice with the job's outcome and the end of its output arrives as a message when the job ends. The job stops when Pi exits or the session closes. Requires a saved session.",
    promptSnippet: "Start a shell command in the background and return its log path",
    promptGuidelines: [
      "After task_start, continue with work that does not depend on the job. When nothing else is left, end your turn with a short reply that says what you are waiting for, and call no tool: the job's notice starts a new turn.",
      "Do not poll task_status or run sleep to wait for a job. Never assume a job's result before its notice arrives.",
    ],
    parameters: Type.Object(
      {
        command: Type.String({
          minLength: 1,
          description: "Shell command to run without terminal input.",
        }),
        label: Type.Optional(Type.String({ description: "Short name for the job." })),
        cwd: Type.Optional(
          Type.String({
            description:
              "Working directory, absolute or relative to the session working directory. Defaults to the session working directory.",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: MAX_TIMER_MS,
            description: `Maximum runtime in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS} (30 minutes). Use 0 only for jobs intended to run until stopped with task_stop.`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Background task launch was cancelled");
      }
      if (!announces(ctx.mode)) {
        throw new Error(NO_NOTICE_TEXT);
      }
      if (!ctx.sessionManager.getSessionFile()) {
        throw new Error(
          "Background tasks require a saved Pi session, which keeps the job's history and log.",
        );
      }
      const root = storageRoot();
      const sessionId = ctx.sessionManager.getSessionId();
      const { job } = await registry.start(root, sessionId, {
        command: params.command,
        label: params.label,
        cwd: params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd,
        timeoutMs: params.timeoutMs === 0 ? null : params.timeoutMs,
      });
      const logPath = join(jobDir(root, sessionId, job.id), "output.log");
      return {
        content: [
          {
            type: "text",
            text: `Submitted background job ${job.id}.\nOutput log: ${logPath}\nIts notice arrives when it ends; if your next step needs the result, end your turn without a tool call.`,
          },
        ],
        details: { jobId: job.id, logPath },
      };
    },
  });
}

function registerStopTool(pi: ExtensionAPI, registry: JobRegistry): void {
  pi.registerTool({
    name: "task_stop",
    label: "Stop background task",
    description: `Stop a background job of this session by job ID or unique prefix. Waits up to ${STOP_WAIT_MS / MS_PER_SECOND} seconds for the job to end and reports its final state.`,
    promptSnippet: "Stop a background shell command started with task_start",
    parameters: Type.Object(
      {
        jobId: Type.String({
          minLength: 1,
          description: "Job ID from task_start, or a unique prefix of it.",
        }),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!announces(ctx.mode)) {
        throw new Error(NO_NOTICE_TEXT);
      }
      if (!ctx.sessionManager.getSessionFile()) {
        throw new Error("Background tasks require a saved Pi session.");
      }
      const outcome = await stopTask(
        registry,
        storageRoot(),
        ctx.sessionManager.getSessionId(),
        params.jobId,
        { signal },
      );
      return {
        content: [{ type: "text", text: stopText(outcome) }],
        details: { jobId: outcome.job.id, state: outcome.job.state },
      };
    },
  });
}

function registerStatusTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "task_status",
    label: "Background task status",
    description:
      "List the background jobs of this session, or inspect one by job ID or unique prefix. One job includes the last lines of its log. Returns immediately without consuming completion notices. Use on demand, not to poll for results.",
    promptSnippet: "Check the state of background shell commands",
    parameters: Type.Object(
      {
        jobId: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Job ID from task_start, or a unique prefix of it.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!announces(ctx.mode)) {
        throw new Error(NO_NOTICE_TEXT);
      }
      if (!ctx.sessionManager.getSessionFile()) {
        throw new Error("Background tasks require a saved Pi session.");
      }
      const jobs = await taskStatus(storageRoot(), ctx.sessionManager.getSessionId(), params.jobId);
      return {
        content: [
          {
            type: "text",
            text:
              jobs.length > 0
                ? JSON.stringify(jobs, null, 2)
                : "No background jobs in this session.",
          },
        ],
        details: jobs,
      };
    },
  });
}

// Each notice names the job by its shortest unique ID prefix
// and ends with the tail of its log.
function createAnnouncer(pi: ExtensionAPI, closed: () => boolean): Announce {
  return async (rows, sessionId, triggerTurn) => {
    if (closed()) {
      return false;
    }
    const snapshot = await sessionTasks(storageRoot(), sessionId);
    const tails = await Promise.all(rows.map((row) => outputTail(row.dir)));
    if (closed()) {
      return false;
    }
    sendTaskNotice(
      pi,
      rows.map((row, i) => ({
        row,
        shortId: displayJobId(row.job.id, snapshot),
        tail: tails[i],
      })),
      triggerTurn,
    );
    return true;
  };
}

/** Announces each job of the session that ends; returns the disposer. */
function announceJobEnds(session: TaskSession, own: string): () => void {
  const { ctx, registry, sessionId, announce, closed } = session;
  return registry.onEnd((job: Job, dir: string) => {
    if (!dir.startsWith(own)) {
      return;
    }
    const row = { job, state: job.state, dir };
    // A stop was requested on purpose, so it does not wake the agent.
    void announce([row], sessionId, job.state !== "stopped").catch((error: unknown) => {
      if (closed()) {
        return;
      }
      ctx.ui.notify(`Background task notice failed: ${terminalText(String(error))}`, "error");
    });
  });
}

/** Marks and announces the jobs this session's last run cut off. */
function announceInterrupted(session: TaskSession): void {
  const { ctx, registry, root, sessionId, announce, closed } = session;
  session.queueScan(() =>
    interruptedTasks(root, sessionId, (id) => registry.owns(id))
      .then(async ({ rows, errors }) => {
        if (closed()) {
          return;
        }
        for (const error of errors) {
          ctx.ui.notify(`Background task record unavailable: ${terminalText(error)}`, "warning");
        }
        if (rows.length === 0) {
          return;
        }
        // A notice that never went out leaves the jobs to the next session start.
        if (!(await announce(rows, sessionId, false))) {
          return;
        }
        for (const row of rows) {
          markNoticeSent(row);
        }
      })
      .catch((error: unknown) => {
        if (closed()) {
          return;
        }
        ctx.ui.notify(
          `Could not check for interrupted background tasks: ${terminalText(String(error))}`,
          "error",
        );
      }),
  );
}

/** Wires the task feature into a starting session; returns its disposers. */
function startSession(
  pi: ExtensionAPI,
  session: Omit<TaskSession, "root" | "sessionId">,
): (() => void)[] {
  const { ctx, registry } = session;
  // Without a notice, a job would end unseen, and Pi's exit stops every
  // job, so the model never sees the task tools. Other active tools stay
  // as the user chose them. A later start in the terminal or in RPC mode
  // marks and announces the jobs this session's last run cut off.
  if (!announces(ctx.mode)) {
    pi.setActiveTools(pi.getActiveTools().filter((name) => !TASK_TOOLS.has(name)));
    return [];
  }
  const sessionId = ctx.sessionManager.getSessionId();
  const root = storageRoot();
  // Each session announces only its own jobs.
  const own = sessionPrefix(root, sessionId);
  if (own instanceof Error) {
    ctx.ui.notify(
      `Background tasks unavailable for this session: ${terminalText(String(own))}`,
      "error",
    );
    return [];
  }
  const footer = ctx.mode === "tui" ? [watchTaskFooter(ctx.ui, registry)] : [];
  const current = { ...session, root, sessionId };
  const jobEnds = announceJobEnds(current, own);
  announceInterrupted(current);
  return [...footer, jobEnds];
}

function registerSessionEvents(pi: ExtensionAPI, registry: JobRegistry): void {
  // After shutdown, this runtime's pi and ctx are no longer valid.
  let closed = false;
  const isClosed = () => closed;
  const announce = createAnnouncer(pi, isClosed);
  let disposers: (() => void)[] = [];
  // Scans for interrupted jobs run one at a time: a session start's scan reads
  // the job records only after the previous scan has marked what it announced.
  let scans = Promise.resolve();
  const queueScan = (scan: () => Promise<void>) => {
    scans = scans.then(scan);
  };
  const disposeAll = () => {
    for (const dispose of disposers) {
      dispose();
    }
    disposers = [];
  };
  pi.on("session_start", (_event, ctx) => {
    disposeAll();
    disposers = startSession(pi, { ctx, registry, announce, closed: isClosed, queueScan });
  });
  pi.on("session_shutdown", (event) => {
    closed = true;
    disposeAll();
    // A reload keeps the session, so its jobs keep running. On quit, Pi's
    // exit closes each worker's channel, and the worker stops its job and
    // records it as interrupted. A stop requested here would race with the
    // exit: Pi could exit before it records the worker's report.
    if (event?.reason === "reload") {
      handOver(registry);
    } else if (event?.reason !== "quit") {
      registry.stopAll();
    }
  });
}

export async function registerTasks(pi: ExtensionAPI): Promise<TasksHandle> {
  // A reload hands over the previous runtime's registry with its jobs.
  const registry = takeOver();
  registerStartTool(pi, registry);
  registerStopTool(pi, registry);
  registerStatusTool(pi);
  registerSessionEvents(pi, registry);
  return { registry, root: storageRoot };
}
