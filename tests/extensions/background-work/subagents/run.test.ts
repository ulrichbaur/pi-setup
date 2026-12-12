import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyEvent,
  assertAvailableModel,
  finalStatus,
  namedSkills,
  planRun,
  selectSubagentModel,
  subagentArguments,
  subagentToolSelectionArgs,
  taskMessage,
} from "../../../../extensions/background-work/subagents/run.ts";
import { withTempDir } from "../../../helpers.ts";

test("a run uses the requested model, then the first available preference, then the parent's", () => {
  const preferences = ["codex/luna", "go/deepseek"];
  const all = new Set(["codex/luna", "go/deepseek", "codex/sol"]);
  assert.equal(
    selectSubagentModel("codex/sol", preferences, all, "go/deepseek"),
    "codex/sol",
  );
  // A listed parent model does not win over an earlier preference.
  assert.equal(
    selectSubagentModel(undefined, preferences, all, "go/deepseek"),
    "codex/luna",
  );
  assert.equal(
    selectSubagentModel(
      undefined,
      preferences,
      new Set(["go/deepseek"]),
      "codex/sol",
    ),
    "go/deepseek",
  );
  assert.equal(
    selectSubagentModel(undefined, preferences, new Set(), "codex/sol"),
    "codex/sol",
  );
  assert.equal(selectSubagentModel(undefined, [], all, undefined), undefined);
});

test("a requested model must have credentials", () => {
  const available = new Set(["go/deepseek", "codex/luna"]);
  assert.doesNotThrow(() => assertAvailableModel("go/deepseek", available, []));
  assert.throws(
    () => assertAvailableModel("deepseek", available, ["codex/luna", "x/y"]),
    {
      message:
        "Model deepseek is not available. Use provider/id, for example: codex/luna",
    },
  );
  assert.throws(() => assertAvailableModel("go/glm", available, []), {
    message:
      "Model go/glm is not available. Use provider/id, for example: codex/luna, go/deepseek",
  });
  assert.throws(() => assertAvailableModel("go/glm", new Set(), []), {
    message: "Model go/glm is not available: no model has credentials in Pi",
  });
});

test("selects custom tools for child Pi processes", () => {
  assert.deepEqual(
    subagentToolSelectionArgs(["read", "web_search", "batch_web_fetch"]),
    ["--tools", "read,web_search,batch_web_fetch"],
  );
  assert.deepEqual(subagentToolSelectionArgs([]), ["--no-tools"]);
});

test("child Pi processes run in RPC mode with the agent's settings", () => {
  const args = subagentArguments({
    tools: ["read", "web_search", "web_fetch"],
    extensions: [
      "/agent/npm/node_modules/pi-web-search",
      "/agent/npm/node_modules/pi-smart-fetch",
    ],
    skills: [{ name: "review", filePath: "/skills/review/SKILL.md" }],
    systemPromptPath: "/tmp/scout.md",
    model: "openai/gpt-5",
    thinkingLevel: "high",
    sessionArgs: [
      "--session-dir",
      "/sessions",
      "--session-id",
      "scout-1a2b3c4d",
    ],
  });
  assert.deepEqual(args.slice(0, 8), [
    "--mode",
    "rpc",
    "--session-dir",
    "/sessions",
    "--session-id",
    "scout-1a2b3c4d",
    "--no-skills",
    "--no-extensions",
  ]);
  assert.ok(!args.includes("-p"));
  assert.deepEqual(args.slice(-6), [
    "--model",
    "openai/gpt-5",
    "--thinking",
    "high",
    "--append-system-prompt",
    "/tmp/scout.md",
  ]);
  assert.deepEqual(args.slice(8, 16), [
    "--tools",
    "read,web_search,web_fetch",
    "--extension",
    "/agent/npm/node_modules/pi-web-search",
    "--extension",
    "/agent/npm/node_modules/pi-smart-fetch",
    "--skill",
    "/skills/review/SKILL.md",
  ]);
  const minimal = {
    tools: [],
    extensions: [],
    skills: [],
    systemPromptPath: "/tmp/x.md",
    sessionArgs: [],
  };
  assert.ok(
    subagentArguments({
      ...minimal,
      model: "a/b",
      thinkingLevel: "off",
    }).includes("off"),
  );
  assert.ok(!subagentArguments(minimal).includes("--thinking"));
  assert.ok(!subagentArguments(minimal).includes("--subagent-scope"));
  const scoped = subagentArguments({
    ...minimal,
    scope: ["/repo/src", "/repo/a.ts"],
  });
  const flag = scoped.indexOf("--subagent-scope");
  assert.deepEqual(JSON.parse(scoped[flag + 1]), ["/repo/src", "/repo/a.ts"]);
});

