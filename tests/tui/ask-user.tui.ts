import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";

import { waitUntil, withTempDir } from "../helpers.ts";
import { startFakeModel, text } from "./fake-model.ts";

const repo = resolve(import.meta.dirname, "../..");
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

const FORM = {
  questions: [
    {
      header: "Storage",
      question: "Where should the cache live?",
      options: [
        { label: "Memory", description: "Lost on restart", recommended: true },
        { label: "Disk", description: "Survives restarts" },
      ],
    },
    {
      header: "Scope",
      question: "Which commands should use it?",
      options: [{ label: "Build" }, { label: "Test" }],
    },
  ],
};

/** Starts Pi with only this extension in a tmux session inside `root`. */
function startPi(root: string, port: number, extraArgs: string[] = []) {
  const project = join(root, "project");
  const agent = join(root, "agent");
  const socket = join(root, "tmux.sock");
  writeFileSync(
    join(agent, "models.json"),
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
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: "fake",
      defaultModel: "fake-model",
      quietStartup: true,
    }),
  );
  const config = join(root, "tmux.conf");
  writeFileSync(
    config,
    "set -g extended-keys on\nset -g extended-keys-format csi-u\nset -sg escape-time 0\n",
  );

  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
  const command = [
    "env",
    `PI_CODING_AGENT_DIR=${agent}`,
    process.execPath,
    join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
    "--no-skills",
    "--no-extensions",
    ...extraArgs,
    "--extension",
    join(repo, "extensions/ask-user/index.ts"),
  ].join(" ");
  tmux(
    "-f",
    config,
    "new-session",
    "-d",
    "-s",
    "ask",
    "-x",
    "120",
    "-y",
    "45",
    "-c",
    project,
    command,
  );

  return {
    type: (value: string) => tmux("send-keys", "-t", "ask", "-l", value),
    press: (...keys: string[]) => tmux("send-keys", "-t", "ask", ...keys),
    screen(pattern: RegExp): Promise<string> {
      let last = "";
      return waitUntil(
        () => {
          last = tmux("capture-pane", "-p", "-t", "ask");
          return pattern.test(last) && last;
        },
        { timeoutMs: 15_000, intervalMs: 100, describe: () => `${pattern}. Screen:\n${last}` },
      );
    },
    stop: () => spawnSync("tmux", ["-S", socket, "kill-server"]),
  };
}

function makeDirs(root: string): { project: string; agent: string } {
  const project = join(root, "project");
  const agent = join(root, "agent");
  mkdirSync(project);
  mkdirSync(agent);
  return { project, agent };
}

type Pi = ReturnType<typeof startPi>;

/** A fake model that opens the form for a user message and again after the first answer. */
async function startFormModel() {
  const seen: { toolResults: string[]; systemPrompt: string } = {
    toolResults: [],
    systemPrompt: "",
  };
  const { server, port } = await startFakeModel((messages) => {
    seen.systemPrompt = text(messages[0]?.content);
    const last = messages.at(-1);
    if (last?.role === "user") {
      return { tool: "ask_user", args: FORM };
    }
    if (last?.role === "tool") {
      seen.toolResults.push(text(last.content));
      if (seen.toolResults.length === 1) {
        return { tool: "ask_user", args: FORM };
      }
      return { text: "Continuing in chat" };
    }
    return { text: "Unexpected model call" };
  });
  return { server, port, seen };
}

