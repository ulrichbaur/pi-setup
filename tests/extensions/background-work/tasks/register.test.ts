import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { registerTasks } from "../../../../extensions/background-work/tasks/register.ts";
import {
  DEFAULT_TIMEOUT_MS,
  jobDir,
  readJob,
} from "../../../../extensions/background-work/tasks/runner.ts";
import { fakePi, waitUntil, withTempDir } from "../../../helpers.ts";
import { type Script, text } from "../../../tui/fake-model.ts";
import {
  createPiDirs,
  type PiDirs,
  piCli,
  piEnv,
  piFlags,
  withFakeModel,
  writeFakeModels,
} from "../real-pi.ts";
import { record } from "./fake-jobs.ts";

const NO_NOTICE_WAIT_MS = 200;
const PROMPT = "Start the test job";
const RESUME_PROMPT = "Read the background job log";

// Starts a job on PROMPT and collects the log paths of the jobs it submits;
// on RESUME_PROMPT, reads the log of the job the session started.
function jobModel(cwd: string, logPaths: string[]): Script {
  return (messages) => {
    const last = messages.at(-1);
    if (last?.role === "user" && text(last.content) === PROMPT) {
      return {
        tool: "task_start",
        args: {
          command: String.raw`echo $$ > job.pid; printf 'job output\n'; sleep 30`,
          label: "Test job",
        },
      };
    }
    if (last?.role === "tool" && text(last.content).includes("Submitted background job")) {
      const logPath = text(last.content).match(/^Output log: (.+)$/mu)?.[1];
      if (logPath) {
        logPaths.push(logPath);
      }
      // Pi exits after this reply, so the reply waits until the job runs.
      return waitUntil(() => existsSync(join(cwd, "job.pid")), {
        timeoutMs: 5000,
        describe: () => "the job to start",
      }).then(() => ({ text: "Job submitted" }));
    }
    if (last?.role === "user" && text(last.content) === RESUME_PROMPT) {
      const originalResult = messages.find(
        (message) =>
          message.role === "tool" && text(message.content).includes("Submitted background job"),
      );
      const path = text(originalResult?.content).match(/^Output log: (.+)$/mu)?.[1];
      return path ? { tool: "read", args: { path } } : { text: "No job in this session" };
    }
    return {
      text: last?.role === "tool" ? text(last.content) : "Unexpected request",
    };
  };
}

// The task tools are offered only where Pi stays open, so Pi runs in
// RPC mode. Closing stdin after the run makes Pi exit.
async function runPi(
  { agentDir, sessions, cwd }: PiDirs,
  message: string,
  ...args: string[]
): Promise<string> {
  const rpc = spawn(process.execPath, [piCli, ...piFlags(sessions), "--mode", "rpc", ...args], {
    cwd,
    env: piEnv(agentDir),
    timeout: 7000,
  });
  let output = "";
  rpc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const exited = once(rpc, "exit");
  rpc.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
  await waitUntil(() => output.includes('"type":"agent_settled"'));
  rpc.stdin.end();
  await exited;
  return output;
}

// The only session Pi saved, with its ID.
async function onlySession(sessions: string): Promise<{ sessionFile: string; sessionId: string }> {
  const files = await readdir(sessions);
  assert.equal(files.length, 1);
  const sessionFile = join(sessions, files[0]);
  const saved = await readFile(sessionFile, "utf8");
  const { id: sessionId } = JSON.parse(saved.split("\n")[0]);
  return { sessionFile, sessionId };
}

// Waits until the job is recorded as interrupted and its shell has stopped.
async function waitForInterruptedJob(cwd: string, dir: string): Promise<void> {
  const shell = Number(await readFile(join(cwd, "job.pid"), "utf8"));
  const alive = () => {
    try {
      process.kill(shell, 0);
      return true;
    } catch {
      return false;
    }
  };
  await waitUntil(() => readJob(dir).state === "interrupted" && !alive(), {
    timeoutMs: 8000,
    describe: () => `an interrupted job (${readJob(dir).state}, shell alive: ${alive()})`,
  });
}

test(
  "a job stops with Pi, ends as interrupted, and keeps its log for a resume",
  {
    skip: process.platform === "win32",
    timeout: 20_000,
  },
  async () => {
    await withTempDir("pi-background-tool-", async (root) => {
      const dirs = await createPiDirs(root);
      const { agentDir, cwd } = dirs;
      const logPaths: string[] = [];
      await withFakeModel(jobModel(cwd, logPaths), async (port) => {
        await writeFakeModels(agentDir, port);
        assert.match(await runPi(dirs, PROMPT), /Job submitted/u);
        const [logPath] = logPaths;
        assert.ok(logPath, "Pi did not return a log path");
        const { sessionFile, sessionId } = await onlySession(dirs.sessions);
        const dir = dirname(logPath);
        const initialJob = readJob(dir);
        assert.equal(dir, jobDir(join(agentDir, "background-tasks"), sessionId, initialJob.id));
        assert.equal(initialJob.cwd, cwd);
        assert.equal(initialJob.timeoutMs, DEFAULT_TIMEOUT_MS);
        assert.equal(initialJob.label, "Test job");
        // Pi has exited, so the job's worker records the end and stops it.
        await waitForInterruptedJob(cwd, dir);
        assert.match(await runPi(dirs, RESUME_PROMPT, "--session", sessionFile), /job output/u);
      });
    });
  },
);

