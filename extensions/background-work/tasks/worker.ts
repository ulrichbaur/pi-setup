import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { type Job, readJob, saveJob } from "./runner.ts";

const OWNER_READ_WRITE = 0o600;

export type WorkerEvent =
  | { type: "started" }
  | { type: "exited"; exitCode: number | null; signal: NodeJS.Signals | null }
  | { type: "error"; error: string }
  // After a stop: no process of the job is left.
  | { type: "stopped" };

type ShellExit = Pick<Extract<WorkerEvent, { type: "exited" }>, "exitCode" | "signal">;

const DEFAULT_STOP_GRACE_MS = 5000;
const POLL_MS = 50;

/** Whether any process of the group is left, zombies included. */
function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch {
    // The group ended in the meantime.
  }
}

/**
 * Sends SIGTERM to the group, and SIGKILL if it outlives the grace.
 * The shell leads its own process group. The worker stops signalling as
 * soon as the group is empty, so it never targets a reused group ID.
 */
async function endGroup(group: number, graceMs: number): Promise<void> {
  signalGroup(group, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (groupAlive(group) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await delay(POLL_MS);
  }
  if (groupAlive(group)) {
    signalGroup(group, "SIGKILL");
    while (groupAlive(group)) {
      // oxlint-disable-next-line no-await-in-loop -- Polling waits between checks.
      await delay(POLL_MS);
    }
  }
}

// Pi may be gone. A send then fails, which the callback absorbs, and the
// disconnect handler takes over.
function send(event: WorkerEvent, then?: () => void): void {
  if (process.connected) {
    process.send?.(event, undefined, {}, () => then?.());
  } else {
    then?.();
  }
}

// Pi records the end of a job it owns. Once Pi is gone, the worker does.
function recordEnd(dir: string, exit: ShellExit | undefined, stopping: boolean): void {
  try {
    const latest = readJob(dir);
    if (latest.finishedAt) {
      return;
    }
    saveJob(dir, {
      ...latest,
      // A shell that ended on its own exited; one Pi was stopping, or
      // that still runs, was interrupted when Pi closed.
      ...(exit && !stopping
        ? { state: "exited", exitCode: exit.exitCode, signal: exit.signal }
        : { state: "interrupted" }),
      finishedAt: new Date().toISOString(),
    });
  } catch {
    // The record stays unfinished; Pi marks it interrupted on its next start.
  }
}

/**
 * Spawns the job's shell as the leader of a new process group, writing to
 * the given output file, and reports its start, failure, and exit to Pi.
 * Returns the shell's PID, which is also its group ID.
 */
function spawnShell(
  job: Job,
  output: number,
  onExit: (exit: ShellExit) => void,
): number | undefined {
  const shell = spawn("/bin/sh", ["-c", job.command], {
    cwd: job.cwd,
    detached: true,
    stdio: ["ignore", output, output],
  });
  shell.once("spawn", () => send({ type: "started" } satisfies WorkerEvent));
  shell.once("error", (error) =>
    send({ type: "error", error: error.message } satisfies WorkerEvent),
  );
  shell.once("exit", (exitCode, signal) => {
    onExit({ exitCode, signal });
    send({ type: "exited", exitCode, signal } satisfies WorkerEvent);
  });
  return shell.pid;
}

function run(dir: string, graceMs: number): void {
  if (!process.send) {
    throw new Error("The job worker requires an IPC channel to Pi");
  }
  const job = readJob(dir);
  let group: number | undefined;
  let stopping = false;
  let released = false;
  // Set by SIGTERM: the worker then records the end itself.
  let terminated = false;
  let exit: ShellExit | undefined;

  function done() {
    if (terminated) {
      recordEnd(dir, exit, stopping);
    }
    send({ type: "stopped" }, () => process.exit(0));
  }

  async function stop() {
    if (stopping) {
      return;
    }
    stopping = true;
    if (group !== undefined) {
      await endGroup(group, graceMs);
    }
    done();
  }

  // At a system shutdown, Pi may die before it records the end, and the
  // worker's PID may belong to another process after the reboot.
  process.on("SIGTERM", () => {
    terminated = true;
    void stop();
  });

  process.on("message", (msg) => {
    if (msg === "stop") {
      void stop();
    }
    if (msg === "release" && !stopping) {
      released = true;
      process.disconnect?.();
    }
  });
  process.on("disconnect", () => {
    if (released) {
      return;
    }
    recordEnd(dir, exit, stopping);
    void stop();
  });

  try {
    const output = openSync(join(dir, "output.log"), "a", OWNER_READ_WRITE);
    try {
      group = spawnShell(job, output, (shellExit) => {
        exit = shellExit;
      });
    } finally {
      closeSync(output);
    }
  } catch (error) {
    send({ type: "error", error: String(error) } satisfies WorkerEvent);
  }
}

/** The grace before SIGKILL: the optional second argument, or the default. */
function graceArgument(value: string | undefined): number {
  const grace = Number(value);
  return value !== undefined && Number.isInteger(grace) && grace >= 0
    ? grace
    : DEFAULT_STOP_GRACE_MS;
}

const [, , dirArgument, graceText] = process.argv;
run(dirArgument, graceArgument(graceText));