/** Sends the prompt, answers both questions, completes a file mention in a comment, and submits. */
async function answerForm(pi: Pi): Promise<void> {
  await pi.screen(/fake-model/u);
  pi.type("Set up the cache");
  pi.press("Enter");
  const form = await pi.screen(/Where should the cache live\?/u);
  assert.match(form, /○ Storage {2}│ {2}○ Scope {2}│ {2}Review/u);
  assert.match(form, /1\. Memory \(recommended\)/u);

  pi.press("Space", "Enter");
  await pi.screen(/● Storage[\s\S]*Which commands should use it\?/u);
  pi.press("Down", "Space", "Down");
  await pi.screen(/› Comment/u);
  pi.type("only in CI, see @alp");
  await pi.screen(/alpha\.ts/u);
  pi.press("Tab");
  await pi.screen(/see @alpha\.ts/u);
  pi.press("Enter");
  const review = await pi.screen(/› Submit/u);
  assert.match(review, /Storage: Where should the cache live\?\n\s+Selected: Memory/u);
  assert.match(review, /Selected: Test\n\s+Comment: only in CI, see @alpha\.ts/u);
  pi.press("Enter");
}

test(
  "a form collects answers, and a second form in the same turn is blocked",
  {
    skip: hasTmux ? false : "tmux is not installed",
    timeout: 40_000,
  },
  async () => {
    await withTempDir("pi-ask-user-tui-", async (root) => {
      const { project } = makeDirs(root);
      writeFileSync(join(project, "alpha.ts"), "alpha\n");

      const { server, port, seen } = await startFormModel();
      const pi = startPi(root, port);

      try {
        await answerForm(pi);

        const done = await pi.screen(/Continuing in chat/u);
        assert.match(done, /Storage: Memory/u);
        assert.match(done, /No form shown\. A form already opened/u);
        assert.equal(seen.toolResults.length, 2);
        assert.equal(
          seen.toolResults[0],
          [
            "1. Storage: Where should the cache live?",
            "   Selected: Memory",
            "2. Scope: Which commands should use it?",
            "   Selected: Test",
            "   Comment: only in CI, see @alpha.ts",
            "Respond to the user's comments in chat.",
          ].join("\n"),
        );
        assert.match(seen.toolResults[1], /^No form shown\./u);
        assert.match(seen.systemPrompt, /Talk in chat by default\./u);
      } finally {
        pi.stop();
        server.close();
      }
    });
  },
);

test(
  "a resumed session shows an old pi-ask call and its stored answer",
  {
    skip: hasTmux ? false : "tmux is not installed",
    timeout: 30_000,
  },
  async () => {
    await withTempDir("pi-ask-user-old-tui-", async (root) => {
      const { project } = makeDirs(root);
      const sessions = join(root, "sessions");
      mkdirSync(sessions);
      const fixture = JSON.parse(
        readFileSync(join(repo, "tests/extensions/ask-user/pi-ask-call.json"), "utf8"),
      );

      const usage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      const assistant = {
        role: "assistant",
        api: "openai-completions",
        provider: "fake",
        model: "fake-model",
        usage,
        timestamp: 0,
      };
      const session = SessionManager.create(project, sessions);
      session.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Set up the cache" }],
        timestamp: 0,
      });
      session.appendMessage({
        ...assistant,
        content: [
          {
            type: "toolCall",
            id: "old",
            name: "ask_user",
            arguments: fixture.arguments,
          },
        ],
        stopReason: "toolUse",
      } as never);
      session.appendMessage({
        role: "toolResult",
        toolCallId: "old",
        toolName: "ask_user",
        content: fixture.result.content,
        details: fixture.result.details,
        isError: false,
        timestamp: 0,
      });
      session.appendMessage({
        ...assistant,
        content: [{ type: "text", text: "Old answer received" }],
        stopReason: "stop",
      } as never);
      const file = session.getSessionFile();
      assert.ok(file);

      const pi = startPi(root, 1, ["--session-dir", sessions, "--session", file]);
      try {
        const screen = await pi.screen(/Old answer received/u);
        assert.match(
          screen,
          /ask_user\n\s+\(pi-ask format\)\n\s+Where should the cache live\?\n\s+Which commands should use it\?/u,
        );
        assert.match(screen, /Storage: Memory\n\s+Scope: \(no answer\)/u);
      } finally {
        pi.stop();
      }
    });
  },
);
