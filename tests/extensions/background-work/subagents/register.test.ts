import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";

import type { SubagentDetails } from "../../../../extensions/background-work/subagents/types.ts";
import { installFakePiPackage, waitUntil } from "../../../helpers.ts";

const WIDTH = 80;
const COST_TOLERANCE = 1e-12;

function noop(): void {}

// The extension reads its config and resolves the agent directory when it
// loads, so both are set before the import.
const agentDir = mkdtempSync(join(tmpdir(), "subagent-index-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ maxConcurrency: 1 }));
mkdirSync(join(agentDir, "agents"));
writeFileSync(
  join(agentDir, "agents", "reviewer.md"),
  "---\nname: reviewer\ndescription: reviews diffs\ntools: read\n---\nReview.",
);
installFakePiPackage(agentDir, "pi-smart-fetch");
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({
    defaultThinkingLevel: "low",
    modelThinkingLevels: { "fake/strong": "high" },
    enabledModels: ["fake/fast", "fake/missing"],
  }),
);
installFakePiPackage(agentDir, "pi-web-search");
process.env.PI_CODING_AGENT_DIR = agentDir;
// The extension starts children with the script Pi runs from; point it at
// the fake RPC child.
process.argv[1] = join(import.meta.dirname, "fake-pi.ts");
const { registerSubagents: subagents } =
  await import("../../../../extensions/background-work/subagents/register.ts");
const { renderDetails } =
  await import("../../../../extensions/background-work/subagents/render.ts");
const { RunRegistry, isActive } =
  await import("../../../../extensions/background-work/subagents/runs.ts");
const { OVERRUN_MESSAGE_TYPE, RESULT_MESSAGE_TYPE } =
  await import("../../../../extensions/background-work/subagents/types.ts");
const { fakeRun } = await import("./fake-run.ts");
const { USAGE_ENTRY_TYPE } =
  await import("../../../../extensions/background-work/subagents/usage.ts");

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

type Sent = { message: Record<string, unknown>; options: unknown };
type Handler = (event?: unknown, ctx?: unknown) => void;

function load(locate?: (source: string) => string | undefined) {
  let closed = false;
  const sent: Sent[] = [];
  const costs: unknown[] = [];
  const appended: { type: string; customType: string; data: unknown }[] = [];
  const handlers: Record<string, Handler> = {};
  let tool: {
    description: string;
    execute: (...args: unknown[]) => Promise<{
      content: { text: string }[];
      details: SubagentDetails;
    }>;
    renderResult: (...args: unknown[]) => { render: (width: number) => string[] };
  };
  let peek: (params: { runId?: string; session?: string }) => Promise<{
    details: {
      runId: string;
      status: string;
      elapsedMs: number;
      error?: string;
      result?: string;
    }[];
  }>;
  let halt: (params: { runId: string }) => Promise<{
    content: { text: string }[];
    details: { runId: string; status: string };
  }>;
  let delivered = noop;
  const arrived = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  const pi = {
    registerTool: (definition: typeof tool & { name: string }) => {
      if (definition.name === "subagent_status") {
        peek = (params) =>
          definition.execute("status", params) as unknown as ReturnType<typeof peek>;
      } else if (definition.name === "subagent_stop") {
        halt = (params) => definition.execute("stop", params) as unknown as ReturnType<typeof halt>;
      } else {
        tool = definition;
      }
    },
    registerMessageRenderer: () => {},
    appendEntry: (customType: string, data: unknown) => {
      if (closed) {
        throw new Error("This extension ctx is stale");
      }
      appended.push({ type: "custom", customType, data });
    },
    events: {
      // Like Pi's, the API throws once its runtime is closed.
      emit: (channel: string, data: unknown) => {
        if (closed) {
          throw new Error("This extension ctx is stale");
        }
        costs.push([channel, data]);
      },
      on: () => () => {},
    },
    // Pi runs every handler of an event in registration order.
    on: (event: string, handler: Handler) => {
      const previous = handlers[event];
      handlers[event] = previous
        ? (data, ctx) => {
            previous(data, ctx);
            handler(data, ctx);
          }
        : handler;
    },
    sendMessage: (message: Record<string, unknown>, options: unknown) => {
      sent.push({ message, options });
      delivered();
    },
  } as unknown as ExtensionAPI;
  const registry = new RunRegistry();
  subagents(pi, registry, locate);
  const notices: string[] = [];
  const levels: string[] = [];
  const ctx = {
    cwd: process.cwd(),
    modelRegistry: {
      getAvailable: () => [
        { provider: "fake", id: "fast" },
        { provider: "fake", id: "strong" },
      ],
    },
    hasUI: true,
    ui: {
      notify: (message: string, type = "info") => {
        if (closed) {
          throw new Error("This extension ctx is stale");
        }
        notices.push(message);
        levels.push(type);
      },
    },
  };
  // The terminal runs subagents in the background; print mode waits.
  const run = (params: Record<string, unknown>, mode = "tui", signal?: AbortSignal) =>
    tool.execute("call", params, signal, undefined, { ...ctx, mode });
  return {
    run,
    notices,
    levels,
    // Pi invalidates the old runtime after its shutdown handlers run.
    close: () => {
      closed = true;
    },
    peek: (params: { runId?: string; session?: string } = {}) => peek(params),
    halt: (params: { runId: string }) => halt(params),
    sent,
    arrived,
    handlers,
    registry,
    costs,
    appended,
    description: () => tool.description,
    renderResult: (...args: unknown[]) => tool.renderResult(...args),
  };
}

test("without pi-smart-fetch the researcher is unavailable", async () => {
  const { handlers, description, run } = load(() => undefined);
  assert.doesNotMatch(description(), /researcher/u);
  assert.match(description(), /scout \(/u);
  const reason =
    "Subagent researcher unavailable: web_search needs the Pi package npm:pi-web-search, which is not installed. Install it with: pi install npm:pi-web-search; web_fetch, batch_web_fetch need the Pi package npm:pi-smart-fetch, which is not installed. Install it with: pi install npm:pi-smart-fetch";
  const notices: [string, string][] = [];
  handlers.session_start(
    {},
    {
      sessionManager: { getBranch: () => [] },
      ui: {
        notify: (message: string, type: string) => notices.push([message, type]),
      },
    },
  );
  assert.deepEqual(notices, [[reason, "warning"]]);
  await assert.rejects(run({ agent: "researcher", task: "look it up" }), {
    message: reason,
  });
});

test("malformed own config fails at load with its path and stays unchanged", () => {
  const path = join(agentDir, "subagents.json");
  const malformed = "{ broken JSON";
  writeFileSync(path, malformed);
  try {
    assert.throws(() => load(), { message: `${path}: invalid JSON` });
    assert.equal(readFileSync(path, "utf8"), malformed);
  } finally {
    writeFileSync(path, JSON.stringify({ maxConcurrency: 1 }));
  }
});

test("a background run returns at once and delivers its result later", async () => {
  const { run, sent, arrived, peek } = load();
  const none = await peek();
  assert.deepEqual(none.details, []);
  const started = await run({
    agent: "scout",
    task: "look around",
  });
  assert.equal(started.details.background, true);
  assert.equal(started.details.results[0].progress.status, "pending");
  assert.match(started.content[0].text, /^Started in the background: scout-/u);
  const [{ runId }] = started.details.results;
  assert.ok(runId);
  assert.match(started.content[0].text, new RegExp(runId, "u"));
  const byRun = await peek({ runId });
  const [status] = byRun.details;
  assert.equal(status.runId, runId);
  const sessionId = started.details.results[0].sessionId as string;
  const bySessionId = await peek({ session: sessionId });
  const bySession = bySessionId.details;
  assert.deepEqual(
    bySession.map((item) => item.runId),
    [runId],
  );
  assert.match(status.status, /^(pending|running)$/u);
  assert.ok(status.elapsedMs >= 0);
  await assert.rejects(peek({ runId: "unknown" }), /Unknown background subagent run/u);
  assert.equal(sent.length, 0);
  const row = renderDetails(started.details, false, theme, {
    invalidate: () => {},
    hideThinking: false,
  })
    .render(WIDTH)
    .map((line) => line.trim());
  assert.match(row[0], /^⇢ scout scout-[0-9a-f]{8} started in the background$/u);
  assert.deepEqual(row.slice(1), ["Task: look around", "Follow it with /tasks."]);

  await arrived;
  const [{ message, options }] = sent;
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
  assert.equal(message.customType, RESULT_MESSAGE_TYPE);
  assert.equal(message.display, true);
  assert.ok(
    String(message.content).startsWith("Background subagent result:\n\nline\u2028same line"),
  );
  const details = message.details as SubagentDetails;
  assert.equal(details.results[0].progress.status, "completed");
  assert.equal(details.results[0].live, undefined);
  assert.equal(details.results[0].runId, runId);
  const byRunId = await peek({ runId });
  assert.equal(byRunId.details[0].result, "line same line");
  assert.equal(sent.length, 1);
});

test("print and JSON mode wait for the child and return its output", async () => {
  await Promise.all(
    ["print", "json"].map(async (mode) => {
      const { run, sent } = load();
      const result = await run({ agent: "scout", task: "look around" }, mode);
      assert.equal(result.details.background, undefined, mode);
      assert.ok(result.content[0].text.startsWith("line\u2028same line"), mode);
      assert.equal(result.details.results[0].runId, undefined, mode);
      assert.equal(sent.length, 0, mode);
    }),
  );
});

test("a named model runs with the thinking level its settings give it", async () => {
  const { run, description } = load();
  assert.match(description(), /The user's enabled models: fake\/fast, fake\/missing/u);
  const single = await run({ agent: "scout", task: "look around", model: "fake/strong" }, "print");
  assert.equal(single.details.results[0].model, "fake/strong");
  assert.equal(single.details.results[0].thinkingLevel, "high");

  const parallel = await run(
    {
      model: "fake/fast",
      tasks: [
        { agent: "scout", task: "first" },
        { agent: "analyst", task: "second", model: "fake/strong" },
      ],
    },
    "print",
  );
  assert.deepEqual(
    parallel.details.results.map((result) => [result.model, result.thinkingLevel]),
    [
      ["fake/fast", "low"],
      ["fake/strong", "high"],
    ],
  );
});

test("a task can name only skills that Pi loaded for the session", async () => {
  const { run, handlers, registry } = load();
  handlers.before_agent_start({
    systemPromptOptions: {
      skills: [
        {
          name: "review",
          filePath: "/skills/review/SKILL.md",
          description: "Review code",
        },
      ],
    },
  });
  await assert.rejects(run({ agent: "analyst", task: "review", skills: ["reviw"] }, "print"), {
    message: "Skill reviw is not loaded. Loaded skills: review",
  });
  assert.equal(registry.list().length, 0);
  const result = await run({ agent: "analyst", task: "review", skills: ["review"] }, "print");
  assert.equal(result.details.results[0].progress.status, "completed");
});

test(
  "implementers run within a scope, at most two at once",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "hang";
    const { run, registry, handlers } = load();
    try {
      await assert.rejects(run({ agent: "implementer", task: "fix" }), {
        message: "implementer needs a scope: the files and directories it may change",
      });
      await run({
        tasks: [
          { agent: "implementer", task: "fix a", scope: ["src/a"] },
          { agent: "implementer", task: "fix b", scope: ["src/b"] },
        ],
      });
      const scopes = registry.list().map((subagent) => subagent.result.scope);
      assert.deepEqual(
        scopes.map((scope) => scope?.map((path) => relative(process.cwd(), path))),
        [["src/b"], ["src/a"]],
      );
      await assert.rejects(run({ agent: "implementer", task: "fix c", scope: ["src/c"] }), {
        message: "At most 2 implementers may run at once; 2 already run and this call starts 1",
      });
      // Agents that do not edit are not limited by it.
      await run({ agent: "scout", task: "look around" });
    } finally {
      handlers.session_shutdown({ reason: "quit" });
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "an implementer's scope may not overlap another writer's",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "hang";
    const { run, registry, handlers } = load();
    try {
      await assert.rejects(
        run({
          tasks: [
            { agent: "implementer", task: "fix a", scope: ["src"] },
            { agent: "implementer", task: "fix b", scope: ["src/b.ts"] },
          ],
        }),
        {
          message:
            "Scope src/b.ts overlaps src of task 1. Give each implementer separate files and directories.",
        },
      );
      assert.equal(registry.list().length, 0);
      await run({ agent: "implementer", task: "fix a", scope: ["src/a"] });
      const [running] = registry.list();
      await assert.rejects(run({ agent: "implementer", task: "fix all", scope: ["src"] }), {
        message: `Scope src overlaps src/a of running implementer ${running.result.sessionId}. Give each implementer separate files and directories.`,
      });
      await run({ agent: "implementer", task: "fix b", scope: ["src/b"] });
      assert.equal(registry.list().length, 2);
    } finally {
      handlers.session_shutdown({ reason: "quit" });
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "the parent may not edit files in a running implementer's scope",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "hang";
    const { run, registry, handlers } = load();
    const edit = (toolName: string, path: unknown) =>
      (
        handlers.tool_call as unknown as (
          event: unknown,
          ctx: unknown,
        ) => { block: boolean; reason: string } | undefined
      )({ toolName, input: { path } }, { cwd: process.cwd() });
    try {
      await run({ agent: "implementer", task: "fix a", scope: ["src/a"] });
      const [running] = registry.list();
      const blocked = edit("edit", "src/a/x.ts");
      assert.equal(blocked?.block, true);
      assert.equal(
        blocked?.reason,
        `src/a/x.ts is in the scope of running implementer ${running.result.sessionId}. Wait for its result, stop it, or change other files.`,
      );
      assert.equal(edit("write", join(process.cwd(), "src/a"))?.block, true);
      assert.equal(edit("edit", "src/b/x.ts"), undefined);
      assert.equal(edit("read", "src/a/x.ts"), undefined);
      // Once the implementer stops, its files are free again.
      registry.stop(running);
      await waitUntil(() => !isActive(running));
      assert.equal(edit("edit", "src/a/x.ts"), undefined);
    } finally {
      handlers.session_shutdown({ reason: "quit" });
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test("an unavailable model fails the call before any run starts", async () => {
  const { run, registry } = load();
  await assert.rejects(
    run({ agent: "scout", task: "look around", model: "fake/missing" }, "print"),
    {
      message: "Model fake/missing is not available. Use provider/id, for example: fake/fast",
    },
  );
  assert.equal(registry.list().length, 0);
});

test("RPC mode runs in the background, like the terminal", async () => {
  const { run, arrived, sent } = load();
  const started = await run({ agent: "scout", task: "look around" }, "rpc");
  assert.equal(started.details.background, true);
  assert.ok(started.details.results[0].runId);
  await arrived;
  assert.equal(sent.length, 1);
});

test("an aborted call in print mode stops its run", async () => {
  process.env.FAKE_PI_MODE = "hang";
  const { run, registry } = load();
  try {
    const controller = new AbortController();
    const pending = run({ agent: "scout", task: "wait" }, "print", controller.signal);
    const [live] = registry.list();
    await waitUntil(() => live.result.live !== undefined);
    controller.abort();
    const result = await pending;
    const [stopped] = result.details.results;
    assert.equal(stopped.progress.status, "stopped");
    assert.equal(stopped.progress.error, "Subagent was aborted");
    assert.equal(result.content[0].text.split("\n")[0], "Subagent was aborted.");
  } finally {
    delete process.env.FAKE_PI_MODE;
  }
});

test("a child that exits before it settles fails the run", async () => {
  process.env.FAKE_PI_MODE = "exit-mid-run";
  const { run } = load();
  try {
    const result = await run({ agent: "scout", task: "look" }, "print");
    const [child] = result.details.results;
    assert.equal(child.progress.status, "failed");
    assert.equal(child.progress.error, "Subagent exited before finishing: boom");
    assert.equal(child.output, "Error: Subagent exited before finishing: boom");
  } finally {
    delete process.env.FAKE_PI_MODE;
  }
});

test("a run that throws before its child starts fails", async () => {
  // mkdtemp under a missing temporary directory fails before Pi starts.
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = join(agentDir, "missing-tmp");
  const { run } = load();
  try {
    const result = await run({ agent: "scout", task: "look" }, "print");
    const [child] = result.details.results;
    assert.equal(child.progress.status, "failed");
    assert.match(child.progress.error ?? "", /^ENOENT/u);
    assert.equal(child.output, `Error: ${child.progress.error}`);
  } finally {
    if (previous === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previous;
    }
  }
});

test("a call needs exactly one mode and at most the configured tasks", async () => {
  const { run, registry } = load();
  const oneMode = {
    message: "Provide exactly one mode: agent or session + task, or tasks",
  };
  await assert.rejects(
    run({ agent: "scout", task: "a", tasks: [{ agent: "scout", task: "b" }] }),
    oneMode,
  );
  await assert.rejects(run({ task: "nobody to run it" }), oneMode);
  const tasks = Array.from({ length: 9 }, (_, index) => ({
    agent: "scout",
    task: `task ${index}`,
  }));
  await assert.rejects(run({ tasks }), {
    message: "At most 8 parallel subagent tasks are allowed",
  });
  assert.deepEqual(registry.list(), []);
});

test("a running session, or one named twice, does not start again", async () => {
  process.env.FAKE_PI_MODE = "hang";
  const { run, handlers, registry } = load();
  const sessionId = "scout-0000beef";
  const file = join(agentDir, "subagents", "sessions", `2026-01-01_${sessionId}.jsonl`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "session", cwd: process.cwd() })}\n`);
  const running = {
    message: `Subagent session ${sessionId} is already running`,
  };
  try {
    await assert.rejects(
      run({
        tasks: [
          { session: sessionId, task: "first" },
          { session: sessionId, task: "second" },
        ],
      }),
      running,
    );
    assert.deepEqual(registry.list(), []);
    await run({ session: sessionId, task: "first" });
    await assert.rejects(run({ session: sessionId, task: "again" }), running);
    assert.equal(registry.list().length, 1);
  } finally {
    handlers.session_shutdown();
    delete process.env.FAKE_PI_MODE;
    rmSync(file, { force: true });
  }
});

test(
  "a settled child that must be stopped keeps its result, with a warning",
  {
    timeout: 10_000,
  },
  async () => {
    // The child settles its run but never exits once stdin closes.
    process.env.FAKE_PI_MODE = "linger";
    const { run } = load();
    try {
      const result = await run({ agent: "scout", task: "answer" }, "print");
      const [child] = result.details.results;
      assert.equal(child.progress.status, "completed");
      assert.match(
        child.progress.warning ?? "",
        /^Pi did not exit after the run and was stopped with SIGTERM/u,
      );
      // The fake's answer separates its words with U+2028.
      assert.equal(child.output, "line\u2028same line");
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test("a long answer is cut off with a marker", async () => {
  process.env.FAKE_PI_MODE = "long";
  const { run } = load();
  try {
    const result = await run({ agent: "scout", task: "list" }, "print");
    const [{ output }] = result.details.results;
    assert.ok(output.endsWith("\n\n[Subagent output truncated]"));
    assert.match(output, /\nline 1999\n/u);
    assert.doesNotMatch(output, /line 2000/u);
  } finally {
    delete process.env.FAKE_PI_MODE;
  }
});

test(
  "a child's notification reaches the user with its session and type",
  {
    timeout: 15_000,
  },
  async () => {
    // The fake notifies when its run is aborted, here by the timeout.
    process.env.FAKE_PI_MODE = "partial";
    const { run, notices, levels } = load();
    try {
      for (const [sent, shown] of [
        ["warning", "warning"],
        ["error", "error"],
        ["debug", "info"],
      ]) {
        process.env.FAKE_PI_NOTIFY_TYPE = sent;
        notices.length = 0;
        levels.length = 0;
        // oxlint-disable-next-line no-await-in-loop -- Each case sets FAKE_PI_NOTIFY_TYPE for the child.
        const result = await run({ agent: "scout", task: "write slowly", timeoutMs: 300 }, "print");
        const [{ sessionId }] = result.details.results;
        assert.deepEqual(notices, [`${sessionId}: stopping`]);
        assert.deepEqual(levels, [shown]);
      }
    } finally {
      delete process.env.FAKE_PI_MODE;
      delete process.env.FAKE_PI_NOTIFY_TYPE;
    }
  },
);

test(
  "a failed cleanup of old subagent sessions shows a warning",
  {
    timeout: 5000,
  },
  async () => {
    // A session entry that cannot be read stops the cleanup.
    const sessions = join(agentDir, "subagents", "sessions");
    mkdirSync(sessions, { recursive: true });
    const broken = join(sessions, "2026-01-01_scout-0000dead.jsonl");
    symlinkSync(join(sessions, "missing"), broken);
    const { handlers } = load();
    const warnings: string[] = [];
    try {
      handlers.session_start(
        {},
        {
          sessionManager: { getBranch: () => [] },
          ui: {
            notify: (message: string, type: string) => {
              if (type === "warning") {
                warnings.push(message);
              }
            },
          },
        },
      );
      await waitUntil(() => warnings.length > 0);
      assert.deepEqual(warnings.length, 1);
      assert.match(warnings[0], /^Subagent session cleanup failed: ENOENT/u);
    } finally {
      rmSync(broken, { force: true });
    }
  },
);

test("a child that exits before it accepts the prompt fails the run", async () => {
  process.env.FAKE_PI_MODE = "crash";
  const { run } = load();
  try {
    const result = await run({ agent: "scout", task: "look" }, "print");
    const [child] = result.details.results;
    assert.equal(child.progress.status, "failed");
    assert.equal(child.progress.error, "Subagent process exited: boom");
    assert.equal(child.output, "Error: Subagent process exited: boom");
  } finally {
    delete process.env.FAKE_PI_MODE;
  }
});

test(
  "a timeout in print mode returns the partial output",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "partial";
    const { run, sent } = load();
    try {
      const result = await run({ agent: "scout", task: "write slowly", timeoutMs: 600 }, "print");
      assert.equal(result.details.results[0].progress.status, "timed_out");
      assert.match(
        result.content[0].text,
        /^Timed out: [^\n]+\n\nPartial output:\nUnfinished message:\nunfinished answer/u,
      );
      assert.equal(sent.length, 0);
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test("results of a shut-down session are never delivered", async () => {
  const { run, sent, handlers, registry } = load();
  await run({ agent: "scout", task: "look around" });
  handlers.session_shutdown();
  await waitUntil(() =>
    registry.list().every((subagent) => subagent.result.progress.status === "stopped"),
  );
  // Delivery follows in the same promise chain, before the next macrotask.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0);
});

test("background and foreground runs share one concurrency limit", async () => {
  process.env.FAKE_PI_MODE = "hang";
  const { registry, run } = load();
  try {
    await run({ agent: "scout", task: "first" });
    const [first] = registry.list();
    await waitUntil(() => first.result.live !== undefined);

    const statuses: string[] = [];
    registry.subscribe(() => {
      const [second] = registry.list();
      if (second !== first) {
        statuses.push(`${first.result.progress.status}/${second.result.progress.status}`);
      }
    });
    const foreground = run({ agent: "scout", task: "second" }, "print");
    const [second] = registry.list();
    await waitUntil(() => statuses.length > 0);
    assert.equal(second.result.progress.status, "pending");

    registry.stop(first);
    await waitUntil(() => second.result.live !== undefined);
    registry.stop(second);
    await foreground;
    const firstRunning = statuses.find((pair) => pair.endsWith("/running"));
    assert.equal(firstRunning, "stopped/running");
    assert.equal(second.result.progress.error, "Stopped by the user");
  } finally {
    // A failed assertion must not leave hanging children behind.
    for (const subagent of registry.list()) {
      registry.stop(subagent);
    }
    await waitUntil(() =>
      registry
        .list()
        .every(
          (subagent) =>
            subagent.result.progress.status !== "running" &&
            subagent.result.progress.status !== "pending",
        ),
    );
    delete process.env.FAKE_PI_MODE;
  }
});

test(
  "the parent stops queued and running background runs without a new turn",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "hang";
    const { run, registry, halt, sent } = load();
    try {
      const started = await run({
        tasks: [
          { agent: "scout", task: "first" },
          { agent: "scout", task: "second" },
        ],
      });
      const [first, second] = started.details.results.map((result) => result.runId as string);
      const live = registry.list().find((item) => item.result.runId === first);
      await waitUntil(() => live?.result.live !== undefined);

      // maxConcurrency is 1, so the second run waits for a slot.
      const queued = await halt({ runId: second });
      assert.equal(queued.details.status, "stopped");
      assert.match(queued.content[0].text, /^Stopped background subagent scout/u);
      const running = await halt({ runId: first });
      assert.equal(running.details.status, "stopped");
      await waitUntil(() => sent.length === 2);
      for (const { message, options } of sent) {
        assert.deepEqual(options, { triggerTurn: false, deliverAs: "steer" });
        const [result] = (message.details as SubagentDetails).results;
        assert.equal(result.progress.error, "Stopped by the parent agent");
      }

      const again = await halt({ runId: first });
      assert.match(again.content[0].text, /had already ended: stopped\.$/u);
      await assert.rejects(halt({ runId: "unknown" }), /Unknown background subagent run: unknown/u);
    } finally {
      for (const item of registry.list()) {
        registry.stop(item);
      }
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test("a user stop delivers the result without starting a turn", async () => {
  process.env.FAKE_PI_MODE = "hang";
  const { run, registry, sent } = load();
  try {
    await run({ agent: "scout", task: "look around" });
    const [live] = registry.list();
    await waitUntil(() => live.result.live !== undefined);
    registry.stop(live);
    await waitUntil(() => sent.length === 1);
    assert.deepEqual(sent[0].options, {
      triggerTurn: false,
      deliverAs: "steer",
    });
    const [result] = (sent[0].message.details as SubagentDetails).results;
    assert.equal(result.progress.error, "Stopped by the user");
  } finally {
    delete process.env.FAKE_PI_MODE;
  }
});

test("a saved result without a session ID renders as plain text", () => {
  const { renderResult } = load();
  const old = { ...fakeRun("scout-00000001", "completed").result };
  // Results saved before subagent sessions existed have no session ID.
  delete (old as Partial<typeof old>).sessionId;
  const lines = renderResult(
    {
      content: [{ type: "text", text: "Old answer" }],
      details: { mode: "single", results: [old] },
    },
    { expanded: false },
    theme,
    { invalidate: () => {} },
  )
    .render(WIDTH)
    .map((line) => line.trim());
  assert.deepEqual(lines, ["Old answer"]);
});

test(
  "a run stopped by a reload never reaches the closed runtime",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "partial";
    const { run, registry, handlers, close, notices, costs, appended } = load();
    try {
      await run({ agent: "scout", task: "write slowly" });
      const [live] = registry.list();
      await waitUntil(() => live.result.live?.streaming !== undefined);
      handlers.session_shutdown({ reason: "reload" });
      close();
      const reported = costs.length;
      // The child still reports a notification and a cost while it stops.
      await waitUntil(() => live.result.progress.status === "stopped");
      const stoppingCost = 0.01;
      assert.equal(live.result.usage.cost, stoppingCost);
      assert.deepEqual(notices, []);
      assert.equal(costs.length, reported);
      assert.deepEqual(appended, []);
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "parallel background runs notify independently and get a full runtime after queuing",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "hang";
    const { run, registry, peek, sent, arrived, handlers } = load();
    const footer: (string | undefined)[] = [];
    handlers.session_start(
      {},
      {
        mode: "tui",
        sessionManager: { getBranch: () => [] },
        ui: {
          notify: () => {},
          setStatus: (key: string, text?: string) => {
            assert.equal(key, "subagents");
            footer.push(text);
          },
        },
      },
    );
    try {
      const started = await run({
        timeoutMs: 40,
        tasks: [
          { agent: "scout", task: "unlimited", timeoutMs: 0 },
          { agent: "scout", task: "limited" },
        ],
      });
      const [first, second] = started.details.results;
      assert.ok(first.runId && second.runId && first.runId !== second.runId);
      const pastTimeLimitMs = 120;
      await new Promise((resolve) => setTimeout(resolve, pastTimeLimitMs));
      const listed = await peek();
      assert.deepEqual(
        listed.details.map((entry) => entry.status),
        ["pending", "running"],
      );
      assert.equal(sent.length, 0);
      assert.equal(footer.at(-1), "Subagents: 1 running · 1 queued");

      registry.stop(registry.active(first.sessionId as string) ?? assert.fail("no active run"));
      await arrived;
      assert.equal((sent[0].message.details as SubagentDetails).results[0].runId, first.runId);
      const secondStatus = await peek({ runId: second.runId });
      assert.equal(secondStatus.details[0].status, "running");
      // The budget sends a notice; twice the budget stops the run.
      const expectedMessages = 3;
      await waitUntil(() => sent.length === expectedMessages);
      assert.equal(sent[1].message.customType, OVERRUN_MESSAGE_TYPE);
      const secondFinal = await peek({ runId: second.runId });
      const [final] = secondFinal.details;
      assert.equal(final.status, "timed_out");
      assert.match(final.error ?? "", /80 ms runtime limit/u);
      assert.match(String(sent[2].message.content), /Timed out/u);
      assert.equal(footer.at(-1), undefined);
    } finally {
      handlers.session_shutdown();
      await waitUntil(() =>
        registry
          .list()
          .every(({ result }) => !["running", "pending"].includes(result.progress.status)),
      );
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "a background run past its budget sends one notice and keeps running",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "partial";
    const { run, arrived, sent, registry, handlers } = load();
    try {
      const started = await run({
        agent: "scout",
        task: "write slowly",
        timeoutMs: 300,
      });
      const [{ runId, sessionId }] = started.details.results;
      await arrived;
      assert.equal(sent.length, 1);
      assert.equal(sent[0].message.customType, OVERRUN_MESSAGE_TYPE);
      assert.equal(
        sent[0].message.content,
        `Background subagent scout (${sessionId}, run ID: ${runId}) has run 0.3s, past its 0.3s budget, and keeps running.\n` +
          "It has not used a tool yet.\n" +
          "It stops at 0.6s with its partial output.\n" +
          `If it is stuck or no longer needed, stop it with subagent_stop and runId ${runId}. Otherwise its result arrives when it ends; do not poll.`,
      );
      assert.deepEqual(sent[0].options, {
        triggerTurn: true,
        deliverAs: "steer",
      });
      assert.equal(registry.list()[0].result.progress.status, "running");
    } finally {
      handlers.session_shutdown();
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "a timeout delivers captured streaming text as partial output",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "partial";
    const { run, sent } = load();
    try {
      await run({
        agent: "scout",
        task: "write slowly",
        timeoutMs: 300,
      });
      await waitUntil(() => sent.length === 2);
      assert.match(
        String(sent[1].message.content),
        /Timed out: [^\n]+\n\nPartial output:\nUnfinished message:\nunfinished answer\n/u,
      );
      assert.deepEqual(sent[1].options, {
        triggerTurn: true,
        deliverAs: "steer",
      });
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "a timeout keeps the last finished message before the unfinished one",
  {
    timeout: 8000,
  },
  async () => {
    process.env.FAKE_PI_MODE = "partial-after-message";
    const { run, sent } = load();
    try {
      await run({
        agent: "scout",
        task: "write slowly",
        timeoutMs: 300,
      });
      await waitUntil(() => sent.length === 2);
      const content = String(sent[1].message.content);
      assert.match(
        content,
        /Partial output:\nfirst finding\n\nUnfinished message:\nunfinished answer\n/u,
      );
      assert.equal(content.split("unfinished answer").length, 2);
      const [result] = (sent[1].message.details as SubagentDetails).results;
      assert.equal(result.progress.status, "timed_out");
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test(
  "a settled run keeps its result if cleanup outlasts the timeout",
  {
    timeout: 8000,
  },
  async () => {
    // The child exits on its own 1.2 seconds after its stdin closes,
    // so its cleanup outlasts the timeout without a forced stop.
    process.env.FAKE_PI_MODE = "linger-briefly";
    const { run, arrived, sent, peek, handlers } = load();
    try {
      const started = await run({
        agent: "scout",
        task: "finish before cleanup",
        timeoutMs: 1000,
      });
      const [{ runId }] = started.details.results;
      await arrived;
      const finishedPeek = await peek({ runId });
      const [finished] = finishedPeek.details;
      assert.ok(finished.elapsedMs > 1000);
      assert.equal(finished.status, "completed");
      assert.equal(sent.length, 1);
    } finally {
      handlers.session_shutdown();
      delete process.env.FAKE_PI_MODE;
    }
  },
);

test("a session start rebuilds the list from the saved results", () => {
  const { registry, handlers } = load();
  const saved = fakeRun("scout-00000001", "completed").result;
  handlers.session_start(
    {},
    {
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            message: {
              role: "toolResult",
              toolName: "subagent",
              details: { mode: "single", results: [saved] },
            },
          },
          {
            type: "custom_message",
            customType: RESULT_MESSAGE_TYPE,
            details: {
              mode: "single",
              results: [fakeRun("worker-00000002", "failed").result],
            },
          },
        ],
      },
      ui: { notify: () => {} },
    },
  );
  assert.deepEqual(
    registry.list().map((run) => run.result.sessionId),
    ["worker-00000002", "scout-00000001"],
  );
});

test("a session start never restores a run as active", () => {
  const { registry, handlers } = load();
  const launch = fakeRun("scout-00000001", "pending").result;
  handlers.session_start(
    {},
    {
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            message: {
              role: "toolResult",
              toolName: "subagent",
              details: { mode: "single", background: true, results: [launch] },
            },
          },
        ],
      },
      ui: { notify: () => {} },
    },
  );
  assert.equal(registry.list().length, 1);
  // The session can be continued again.
  assert.equal(registry.active("scout-00000001"), undefined);
});

const start = (branch: unknown[]) => {
  const { handlers, sent } = load();
  handlers.session_start(
    {},
    {
      sessionManager: { getBranch: () => branch },
      ui: { notify: () => {} },
    },
  );
  return sent;
};

test("a session start reports interrupted launches once, without a turn", async () => {
  const sessionId = "scout-0000abcd";
  const sessions = join(agentDir, "subagents", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `2026-01-01_${sessionId}.jsonl`), "");
  const launch = {
    type: "message",
    message: {
      role: "toolResult",
      toolName: "subagent",
      details: {
        mode: "single",
        background: true,
        results: [
          {
            ...fakeRun(sessionId, "pending").result,
            id: "run-1",
            runId: "run-1",
          },
        ],
      },
    },
  };
  // The run recorded one turn that cost 0.05 before Pi closed.
  const recordedCost = 0.05;
  const recorded = {
    type: "custom",
    customType: USAGE_ENTRY_TYPE,
    data: {
      id: "run-1",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        cost: recordedCost,
        turns: 1,
      },
    },
  };

  const sent = start([launch, recorded]);
  // The message follows after the handler returns.
  assert.equal(sent.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  const [{ message, options }] = sent;
  assert.deepEqual(options, { triggerTurn: false, deliverAs: "steer" });
  assert.equal(message.customType, RESULT_MESSAGE_TYPE);
  assert.match(
    String(message.content),
    /^Background subagent interrupted:\n\nInterrupted: .*Its subagent session scout-0000abcd is saved\./u,
  );
  assert.match(String(message.content), /Run ID: run-1/u);
  const details = message.details as SubagentDetails;
  assert.equal(details.interrupted, true);
  // The report carries the run's recorded cost.
  assert.equal(details.results[0].usage.cost, recordedCost);

  // Once the message is saved, the launch has its result.
  const again = start([
    launch,
    { type: "custom_message", customType: RESULT_MESSAGE_TYPE, details },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(again.length, 0);
});

const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < COST_TOLERANCE, `${actual} != ${expected}`);

const usage = (cost: number) => ({
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
  turns: 1,
});

test("the subagent cost total is the newest recorded usage of each run on the branch", async () => {
  const { run, handlers, costs, appended } = load();
  const lastCost = () => {
    const [channel, data] = costs.at(-1) as [string, { cost: number }];
    assert.equal(channel, "subagents:cost");
    return data.cost;
  };
  const recorded = (id: string, cost: number) => ({
    type: "custom",
    customType: USAGE_ENTRY_TYPE,
    data: { id, usage: usage(cost) },
  });
  const olderCostOfA = 0.01;
  const costOfB = 0.005;
  const newerCostOfA = 0.02;
  const branchTotal = 0.025;
  const branch: unknown[] = [
    recorded("a", olderCostOfA),
    recorded("b", costOfB),
    recorded("a", newerCostOfA),
  ];
  const ctx = {
    sessionManager: { getBranch: () => branch },
    ui: { notify: () => {} },
  };
  handlers.session_start({}, ctx);
  near(lastCost(), branchTotal);

  // A run records its usage after each turn, before its result is saved.
  const result = await run({ agent: "scout", task: "look around" }, "print");
  const [entry] = appended;
  assert.equal(entry.customType, USAGE_ENTRY_TYPE);
  assert.deepEqual(entry.data, {
    id: result.details.results[0].id,
    usage: result.details.results[0].usage,
  });
  near(lastCost(), branchTotal + result.details.results[0].usage.cost);

  // Another branch has its own runs.
  handlers.session_tree({}, { sessionManager: { getBranch: () => [] } });
  near(lastCost(), 0);
});

test("agent files outside the package never load", () => {
  // The agent directory holds reviewer.md, and the project its own scout.md.
  const project = mkdtempSync(join(tmpdir(), "subagent-project-"));
  const previous = process.cwd();
  try {
    mkdirSync(join(project, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(project, ".pi", "agents", "scout.md"),
      "---\nname: scout\ndescription: knows this repo\ntools: read\n---\nRepo notes.",
    );
    process.chdir(project);
    const description = load().description();
    const listed = [...description.matchAll(/(?:Available agents: |\), )([a-z]+) \(/gu)].map(
      (match) => match[1],
    );
    assert.deepEqual(listed.toSorted(), ["analyst", "implementer", "researcher", "scout"]);
    assert.doesNotMatch(description, /knows this repo/u);
  } finally {
    process.chdir(previous);
    rmSync(project, { recursive: true, force: true });
  }
});