test("a task names its skills and how to apply conversation steps", () => {
  assert.equal(taskMessage("look around", []), "Task: look around");
  const message = taskMessage("review the branch", [
    { name: "review", filePath: "/skills/review/SKILL.md" },
    { name: "security-review", filePath: "/skills/security/SKILL.md" },
  ]);
  assert.match(message, /^Task: review the branch\n\n/);
  assert.match(message, /Apply these skills: review, security-review\./);
  assert.match(message, /skip the discussion steps, which the parent handles/);
});

test("named skills must be loaded", () => {
  const loaded = [
    { name: "review", filePath: "/skills/review/SKILL.md" },
    { name: "commit", filePath: "/skills/commit/SKILL.md" },
  ];
  assert.deepEqual(namedSkills(["review"], loaded), [loaded[0]]);
  assert.deepEqual(namedSkills([], loaded), []);
  assert.throws(() => namedSkills(["reviw"], loaded), {
    message: "Skill reviw is not loaded. Loaded skills: commit, review",
  });
  assert.throws(() => namedSkills(["review"], []), {
    message: "Skill review is not loaded: Pi has no skills loaded",
  });
});

const AGENTS = [
  {
    name: "scout",
    description: "recon",
    tools: ["read"],
    extensions: [],
    missing: [],
    modelPreferences: [],
    systemPrompt: "",
    source: "package" as const,
  },
  {
    name: "worker",
    description: "edits",
    tools: ["read", "edit"],
    extensions: [],
    missing: [],
    modelPreferences: [],
    systemPrompt: "",
    source: "package" as const,
  },
];

test("an agent that edits needs a scope, and no other agent takes one", () => {
  const plan = planRun(
    { agent: "worker", task: "fix", scope: ["src", "/elsewhere/notes.md"] },
    AGENTS,
    "/repo",
    "/sessions",
  );
  assert.deepEqual(plan.scope, ["/repo/src", "/elsewhere/notes.md"]);
  assert.throws(
    () =>
      planRun({ agent: "worker", task: "fix" }, AGENTS, "/repo", "/sessions"),
    {
      message: "worker needs a scope: the files and directories it may change",
    },
  );
  assert.throws(
    () =>
      planRun(
        { agent: "scout", task: "look", scope: ["src"] },
        AGENTS,
        "/repo",
        "/sessions",
      ),
    { message: "scout takes no scope; only implementer changes files" },
  );
  assert.equal(
    planRun({ agent: "scout", task: "look" }, AGENTS, "/repo", "/sessions")
      .scope,
    undefined,
  );
});

test("a new run gets a fresh session named after its task", () => {
  const plan = planRun(
    { agent: "scout", task: "Map the\n  auth module" },
    AGENTS,
    "/repo",
    "/sessions",
  );
  assert.equal(plan.agent.name, "scout");
  assert.equal(plan.cwd, "/repo");
  assert.equal(plan.target.kind, "new");
  assert.match(plan.target.id, /^scout-[0-9a-f]{8}$/);
  assert.equal(
    plan.target.kind === "new" && plan.target.name,
    "scout: Map the auth module",
  );
  assert.throws(
    () => planRun({ task: "x" }, AGENTS, "/repo", "/sessions"),
    /Provide an agent or a session/,
  );
});

