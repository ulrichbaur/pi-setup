import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { registerTasks } from "../../../../extensions/background-work/tasks/register.ts";
import {
  DEFAULT_TIMEOUT_MS,
  jobDir,
  readJob,
} from "../../../../extensions/background-work/tasks/runner.ts";
import { withTempDir } from "../../../helpers.ts";
import { startFakeModel, text } from "../../../tui/fake-model.ts";
import { record, until } from "./fake-jobs.ts";

const repo = resolve(import.meta.dirname, "../../../..");
const piCli = join(
  repo,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const extension = join(repo, "extensions/background-work/index.ts");

test("a job stops with Pi, ends as interrupted, and keeps its log for a resume", {
  skip: process.platform === "win32",
  timeout: 20_000,
}, async () => {
  await withTempDir("pi-background-tool-", async (root) => {
    const agentDir = join(root, "agent");
    const sessions = join(root, "sessions");
    const cwd = join(root, "project");
    await Promise.all([mkdir(agentDir), mkdir(sessions), mkdir(cwd)]);

    const prompt = "Start the test job";
    const resumePrompt = "Read the background job log";
    let logPath: string | undefined;
    const { server, port } = await startFakeModel((messages) => {
      const last = messages.at(-1);
      if (last?.role === "user" && text(last.content) === prompt) {
        return {
          tool: "task_start",
          args: {
            command: "echo $$ > job.pid; printf 'job output\\n'; sleep 30",
            label: "Test job",
          },
        };
      }
      if (
        last?.role === "tool" &&
        text(last.content).includes("Submitted background job")
      ) {
        logPath = text(last.content).match(/^Output log: (.+)$/m)?.[1];
        // Pi exits after this reply, so the reply waits until the job runs.
        return (async () => {
          const deadline = Date.now() + 5_000;
          while (!existsSync(join(cwd, "job.pid")) && Date.now() < deadline)
            await delay(25);
          return { text: "Job submitted" };
        })();
      }
      if (last?.role === "user" && text(last.content) === resumePrompt) {
        const originalResult = messages.find(
          (message) =>
            message.role === "tool" &&
            text(message.content).includes("Submitted background job"),
        );
        const path = text(originalResult?.content).match(
          /^Output log: (.+)$/m,
        )?.[1];
        return path
          ? { tool: "read", args: { path } }
          : { text: "No job in this session" };
      }
      return {
        text: last?.role === "tool" ? text(last.content) : "Unexpected request",
      };
    });

    try {
      await writeFile(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            fake: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: "openai-completions",
              apiKey: "fake",
              models: [{ id: "fake-model", contextWindow: 100_000 }],
            },
          },
        }),
      );
      const piArgs = [
        piCli,
        "--provider",
        "fake",
        "--model",
        "fake-model",
        "--no-skills",
        "--no-extensions",
        "--extension",
        extension,
        "--session-dir",
        sessions,
      ];
      // Pi loads the extension through its own TypeScript loader. Coverage
      // from that process would corrupt the merged coverage report.
      const env = {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        NODE_V8_COVERAGE: undefined,
      };
      // The task tools are offered only where Pi stays open, so Pi runs in
      // RPC mode. Closing stdin after the run makes Pi exit.
      const runPi = async (message: string, ...args: string[]) => {
        const rpc = spawn(
          process.execPath,
          [...piArgs, "--mode", "rpc", ...args],
          { cwd, env, timeout: 7_000 },
        );
        let output = "";
        rpc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
        });
        const exited = once(rpc, "exit");
        rpc.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
        await until(() => output.includes('"type":"agent_settled"'));
        rpc.stdin.end();
        await exited;
        return output;
      };
      assert.match(await runPi(prompt), /Job submitted/);
      assert.ok(logPath, "Pi did not return a log path");
      const files = await readdir(sessions);
      assert.equal(files.length, 1);
      const sessionFile = join(sessions, files[0]);
      const { id: sessionId } = JSON.parse(
        (await readFile(sessionFile, "utf8")).split("\n")[0],
      );
      const dir = dirname(logPath);
      const initialJob = readJob(dir);
      assert.equal(
        dir,
        jobDir(join(agentDir, "background-tasks"), sessionId, initialJob.id),
      );
      assert.equal(initialJob.cwd, cwd);
      assert.equal(initialJob.timeoutMs, DEFAULT_TIMEOUT_MS);
      assert.equal(initialJob.label, "Test job");
      // Pi has exited, so the job's worker records the end and stops it.
      const shell = Number(await readFile(join(cwd, "job.pid"), "utf8"));
      const deadline = Date.now() + 8_000;
      const alive = () => {
        try {
          process.kill(shell, 0);
          return true;
        } catch {
          return false;
        }
      };
      while (
        (readJob(dir).state !== "interrupted" || alive()) &&
        Date.now() < deadline
      )
        await delay(25);
      assert.equal(readJob(dir).state, "interrupted");
      assert.equal(alive(), false);
      assert.match(
        await runPi(resumePrompt, "--session", sessionFile),
        /job output/,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/**
 * Registers the task feature with a fake Pi in the given mode and starts its
 * session. Once `close` runs, the fake throws like a closed Pi runtime.
 */
async function withFeature(
  mode: string,
  run: (feature: {
    root: string;
    sessionId: string;
    registry: Awaited<ReturnType<typeof registerTasks>>["registry"];
    jobs: () => string;
    handlers: Record<string, (event: unknown, ctx?: unknown) => void>;
    tools: Record<string, ToolDefinition>;
    active: () => string[];
    sent: Array<[unknown, unknown]>;
    close: () => void;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-background-feature-", async (root) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    try {
      let closed = false;
      const stale = () => {
        if (closed) throw new Error("This extension ctx is stale");
      };
      const handlers: Record<string, (event: unknown, ctx?: unknown) => void> =
        {};
      const sent: Array<[unknown, unknown]> = [];
      const tools: Record<string, ToolDefinition> = {};
      let active = ["read", "task_start", "task_stop", "task_status", "bash"];
      const pi = {
        registerTool: (tool: ToolDefinition) => {
          tools[tool.name] = tool;
        },
        getActiveTools: () => active,
        setActiveTools: (names: string[]) => {
          active = names;
        },
        on: (
          event: string,
          handler: (event: unknown, ctx?: unknown) => void,
        ) => {
          handlers[event] = handler;
        },
        sendMessage: (message: unknown, options: unknown) => {
          stale();
          sent.push([message, options]);
        },
      } as unknown as ExtensionAPI;
      const { registry, root: jobs } = await registerTasks(pi);
      const sessionId = "00112233-4455-6677-8899-aabbccddeeff";
      handlers.session_start(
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
        handlers,
        tools,
        active: () => active,
        sent,
        close: () => {
          closed = true;
        },
      });
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
}

const unix = { skip: process.platform === "win32", timeout: 20_000 };

test(
  "a job end during shutdown reaches neither the closed pi nor its ctx",
  unix,
  async () => {
    await withFeature(
      "tui",
      async ({ root, sessionId, registry, jobs, handlers, sent, close }) => {
        // The notice starts its read; then the session shuts down.
        registry.onEnd(() => {
          handlers.session_shutdown({ reason: "quit" });
          close();
        });
        const { dir } = await registry.start(jobs(), sessionId, {
          cwd: root,
          command: "exit 0",
        });
        await until(() => readJob(dir).finishedAt !== undefined);
        await delay(200);
        assert.deepEqual(sent, []);
      },
    );
  },
);

test(
  "in RPC mode, a job end is announced with its output and starts a turn",
  unix,
  async () => {
    await withFeature(
      "rpc",
      async ({ root, sessionId, registry, jobs, sent }) => {
        await registry.start(jobs(), sessionId, {
          cwd: root,
          command: "echo built",
        });
        await until(() => sent.length === 1);
        const [[message, options]] = sent;
        assert.match(
          String((message as { content: string }).content),
          /completed · exit 0\.[\s\S]*\nEnd of output:\nbuilt$/,
        );
        assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
      },
    );
  },
);

test(
  "a job from another session is not announced in this one",
  unix,
  async () => {
    await withFeature(
      "rpc",
      async ({ root, sessionId, registry, jobs, sent }) => {
        // After /new, a job of the previous session can end in this runtime.
        const other = await registry.start(
          jobs(),
          "ffeeddcc-bbaa-9988-7766-554433221100",
          { cwd: root, command: "echo theirs" },
        );
        await until(() => readJob(other.dir).finishedAt !== undefined);
        await registry.start(jobs(), sessionId, {
          cwd: root,
          command: "echo ours",
        });
        await until(() => sent.length === 1);
        await delay(200);
        assert.equal(sent.length, 1);
        assert.match(
          String((sent[0]![0] as { content: string }).content),
          /\nEnd of output:\nours$/,
        );
      },
    );
  },
);

test(
  "interrupted jobs are announced once, without starting a turn",
  unix,
  async () => {
    await withFeature("rpc", async ({ sessionId, jobs, handlers, sent }) => {
      // A job Pi never saw end, from a run of Pi that has closed.
      const dir = record(jobs(), "c3000000-0000-4000-8000-000000000003", {
        label: "Lost",
        startedAt: new Date().toISOString(),
      });
      const start = () =>
        handlers.session_start(
          {},
          {
            mode: "rpc",
            sessionManager: { getSessionId: () => sessionId },
            ui: { notify: () => {}, setStatus: () => {} },
          },
        );
      start();
      await until(() => readJob(dir).noticeSent === true);
      assert.equal(sent.length, 1);
      const [[message, options]] = sent;
      assert.match(
        String((message as { content: string }).content),
        /^Background task \(Lost\) interrupted when Pi closed/i,
      );
      assert.deepEqual(options, { deliverAs: "steer", triggerTurn: false });
      start();
      await delay(200);
      assert.equal(sent.length, 1);
    });
  },
);

test(
  "task_start runs without a limit at timeoutMs 0, in a cwd relative to Pi's",
  unix,
  async () => {
    await withFeature("rpc", async ({ root, sessionId, tools }) => {
      await mkdir(join(root, "sub"));
      const started = await tools.task_start.execute(
        "call",
        { command: "true", timeoutMs: 0, cwd: "sub" },
        undefined,
        undefined,
        {
          mode: "rpc",
          cwd: root,
          sessionManager: {
            getSessionFile: () => join(root, "session.jsonl"),
            getSessionId: () => sessionId,
          },
        } as never,
      );
      const dir = dirname((started.details as { logPath: string }).logPath);
      const job = readJob(dir);
      assert.equal(job.timeoutMs, null);
      assert.equal(job.cwd, join(root, "sub"));
      await until(() => readJob(dir).finishedAt !== undefined);
    });
  },
);

test(
  "the task tools are offered only where a notice reports a job's end",
  unix,
  async () => {
    for (const [mode, announced] of [
      ["tui", true],
      ["rpc", true],
      ["print", false],
      ["json", false],
    ] as const) {
      await withFeature(mode, async ({ root, sessionId, tools, active }) => {
        assert.deepEqual(
          active(),
          announced
            ? ["read", "task_start", "task_stop", "task_status", "bash"]
            : ["read", "bash"],
          mode,
        );
        const call = (name: string, params: Record<string, unknown>) =>
          tools[name].execute("call", params, undefined, undefined, {
            mode,
            cwd: root,
            sessionManager: {
              getSessionFile: () => join(root, "session.jsonl"),
              getSessionId: () => sessionId,
            },
          } as never);
        if (!announced) {
          for (const [name, params] of [
            ["task_start", { command: "true" }],
            ["task_stop", { jobId: "0" }],
            ["task_status", {}],
          ] as const)
            await assert.rejects(
              call(name, params),
              /run the command with bash instead/,
              `${mode} ${name}`,
            );
          return;
        }
        const started = await call("task_start", { command: "true" });
        const [content] = started.content as Array<{ text: string }>;
        assert.match(content.text, /end your turn without a tool call\.$/);
        const { logPath } = started.details as { logPath: string };
        await until(() => readJob(dirname(logPath)).finishedAt !== undefined);
      });
    }
  },
);

test(
  "a quit leaves jobs to their workers, other shutdowns stop them",
  unix,
  async () => {
    for (const reason of ["quit", "new", "resume", "fork"]) {
      await withFeature(
        "tui",
        async ({ root, sessionId, registry, jobs, handlers }) => {
          const { job, dir } = await registry.start(jobs(), sessionId, {
            cwd: root,
            command: "sleep 30",
          });
          await until(() => readJob(dir).state === "running");
          handlers.session_shutdown({ reason });
          // On quit, Pi's exit closes the worker's channel, and the worker
          // records the end. This test process stays, so it stops the job.
          assert.equal(
            readJob(dir).state,
            reason === "quit" ? "running" : "stopping",
            reason,
          );
          if (reason === "quit") registry.stop(job.id);
          await until(() => readJob(dir).finishedAt !== undefined);
        },
      );
    }
  },
);