/**
 * Registers the task feature with a fake Pi in the given mode and starts its
 * session. Once `close` runs, the session's ctx throws like a stale one.
 */
async function withFeature(
  mode: string,
  run: (feature: {
    root: string;
    sessionId: string;
    registry: Awaited<ReturnType<typeof registerTasks>>["registry"];
    jobs: () => string;
    pi: ReturnType<typeof fakePi>;
    close: () => void;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-background-feature-", async (root) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    try {
      let closed = false;
      const stale = () => {
        if (closed) {
          throw new Error("This extension ctx is stale");
        }
      };
      const pi = fakePi({
        activeTools: ["read", "task_start", "task_stop", "task_status", "bash"],
      });
      const { registry, root: jobs } = await registerTasks(pi.api);
      const sessionId = "00112233-4455-6677-8899-aabbccddeeff";
      await pi.emit(
        "session_start",
        {},
        {
          mode,
          sessionManager: { getSessionId: () => sessionId },
          ui: { notify: stale, setStatus: () => {} },
        },
      );
      await run({
        root,
        sessionId,
        registry,
        jobs,
        pi,
        close: () => {
          closed = true;
        },
      });
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });
}

const unix = { skip: process.platform === "win32", timeout: 20_000 };

test("a job end during shutdown reaches neither the closed pi nor its ctx", unix, async () => {
  await withFeature("tui", async ({ root, sessionId, registry, jobs, pi, close }) => {
    // The notice starts its read; then the session shuts down.
    registry.onEnd(() => {
      void pi.emit("session_shutdown", { reason: "quit" }, {});
      close();
    });
    const { dir } = await registry.start(jobs(), sessionId, {
      cwd: root,
      command: "exit 0",
    });
    await waitUntil(() => readJob(dir).finishedAt !== undefined);
    await delay(NO_NOTICE_WAIT_MS);
    assert.deepEqual(pi.sent, []);
  });
});

test("in RPC mode, a job end is announced with its output and starts a turn", unix, async () => {
  await withFeature("rpc", async ({ root, sessionId, registry, jobs, pi }) => {
    await registry.start(jobs(), sessionId, {
      cwd: root,
      command: "echo built",
    });
    await waitUntil(() => pi.sent.length === 1);
    const [[message, options]] = pi.sent;
    assert.match(
      String((message as { content: string }).content),
      /completed · exit 0\.[\s\S]*\nEnd of output:\nbuilt$/u,
    );
    assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
  });
});

test("a job from another session is not announced in this one", unix, async () => {
  await withFeature("rpc", async ({ root, sessionId, registry, jobs, pi }) => {
    // After /new, a job of the previous session can end in this runtime.
    const other = await registry.start(jobs(), "ffeeddcc-bbaa-9988-7766-554433221100", {
      cwd: root,
      command: "echo theirs",
    });
    await waitUntil(() => readJob(other.dir).finishedAt !== undefined);
    await registry.start(jobs(), sessionId, {
      cwd: root,
      command: "echo ours",
    });
    await waitUntil(() => pi.sent.length === 1);
    await delay(NO_NOTICE_WAIT_MS);
    assert.equal(pi.sent.length, 1);
    assert.match(
      String(((pi.sent[0] ?? assert.fail("nothing sent"))[0] as { content: string }).content),
      /\nEnd of output:\nours$/u,
    );
  });
});

test("an interrupted job counts as announced only once its notice went out", unix, async () => {
  await withFeature("rpc", async ({ sessionId, jobs, pi }) => {
    const dir = record(jobs(), "c5000000-0000-4000-8000-000000000005", {
      label: "Lost",
      startedAt: new Date().toISOString(),
    });
    const ctx = {
      mode: "rpc",
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify: () => {}, setStatus: () => {} },
    };
    await pi.emit("session_start", {}, ctx);
    // The scan has marked the job interrupted and is now preparing its notice.
    await waitUntil(() => readJob(dir).state === "interrupted", { intervalMs: 1 });
    await pi.emit("session_shutdown", { reason: "reload" }, ctx);
    await delay(NO_NOTICE_WAIT_MS);
    // A job counts as announced only when its notice went out.
    assert.equal(readJob(dir).noticeSent === true, pi.sent.length === 1);
  });
});

