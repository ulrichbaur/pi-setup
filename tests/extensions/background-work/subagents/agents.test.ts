import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAgentName,
  installedUserPackage,
  loadAgents,
  toolExtensions,
} from "../../../../extensions/background-work/subagents/agents.ts";
import { parseSubagentConfig } from "../../../../extensions/background-work/subagents/config.ts";
import { installFakePiPackage, withTempDir } from "../../../helpers.ts";

const SMART_FETCH_DIR = "/agent/npm/node_modules/pi-smart-fetch";
const installed = (source: string) =>
  source === "npm:pi-smart-fetch" ? SMART_FETCH_DIR : undefined;

test("only the built-in read-only agents load with configured models", () => {
  const agents = loadAgents(
    parseSubagentConfig({
      agents: { analyst: { models: ["provider/model"] } },
    }),
    installed,
  );
  assert.deepEqual(agents.map((agent) => agent.name).sort(), [
    "analyst",
    "researcher",
    "scout",
  ]);
  const analyst = agents.find((agent) => agent.name === "analyst")!;
  const scout = agents.find((agent) => agent.name === "scout")!;
  const researcher = agents.find((agent) => agent.name === "researcher")!;
  assert.match(analyst.description, /General-purpose independent analysis/);
  assert.deepEqual(analyst.tools, ["read", "grep", "find", "ls", "ask_parent"]);
  assert.deepEqual(analyst.tools, scout.tools);
  assert.deepEqual(researcher.tools, [
    "web_search",
    "web_fetch",
    "batch_web_fetch",
    "ask_parent",
  ]);
  assert.equal(researcher.extensions.length, 3);
  assert.ok(researcher.extensions.includes(SMART_FETCH_DIR));
  assert.ok(researcher.extensions.some((path) => path.endsWith("index.ts")));
  assert.equal(scout.extensions.length, 1);
  assert.match(scout.extensions[0], /ask-parent\.ts$/);
  assert.deepEqual(analyst.modelPreferences, ["provider/model"]);
  assert.deepEqual(scout.modelPreferences, []);
  assert.match(analyst.systemPrompt, /Stay read-only:/);
});

test("editing, shell, and unsupported tools fail at load with a path", () => {
  for (const tool of ["write", "edit", "bash", "safe_bash", "unknown"]) {
    assert.throws(
      () => toolExtensions("/agents/scout.md", ["read", tool], installed),
      { message: `/agents/scout.md: unsupported subagent tool ${tool}` },
    );
  }
});

test("a tool whose sibling extension is missing fails at load", () => {
  assert.throws(
    () =>
      toolExtensions("researcher.md", ["web_search"], installed, () => false),
    /researcher\.md: tool web_search needs extensions\/web-search\/index\.ts, which is missing/,
  );
  assert.deepEqual(
    toolExtensions("scout.md", ["read", "grep"], installed, () => false),
    [],
  );
});

test("a tool whose Pi package is not installed fails at load", () => {
  assert.throws(
    () => toolExtensions("researcher.md", ["web_fetch"], () => undefined),
    {
      message:
        "researcher.md: tool web_fetch needs the Pi package npm:pi-smart-fetch, which is not installed. Install it with: pi install npm:pi-smart-fetch",
    },
  );
});

test("tools from one package load it once and look it up once", () => {
  const sources: string[] = [];
  const extensions = toolExtensions(
    "researcher.md",
    ["web_fetch", "batch_web_fetch"],
    (source) => {
      sources.push(source);
      return SMART_FETCH_DIR;
    },
  );
  assert.deepEqual(extensions, [SMART_FETCH_DIR]);
  assert.deepEqual(sources, ["npm:pi-smart-fetch"]);
});

test("installed packages are found below the agent directory", async () => {
  await withTempDir("subagent-packages-", (agentDir) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const directory = installFakePiPackage(agentDir, "pi-smart-fetch");
      assert.equal(installedUserPackage("npm:pi-smart-fetch"), directory);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

test("unknown agent config names fail clearly instead of being ignored", () => {
  for (const name of ["worker", "custom"]) {
    assert.throws(
      () =>
        loadAgents(
          parseSubagentConfig({ agents: { [name]: { models: [] } } }),
          installed,
        ),
      new RegExp(`subagents\\.json: agents\\.${name} is not a built-in agent`),
    );
  }
});

test("agent names must be usable inside session ids", () => {
  assert.equal(assertAgentName("scout.md", "code_review-2"), "code_review-2");
  assert.throws(
    () => assertAgentName("scout.md", "my scout"),
    /scout\.md: agent name my scout may contain only/,
  );
  assert.throws(() => assertAgentName("x.md", "-scout"), /must start/);
});
