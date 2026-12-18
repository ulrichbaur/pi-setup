import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { installFakePiPackage, withTempDir } from "../../../helpers.ts";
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

const exec = promisify(execFile);
const PROMPT = "Delegate the listing";

const scoutAndParent: Script = (messages) => {
  const system = text(messages.find((m) => m.role === "system")?.content);
  const last = messages.at(-1);
  const lastText = text(last?.content);
  // The child is a real second Pi process with the scout's prompt.
  if (system.includes("You are a scout")) {
    return last?.role === "tool"
      ? { text: "Scout found the files" }
      : { tool: "ls", args: { path: "." } };
  }
  if (last?.role === "user" && lastText === PROMPT) {
    return {
      tool: "subagent",
      args: { agent: "scout", task: "TASK list" },
    };
  }
  if (last?.role === "tool" && lastText.includes("Scout found the files")) {
    return { text: "Parent got: Scout found the files" };
  }
  if (lastText.includes("Started in the background")) {
    return { text: "Parent was not given the result" };
  }
  return { text: "Unexpected request" };
};

async function runPrintMode({ agentDir, sessions, cwd }: PiDirs): Promise<string> {
  const run = exec(process.execPath, [piCli, "--print", ...piFlags(sessions), PROMPT], {
    cwd,
    env: { ...piEnv(agentDir), PI_SKIP_VERSION_CHECK: "1" },
    timeout: 25_000,
  });
  run.child.stdin?.end();
  const { stdout } = await run;
  return stdout;
}

// The tool result of the subagent call in the parent's only saved session.
async function savedSubagentResult(sessions: string) {
  const [file] = await readdir(sessions);
  const saved = await readFile(join(sessions, file), "utf8");
  const entries = saved
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "subagent",
  )?.message;
}

test(
  "print mode waits for a real subagent and hands its result to the parent",
  {
    skip: process.platform === "win32",
    timeout: 30_000,
  },
  async () => {
    await withTempDir("pi-subagent-print-", async (root) => {
      const dirs = await createPiDirs(root);
      const { agentDir } = dirs;
      await writeFile(join(dirs.cwd, "notes.txt"), "a file to list\n");
      installFakePiPackage(agentDir, "pi-smart-fetch");
      installFakePiPackage(agentDir, "pi-web-search");

      await withFakeModel(scoutAndParent, async (port) => {
        await writeFakeModels(agentDir, port);
        const stdout = await runPrintMode(dirs);
        assert.match(stdout, /Parent got: Scout found the files/u);

        // The parent's saved tool result holds the finished run itself.
        const toolResult = await savedSubagentResult(dirs.sessions);
        assert.ok(toolResult, "no subagent tool result was saved");
        assert.equal(toolResult.details.background, undefined);
        const [result] = toolResult.details.results;
        assert.equal(result.runId, undefined);
        assert.equal(result.progress.status, "completed");

        // The child saved its own session.
        const childSessions = await readdir(join(agentDir, "subagents", "sessions"));
        assert.ok(
          childSessions.some((name) => name.endsWith(`_${result.sessionId}.jsonl`)),
          `no session file for ${result.sessionId}: ${childSessions.join(", ")}`,
        );
      });
    });
  },
);