test("session starts in quick succession announce an interrupted job once", unix, async () => {
  await withFeature("rpc", async ({ sessionId, jobs, pi }) => {
    const dir = record(jobs(), "c4000000-0000-4000-8000-000000000004", {
      label: "Lost",
      startedAt: new Date().toISOString(),
    });
    const ctx = {
      mode: "rpc",
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify: () => {}, setStatus: () => {} },
    };
    // Neither start waits for the other's scan to finish.
    await Promise.all([pi.emit("session_start", {}, ctx), pi.emit("session_start", {}, ctx)]);
    await waitUntil(() => readJob(dir).noticeSent === true);
    await delay(NO_NOTICE_WAIT_MS);
    assert.equal(pi.sent.length, 1);
  });
});

test("interrupted jobs are announced once, without starting a turn", unix, async () => {
  await withFeature("rpc", async ({ sessionId, jobs, pi }) => {
    // A job Pi never saw end, from a run of Pi that has closed.
    const dir = record(jobs(), "c3000000-0000-4000-8000-000000000003", {
      label: "Lost",
      startedAt: new Date().toISOString(),
    });
    const start = () =>
      pi.emit(
        "session_start",
        {},
        {
          mode: "rpc",
          sessionManager: { getSessionId: () => sessionId },
          ui: { notify: () => {}, setStatus: () => {} },
        },
      );
    await start();
    await waitUntil(() => readJob(dir).noticeSent === true);
    assert.equal(pi.sent.length, 1);
    const [[message, options]] = pi.sent;
    assert.match(
      String((message as { content: string }).content),
      /^Background task \(Lost\) interrupted when Pi closed/iu,
    );
    assert.deepEqual(options, { deliverAs: "steer", triggerTurn: false });
    await start();
    await delay(NO_NOTICE_WAIT_MS);
    assert.equal(pi.sent.length, 1);
  });
});

test(
  "task_start runs without a limit at timeoutMs 0, in a cwd relative to Pi's",
  unix,
  async () => {
    await withFeature("rpc", async ({ root, sessionId, pi }) => {
      await mkdir(join(root, "sub"));
      const started = await pi.executeTool(
        "task_start",
        { command: "true", timeoutMs: 0, cwd: "sub" },
        {
          mode: "rpc",
          cwd: root,
          sessionManager: {
            getSessionFile: () => join(root, "session.jsonl"),
            getSessionId: () => sessionId,
          },
        },
      );
      const dir = dirname((started.details as { logPath: string }).logPath);
      const job = readJob(dir);
      assert.equal(job.timeoutMs, null);
      assert.equal(job.cwd, join(root, "sub"));
      await waitUntil(() => readJob(dir).finishedAt !== undefined);
    });
  },
);

test("the task tools are offered only where a notice reports a job's end", unix, async () => {
  for (const [mode, announced] of [
    ["tui", true],
    ["rpc", true],
    ["print", false],
    ["json", false],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Each mode sets PI_CODING_AGENT_DIR for this process.
    await withFeature(mode, async ({ root, sessionId, pi }) => {
      assert.deepEqual(
        pi.activeTools(),
        announced ? ["read", "task_start", "task_stop", "task_status", "bash"] : ["read", "bash"],
        mode,
      );
      const call = (name: string, params: Record<string, unknown>) =>
        pi.executeTool(name, params, {
          mode,
          cwd: root,
          sessionManager: {
            getSessionFile: () => join(root, "session.jsonl"),
            getSessionId: () => sessionId,
          },
        });
      if (!announced) {
        await Promise.all(
          (
            [
              ["task_start", { command: "true" }],
              ["task_stop", { jobId: "0" }],
              ["task_status", {}],
            ] as const
          ).map(([name, params]) =>
            assert.rejects(
              call(name, params),
              /run the command with bash instead/u,
              `${mode} ${name}`,
            ),
          ),
        );
        return;
      }
      const started = await call("task_start", { command: "true" });
      const [content] = started.content as { text: string }[];
      assert.match(content.text, /end your turn without a tool call\.$/u);
      const { logPath } = started.details as { logPath: string };
      await waitUntil(() => readJob(dirname(logPath)).finishedAt !== undefined);
    });
  }
});

test("a quit leaves jobs to their workers, other shutdowns stop them", unix, async () => {
  for (const reason of ["quit", "new", "resume", "fork"]) {
    // oxlint-disable-next-line no-await-in-loop -- Each case sets PI_CODING_AGENT_DIR for this process.
    await withFeature("tui", async ({ root, sessionId, registry, jobs, pi }) => {
      const { job, dir } = await registry.start(jobs(), sessionId, {
        cwd: root,
        command: "sleep 30",
      });
      await waitUntil(() => readJob(dir).state === "running");
      await pi.emit("session_shutdown", { reason }, {});
      // On quit, Pi's exit closes the worker's channel, and the worker
      // records the end. This test process stays, so it stops the job.
      assert.equal(readJob(dir).state, reason === "quit" ? "running" : "stopping", reason);
      if (reason === "quit") {
        registry.stop(job.id);
      }
      await waitUntil(() => readJob(dir).finishedAt !== undefined);
    });
  }
});
