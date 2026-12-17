import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { settingsThinkingLevel } from "../../../../extensions/background-work/subagents/thinking.ts";
import { withTempDir } from "../../../helpers.ts";

async function withAgentDir(
  settings: Record<string, unknown> | undefined,
  fn: (agentDir: string, project: string) => void,
): Promise<void> {
  await withTempDir("subagent-thinking-", (root) => {
    const agentDir = join(root, "agent");
    const project = join(root, "project");
    mkdirSync(agentDir);
    mkdirSync(project);
    if (settings) {
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
    }
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      fn(agentDir, project);
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });
}

test("a model's own thinking level wins over the default", async () => {
  await withAgentDir(
    {
      defaultThinkingLevel: "medium",
      modelThinkingLevels: { "codex/luna": "xhigh" },
    },
    (_agentDir, project) => {
      assert.equal(settingsThinkingLevel("codex/luna", project), "xhigh");
      assert.equal(settingsThinkingLevel("go/deepseek", project), "medium");
    },
  );
});

test("without settings, Pi chooses the level", async () => {
  await withAgentDir(undefined, (_agentDir, project) => {
    assert.equal(settingsThinkingLevel("codex/luna", project), undefined);
  });
});

test("model ids that contain a slash keep it", async () => {
  await withAgentDir(
    { modelThinkingLevels: { "router/vendor/model": "low" } },
    (_agentDir, project) => {
      assert.equal(settingsThinkingLevel("router/vendor/model", project), "low");
    },
  );
});
