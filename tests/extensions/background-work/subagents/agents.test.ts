import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertAgentName,
  findAgent,
  installedUserPackage,
  loadAgents,
  resolveTools,
  unavailableReason,
} from "../../../../extensions/background-work/subagents/agents.ts";
import { parseSubagentConfig } from "../../../../extensions/background-work/subagents/config.ts";
import { installFakePiPackage, withTempDir } from "../../../helpers.ts";

const SMART_FETCH_DIR = "/agent/npm/node_modules/pi-smart-fetch";
const WEB_SEARCH_DIR = "/agent/npm/node_modules/pi-web-search";
const PACKAGES: Record<string, string> = {
  "npm:pi-smart-fetch": SMART_FETCH_DIR,
  "npm:pi-web-search": WEB_SEARCH_DIR,
};
const installed = (source: string) => PACKAGES[source];

test("only the built-in agents load with configured models", () => {
  const agents = loadAgents(
    parseSubagentConfig({
      agents: { analyst: { models: ["provider/model"] } },
    }),
    installed,
  );
  assert.deepEqual(agents.map((agent) => agent.name).toSorted(), [
    "analyst",
    "implementer",
    "researcher",
    "scout",
  ]);
  const implementer =
    agents.find((agent) => agent.name === "implementer") ?? assert.fail("implementer");
  assert.deepEqual(implementer.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "bash",
    "edit",
    "write",
    "ask_parent",
  ]);
  assert.ok(implementer.extensions.some((path) => path.endsWith("scope.ts")));
  const analyst = agents.find((agent) => agent.name === "analyst") ?? assert.fail("analyst");
  const scout = agents.find((agent) => agent.name === "scout") ?? assert.fail("scout");
  const researcher =
    agents.find((agent) => agent.name === "researcher") ?? assert.fail("researcher");
  assert.match(analyst.description, /questions that need judgment/u);
  assert.deepEqual(analyst.tools, ["read", "grep", "find", "ls", "bash", "ask_parent"]);
  assert.deepEqual(analyst.tools, scout.tools);
  assert.deepEqual(researcher.tools, ["web_search", "web_fetch", "batch_web_fetch", "ask_parent"]);
  assert.equal(researcher.extensions.length, 3);
  assert.deepEqual(researcher.extensions.slice(0, 2), [WEB_SEARCH_DIR, SMART_FETCH_DIR]);
  assert.match(researcher.extensions[2], /ask-parent\.ts$/u);
  assert.equal(scout.extensions.length, 1);
  assert.match(scout.extensions[0], /ask-parent\.ts$/u);
  assert.deepEqual(analyst.modelPreferences, ["provider/model"]);
  assert.deepEqual(scout.modelPreferences, []);
  assert.match(analyst.systemPrompt, /Do not change the project:/u);
  assert.match(scout.systemPrompt, /Do not change project files/u);
});

test("every agent loads the listed extensions", () => {
  const agents = loadAgents(
    parseSubagentConfig({
      extensions: ["npm:pi-warden", "npm:pi-smart-fetch"],
    }),
    (source) => (source === "npm:pi-warden" ? "/agent/npm/pi-warden" : installed(source)),
  );
  for (const agent of agents) {
    assert.ok(agent.extensions.includes("/agent/npm/pi-warden"), agent.name);
    assert.deepEqual(agent.missing, [], agent.name);
  }
  // A listed extension that is also a tool's package loads once.
  const researcher =
    agents.find((agent) => agent.name === "researcher") ?? assert.fail("researcher");
  assert.equal(researcher.extensions.filter((path) => path === SMART_FETCH_DIR).length, 1);
});