test("a resumed run keeps its agent and working directory", async () => {
  await withTempDir("subagent-sessions-", (directory) => {
    const path = join(
      directory,
      "2026-10-25T10-00-00-000Z_worker-0a1b2c3d.jsonl",
    );
    writeFileSync(
      path,
      `${JSON.stringify({ type: "session", id: "worker-0a1b2c3d", cwd: "/elsewhere" })}\n`,
    );
    const plan = planRun(
      { session: "worker-0a1b2c3d", task: "Also add tests", scope: ["tests"] },
      AGENTS,
      "/repo",
      directory,
    );
    assert.equal(plan.agent.name, "worker");
    assert.equal(plan.cwd, "/elsewhere");
    // A continued run declares its own scope, in its session's directory.
    assert.deepEqual(plan.scope, ["/elsewhere/tests"]);
    assert.deepEqual(plan.target, {
      kind: "resume",
      id: "worker-0a1b2c3d",
      path,
    });

    const resume = (request: object) =>
      planRun(
        { task: "x", scope: ["tests"], ...request },
        AGENTS,
        "/repo",
        directory,
      );
    assert.throws(
      () => resume({ session: "worker-0a1b2c3d", agent: "scout" }),
      /belongs to worker, not scout/,
    );
    assert.throws(
      () => resume({ session: "worker-0a1b2c3d", cwd: "/repo" }),
      /cwd cannot be combined with session/,
    );
    assert.throws(
      () => resume({ session: "worker-ffffffff" }),
      /Unknown subagent session worker-ffffffff/,
    );
    assert.throws(
      () => resume({ session: "../worker" }),
      /Malformed subagent session id/,
    );

    writeFileSync(path, "not json\n");
    assert.throws(() => resume({ session: "worker-0a1b2c3d" }), {
      message: `${path}: session header is not valid JSON`,
    });
  });
});

test("progress tracks tools that run at the same time", () => {
  const result: Parameters<typeof applyEvent>[0] = {
    agent: "scout",
    task: "t",
    sessionId: "scout-00000001",
    output: "",
    exitCode: -1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    },
    progress: {
      status: "running",
      recentTools: [],
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
    },
  };
  const start = (id: string, toolName: string, path: string) =>
    applyEvent(result, {
      type: "tool_execution_start",
      toolCallId: id,
      toolName,
      args: { path },
    });
  const end = (id: string) =>
    applyEvent(result, { type: "tool_execution_end", toolCallId: id });

  start("a", "ls", "lib");
  start("b", "read", "lib/x.ts");
  assert.equal(result.progress.currentTool, "read");
  end("a");
  assert.equal(result.progress.currentTool, "read");
  end("b");
  assert.equal(result.progress.currentTool, undefined);
  assert.deepEqual(result.progress.recentTools, [
    { tool: "ls", args: "lib" },
    { tool: "read", args: "lib/x.ts" },
  ]);
  assert.equal(result.progress.toolCount, 2);
});

test("a successful retry clears the failed turn's error", () => {
  const result: Parameters<typeof applyEvent>[0] = {
    agent: "scout",
    task: "t",
    sessionId: "scout-00000001",
    output: "",
    exitCode: -1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    },
    progress: {
      status: "running",
      recentTools: [],
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
    },
  };
  const turn = (message: Record<string, unknown>) =>
    applyEvent(result, {
      type: "message_end",
      message: { role: "assistant", content: "", ...message },
    });

  turn({ stopReason: "error", errorMessage: "fetch failed" });
  assert.equal(result.progress.error, "fetch failed");
  turn({ stopReason: "stop", content: "Done." });
  assert.equal(result.progress.error, undefined);
  assert.equal(result.output, "Done.");

  turn({ stopReason: "aborted" });
  assert.equal(result.progress.error, "Agent stopped: aborted");
  applyEvent(result, {
    type: "auto_retry_end",
    success: false,
    finalError: "529 overloaded",
  });
  assert.equal(result.progress.error, "529 overloaded");
});

test("a settled run survives a forced stop; other failures do not", () => {
  assert.equal(finalStatus(0, true, false, undefined), "completed");
  assert.equal(finalStatus(1, true, true, undefined), "completed");
  assert.equal(finalStatus(1, false, true, undefined), "failed");
  assert.equal(finalStatus(1, true, false, undefined), "failed");
  assert.equal(finalStatus(0, true, false, "fetch failed"), "failed");
});

test("a question to the parent counts only when the run ends with it", () => {
  const result: Parameters<typeof applyEvent>[0] = {
    agent: "scout",
    task: "t",
    sessionId: "scout-00000001",
    output: "",
    exitCode: -1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      turns: 0,
    },
    progress: {
      status: "running",
      recentTools: [],
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
    },
  };
  const ask = (id: string, question: string) => {
    applyEvent(result, {
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "ask_parent",
      args: { question },
    });
    applyEvent(result, {
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "ask_parent",
      result: { details: { question } },
    });
  };

  ask("a", "Which database?");
  assert.equal(result.question, "Which database?");
  applyEvent(result, {
    type: "message_end",
    message: {
      role: "assistant",
      content: "Picked Postgres.",
      stopReason: "stop",
    },
  });
  assert.equal(result.question, undefined);
  ask("b", "Which port?");
  assert.equal(result.question, "Which port?");
});
