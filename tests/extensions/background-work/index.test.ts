import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { fakePi, installFakePiPackage } from "../../helpers.ts";

// The features resolve the agent directory when they load, so it is set
// before the import.
const agentDir = mkdtempSync(join(tmpdir(), "background-work-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
installFakePiPackage(agentDir, "pi-smart-fetch");
installFakePiPackage(agentDir, "pi-web-search");
process.env.PI_CODING_AGENT_DIR = agentDir;
const { default: backgroundWork } = await import("../../../extensions/background-work/index.ts");

async function load() {
  const pi = fakePi();
  await backgroundWork(pi.api);
  const notices: string[] = [];
  const ctx = {
    mode: "tui",
    sessionManager: {
      getSessionId: () => "00112233-4455-6677-8899-aabbccddeeff",
      getBranch: () => [],
    },
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: () => {},
    },
  };
  await pi.emit("session_start", {}, ctx);
  return { tools: [...pi.tools.keys()], notices, pi };
}

test("a broken subagent config leaves the shell tasks working", async () => {
  const config = join(agentDir, "subagents.json");
  writeFileSync(config, "{ broken");
  const { tools, notices } = await load();
  assert.deepEqual(tools, ["task_start", "task_stop", "task_status"]);
  assert.deepEqual(notices, [`Subagents not loaded: ${config}: invalid JSON`]);
});

test("both features register when nothing fails", async () => {
  writeFileSync(join(agentDir, "subagents.json"), "{}");
  const { tools, notices } = await load();
  assert.deepEqual(tools.toSorted(), [
    "subagent",
    "subagent_status",
    "subagent_stop",
    "task_start",
    "task_status",
    "task_stop",
  ]);
  assert.deepEqual(notices, []);
});

test("/tasks opens when the job records cannot be read", async () => {
  writeFileSync(join(agentDir, "subagents.json"), "{}");
  const sessionId = "my-run";
  // A file where the session's job folder belongs makes reading it fail.
  mkdirSync(join(agentDir, "background-tasks"), { recursive: true });
  writeFileSync(join(agentDir, "background-tasks", sessionId), "");
  const { pi } = await load();
  const notices: string[] = [];
  let screen = "";
  await pi.runCommand("tasks", "", {
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: (message: string) => notices.push(message),
      custom: async (factory: (...args: unknown[]) => { render: (width: number) => string[] }) => {
        const view = factory(
          { terminal: { rows: 30 }, requestRender: () => {} },
          {
            fg: (_color: string, text: string) => text,
            bold: (t: string) => t,
          },
          { matches: () => false },
          () => {},
        );
        screen = view.render(100).join("\n");
      },
    },
  });
  assert.deepEqual(notices, []);
  assert.match(screen, /Shell tasks unavailable: Error: ENOTDIR/u);
});
