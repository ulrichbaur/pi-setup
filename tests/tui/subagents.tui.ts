import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

import { installFakePiPackage, waitUntil } from "../helpers.ts";
import { type Reply, type Script, startFakeModel, text } from "./fake-model.ts";

// Drives the real Pi TUI in a private tmux server against a fake model.
// Run it with `pnpm test:tui`; it needs tmux.

const REPO = resolve(import.meta.dirname, "..", "..");
const PI_CLI = join(REPO, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const DEFAULT_WAIT_MS = 20_000;
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

const busyChild = Promise.withResolvers<Reply>();
const busyParent = Promise.withResolvers<Reply>();
const busyParentStreaming = Promise.withResolvers<void>();

type Messages = Parameters<Script>[0];

/** The scout child replies by its task. */
function scoutReply(users: string[], lastRole: string | undefined): Reply | Promise<Reply> {
  const task = users[0] ?? "";
  if (task.includes("TASK busy")) {
    return busyChild.promise;
  }
  if (task.includes("TASK wait")) {
    return { tool: "ls", args: { path: "." } };
  }
  if (task.includes("TASK ask")) {
    // A resumed session ends with the parent's answer.
    return users.slice(1).some((user) => user.includes("blue"))
      ? { text: "Scout chose blue" }
      : { tool: "ask_parent", args: { question: "Which color?" } };
  }
  if (lastRole === "tool") {
    return { text: "Scout found the files" };
  }
  return { tool: "ls", args: { path: "." } };
}

function resumedReply(messages: Messages): Reply {
  const told = messages.some((message) =>
    text(message.content).includes("Background subagent interrupted"),
  );
  return {
    text: told ? "Parent knows about the interrupted run" : "Parent missed the interruption",
  };
}

/** The busy parent starts its child, then holds its next reply until the test releases it. */
function busyReply(
  messages: Messages,
  lastRole: string | undefined,
  lastText: string,
): Reply | Promise<Reply> {
  if (lastText.includes("Background subagent result")) {
    const readFinished = messages.some(
      (message) => message.role === "tool" && text(message.content).includes("a file to list"),
    );
    return {
      text: readFinished ? "Parent got the result after read" : "Parent lost read",
    };
  }
  if (lastRole !== "tool") {
    return {
      tool: "subagent",
      args: { agent: "scout", task: "TASK busy" },
    };
  }
  if (!lastText.includes("Started in the background:")) {
    return { text: "Parent missed steering" };
  }
  busyParentStreaming.resolve();
  return busyParent.promise;
}

/** The parent's reply to a background result. */
function resultReply(lastText: string, scenario: string | undefined): Reply {
  // A question arrives with the result; the parent answers by continuing.
  const asked = /The subagent asks: .*\n.*session (scout-[0-9a-f]{8})/u.exec(lastText);
  if (asked) {
    return { tool: "subagent", args: { session: asked[1], task: "blue" } };
  }
  // A user stop must not start a turn, so this reply marks a bug.
  if (scenario?.includes("live")) {
    return { text: "Parent reacted to the stop" };
  }
  if (scenario?.includes("ask")) {
    return { text: "Parent done asking" };
  }
  return { text: "Parent got the result" };
}

/** The parent's reply to its own subagent tool call. */
function toolResultReply(scenario: string | undefined): Reply {
  if (scenario?.includes("live")) {
    return { text: "Parent waits for live run" };
  }
  if (scenario?.includes("interrupt")) {
    return { text: "Parent waits for the run to be interrupted" };
  }
  if (scenario?.includes("background")) {
    return { text: "Parent waits" };
  }
  return {
    text: scenario?.includes("ask") ? "Parent waits for the answer" : "Parent done",
  };
}

/** The parent's first reply to a SCENARIO prompt. */
function startReply(scenario: string | undefined): Reply {
  if (scenario?.includes("foreground")) {
    return { tool: "subagent", args: { agent: "scout", task: "TASK list" } };
  }
  if (scenario?.includes("ask")) {
    return { tool: "subagent", args: { agent: "scout", task: "TASK ask" } };
  }
  if (scenario?.includes("live") || scenario?.includes("interrupt")) {
    return {
      tool: "subagent",
      args: { agent: "scout", task: "TASK wait" },
    };
  }
  if (scenario?.includes("background")) {
    return {
      tool: "subagent",
      args: { agent: "scout", task: "TASK list" },
    };
  }
  return { text: "Nothing to do" };
}

// The parent sees SCENARIO prompts; the child uses the built-in scout role.
const script: Script = (messages) => {
  const system = text(messages.find((m) => m.role === "system")?.content);
  const users = messages.filter((m) => m.role === "user").map((m) => text(m.content));
  const last = messages.at(-1);
  const lastText = text(last?.content);

  if (system.includes("You are a scout")) {
    return scoutReply(users, last?.role);
  }

  const scenario = users.toReversed().find((user) => user.includes("SCENARIO"));
  if (scenario?.includes("resumed")) {
    return resumedReply(messages);
  }
  if (scenario?.includes("busy")) {
    return busyReply(messages, last?.role, lastText);
  }
  if (lastText.includes("Background subagent result")) {
    return resultReply(lastText, scenario);
  }
  if (last?.role === "tool") {
    return toolResultReply(scenario);
  }
  return startReply(scenario);
};

let root = "";
let project = "";
let agentDir = "";
let tmuxConfig = "";
// The socket lives in the test's folder, so cleanup removes it too.
let socket = "";
let server: Server | undefined;

const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
const screen = () => tmux("capture-pane", "-p", "-t", "pi");
const type = (value: string) => tmux("send-keys", "-t", "pi", "-l", value);
const press = (...keys: string[]) => tmux("send-keys", "-t", "pi", ...keys);

/** The subagent rows in the /tasks view, one per session. */
function agentRows(screenText: string): number {
  return screenText.match(/agent {2}scout-[0-9a-f]{8}/gu)?.length ?? 0;
}

function waitFor(pattern: RegExp, timeoutMs = DEFAULT_WAIT_MS): Promise<string> {
  let last = "";
  return waitUntil(
    () => {
      last = screen();
      return pattern.test(last) && last;
    },
    { timeoutMs, intervalMs: 100, describe: () => `${pattern}. Screen:\n${last}` },
  );
}

/** Starts Pi in the tmux session "pi", which ends when Pi exits. */
function startPi(...args: string[]): void {
  // The agent directory is set inside the command, because the shell that
  // tmux starts may set its own from the user's profile.
  const command = [
    "env",
    `PI_CODING_AGENT_DIR=${agentDir}`,
    process.execPath,
    PI_CLI,
    "--no-skills",
    "--no-extensions",
    "--extension",
    join(REPO, "extensions/background-work/index.ts"),
    "--extension",
    join(REPO, "extensions/pi-statusline/index.ts"),
    ...args,
  ].join(" ");
  tmux(
    "-f",
    tmuxConfig,
    "new-session",
    "-d",
    "-s",
    "pi",
    "-x",
    "120",
    "-y",
    "40",
    "-c",
    project,
    command,
  );
}

before(async () => {
  if (!hasTmux) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "pi-setup-tui-"));
  socket = join(root, "tmux.sock");
  agentDir = join(root, "agent");
  project = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  installFakePiPackage(agentDir, "pi-smart-fetch");
  installFakePiPackage(agentDir, "pi-web-search");
  mkdirSync(project);
  writeFileSync(join(project, "notes.txt"), "a file to list\n");

  const fake = await startFakeModel(script);
  ({ server } = fake);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${fake.port}/v1`,
          api: "openai-completions",
          apiKey: "fake",
          models: [
            {
              id: "fake-model",
              contextWindow: 100_000,
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "fake",
      defaultModel: "fake-model",
      quietStartup: true,
    }),
  );
  tmuxConfig = join(root, "tmux.conf");
  writeFileSync(
    tmuxConfig,
    "set -g extended-keys on\nset -g extended-keys-format csi-u\nset -sg escape-time 0\n",
  );

  startPi();
  await waitFor(/fake-model/u);
});

after(() => {
  if (!hasTmux) {
    return;
  }
  spawnSync("tmux", ["-S", socket, "kill-server"]);
  server?.close();
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

const skip = hasTmux ? false : "tmux is not installed";

test(
  "a terminal run returns at once, then shows its result, transcript, and cost",
  {
    skip,
  },
  async () => {
    type("SCENARIO foreground");
    press("Enter");
    await waitFor(/Parent done/u);
    const done = await waitFor(/Parent got the result/u);
    assert.match(done, /Background subagent finished/u);
    assert.match(done, /✓ scout/u);
    assert.match(done, /Scout found the files/u);
    assert.match(done, /sub \$0\.\d+/u);

    press("C-o");
    const expanded = await waitFor(/Session: .*scout-/u);
    assert.match(expanded, /Task: TASK list/u);
    press("C-o");
    await waitFor(/^(?![\s\S]*Session: )/u);
  },
);

test(
  "a subagent asks the parent, which resumes it with the answer",
  {
    skip,
  },
  async () => {
    type("SCENARIO ask");
    press("Enter");
    const done = await waitFor(/Parent done asking/u);
    assert.match(done, /\? Asks the parent: Which color\?/u);
    assert.match(done, /continues scout-/u);
    assert.match(done, /Scout chose blue/u);
    assert.doesNotMatch(done, /waiting for your answer/u);
    type("/tasks");
    press("Enter");
    assert.equal(agentRows(await waitFor(/Subagent history/u)), 2);
    press("Enter");
    const history = await waitFor(/Finished: read-only/u);
    assert.match(history, /Task: TASK ask/u);
    assert.match(history, /Which color\?/u);
    assert.match(history, /Task: blue/u);
    assert.match(history, /Scout chose blue/u);
    press("Escape");
    await waitFor(/Subagent history/u);
    press("Escape");
    await waitFor(/^(?![\s\S]*Background work)/u);
  },
);

test(
  "a background run delivers and its transcript opens read-only",
  {
    skip,
  },
  async () => {
    type("SCENARIO background");
    press("Enter");
    await waitFor(/Parent waits/u);
    await waitFor(/Background subagent finished/u);
    const final = await waitFor(/Parent got the result/u);
    assert.match(final, /Scout found the files/u);

    type("/tasks");
    press("Enter");
    const list = await waitFor(/Subagent history/u);
    const sessionsSoFar = 3;
    assert.equal(agentRows(list), sessionsSoFar);
    assert.match(list, /agent {2}scout-\w+ +Completed/u);
    assert.doesNotMatch(list, /open session/u);
    press("Enter");
    const detail = await waitFor(/Finished: read-only/u);
    assert.match(detail, /Scout found the files/u);
    assert.doesNotMatch(detail, /steer|follow-up|open session/u);
    type("ignored input");
    press("C-o");
    assert.match(screen(), /Finished: read-only/u);
    assert.doesNotMatch(screen(), /ignored input/u);
    press("Escape");
    await waitFor(/Subagent history/u);
    press("Escape");
    await waitFor(/^(?![\s\S]*Background work)/u);
  },
);

test(
  "a live transcript stays read-only and the selected run can be cancelled",
  {
    skip,
  },
  async () => {
    type("SCENARIO live");
    press("Enter");
    await waitFor(/Parent waits for live run/u);
    await waitFor(/Subagents: 1 running/u);
    type("/tasks");
    press("Enter");
    // The running subagent is first, under Active.
    const sessionsSoFar = 4;
    assert.equal(agentRows(await waitFor(/Active/u)), sessionsSoFar);
    press("Enter");
    const live = await waitFor(/Read-only · PgUp\/PgDn scroll · x stop/u);
    assert.match(live, /ls/u);
    assert.doesNotMatch(live, /steer|follow-up|open session/u);
    press("PPage");
    press("NPage");
    press("x");
    await waitFor(/Finished: read-only/u);
    assert.match(screen(), /Stopped by the user/u);
    press("Escape");
    // A stop is neither a success nor a failure.
    const list = await waitFor(/agent {2}scout-[0-9a-f]{8} +Stopped/u);
    assert.match(list, /Subagent history/u);
    press("Escape");
    // The stopped result shows in the chat, but the parent stays idle.
    await waitFor(/^(?![\s\S]*Background work)[\s\S]*Error: Stopped by the user/u);
    await new Promise((done) => setTimeout(done, 1000));
    assert.doesNotMatch(screen(), /Parent reacted to the stop/u);
  },
);

test(
  "a completion steers a busy parent without dropping its tool call",
  {
    skip,
    timeout: 30_000,
  },
  async () => {
    type("SCENARIO busy");
    press("Enter");
    try {
      await busyParentStreaming.promise;
      await waitFor(/Subagents: 1 running/u);
      busyChild.resolve({ text: "Scout finished during the parent stream" });
      await waitFor(/^(?![\s\S]*Subagents: 1 running)/u);
      busyParent.resolve({ tool: "read", args: { path: "notes.txt" } });
      const result = await waitFor(
        /Parent got the result after read|Parent (missed steering|lost read)/u,
      );
      assert.match(result, /Parent got the result after read/u);
    } finally {
      busyChild.resolve({ text: "Scout finished" });
      busyParent.resolve({ text: "Parent finished" });
    }
  },
);

test(
  "a resumed session tells the model about a run its close interrupted",
  {
    skip,
    timeout: 40_000,
  },
  async () => {
    type("SCENARIO interrupt");
    press("Enter");
    await waitFor(/Parent waits for the run to be interrupted/u);
    await waitFor(/Subagents: 1 running/u);
    // The child saves its session after its first model reply.
    const sessions = join(agentDir, "subagents", "sessions");
    const existing = new Set(readdirSync(sessions));
    await waitUntil(() => readdirSync(sessions).some((name) => !existing.has(name)), {
      intervalMs: 100,
      describe: () => "a saved subagent session",
    });

    press("C-d");
    await waitUntil(
      () => spawnSync("tmux", ["-S", socket, "has-session", "-t", "pi"]).status !== 0,
      {
        intervalMs: 100,
        describe: () => "Pi to exit",
      },
    );

    startPi("--continue");
    const resumed = await waitFor(/Background subagent interrupted/u);
    assert.match(resumed, /Interrupted when its session closed/u);
    assert.match(resumed, /session\s+scout-[0-9a-f]{8}\s+is\s+saved/u);
    assert.doesNotMatch(resumed, /Parent knows about the interrupted run/u);
    type("SCENARIO resumed");
    press("Enter");
    await waitFor(/Parent knows about the interrupted run/u);
  },
);