test("a listed extension that is not installed makes the agents with bash unavailable", () => {
  const agents = loadAgents(parseSubagentConfig({ extensions: ["npm:pi-warden"] }), installed);
  const reason = (name: string) =>
    unavailableReason(agents.find((agent) => agent.name === name) ?? assert.fail(name));
  for (const name of ["scout", "analyst"]) {
    assert.equal(
      reason(name),
      `Subagent ${name} unavailable: bash needs the Pi package npm:pi-warden, which is not installed. Install it with: pi install npm:pi-warden`,
    );
  }
  assert.equal(reason("researcher"), undefined);
});

test("unsupported tools fail at load with a path", () => {
  for (const tool of ["safe_bash", "unknown"]) {
    assert.throws(() => resolveTools("/agents/scout.md", ["read", tool], installed), {
      message: `/agents/scout.md: unsupported subagent tool ${tool}`,
    });
  }
});

test("a tool whose sibling extension is missing fails at load", () => {
  assert.throws(
    () => resolveTools("scout.md", ["ask_parent"], installed, () => false),
    /scout\.md: tool ask_parent needs extensions\/background-work\/subagents\/tools\/ask-parent\.ts, which is missing/u,
  );
  assert.deepEqual(
    resolveTools("scout.md", ["read", "grep"], installed, () => false),
    { extensions: [], missing: [] },
  );
});

test("tools from one package load it once and look it up once", () => {
  const sources: string[] = [];
  const resolved = resolveTools("researcher.md", ["web_fetch", "batch_web_fetch"], (source) => {
    sources.push(source);
    return SMART_FETCH_DIR;
  });
  assert.deepEqual(resolved.extensions, [SMART_FETCH_DIR]);
  assert.deepEqual(sources, ["npm:pi-smart-fetch"]);
});

test("an agent whose tool package is not installed is unavailable", () => {
  const agents = loadAgents(
    parseSubagentConfig({
      agents: { researcher: { models: ["provider/model"] } },
    }),
    () => undefined,
  );
  const researcher =
    agents.find((agent) => agent.name === "researcher") ?? assert.fail("researcher");
  assert.deepEqual(researcher.missing, [
    { source: "npm:pi-web-search", tools: ["web_search"] },
    { source: "npm:pi-smart-fetch", tools: ["web_fetch", "batch_web_fetch"] },
  ]);
  assert.deepEqual(researcher.modelPreferences, ["provider/model"]);
  const reason =
    "Subagent researcher unavailable: web_search needs the Pi package npm:pi-web-search, which is not installed. Install it with: pi install npm:pi-web-search; web_fetch, batch_web_fetch need the Pi package npm:pi-smart-fetch, which is not installed. Install it with: pi install npm:pi-smart-fetch";
  assert.equal(unavailableReason(researcher), reason);
  assert.throws(() => findAgent(agents, "researcher"), { message: reason });
  assert.throws(() => findAgent(agents, "worker"), {
    message: "Unknown agent worker. Available agents: scout, analyst, implementer",
  });

  const scout = findAgent(agents, "scout");
  assert.equal(unavailableReason(scout), undefined);
});

test("installed packages are found below the agent directory", async () => {
  await withTempDir("subagent-packages-", (agentDir) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const directory = installFakePiPackage(agentDir, "pi-smart-fetch");
      assert.equal(installedUserPackage("npm:pi-smart-fetch"), directory);
    } finally {
      if (previous === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previous;
      }
    }
  });
});

test("unknown agent config names fail clearly instead of being ignored", () => {
  for (const name of ["worker", "custom"]) {
    assert.throws(
      () => loadAgents(parseSubagentConfig({ agents: { [name]: { models: [] } } }), installed),
      new RegExp(`subagents\\.json: agents\\.${name} is not a built-in agent`, "u"),
    );
  }
});

test("agent names must be usable inside session ids", () => {
  assert.equal(assertAgentName("scout.md", "code_review-2"), "code_review-2");
  assert.throws(
    () => assertAgentName("scout.md", "my scout"),
    /scout\.md: agent name my scout may contain only/u,
  );
  assert.throws(() => assertAgentName("x.md", "-scout"), /must start/u);
});
