import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  DefaultPackageManager,
  getAgentDir,
  parseFrontmatter,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { CONFIG_PATH, type SubagentConfig } from "./config.ts";
import { AGENT_NAME_PATTERN } from "./sessions.ts";
import { EDITING_TOOLS } from "./tools/scope.ts";
import type { AgentDefinition, MissingTools } from "./types.ts";

const EXTENSION_DIR = import.meta.dirname;
const PACKAGE_DIR = join(EXTENSION_DIR, "..", "..", "..");
const AGENTS_DIR = join(EXTENSION_DIR, "agents");
const AGENT_NAMES = ["scout", "researcher", "analyst", "implementer"];
const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]);
const SCOPE_EXTENSION = join(EXTENSION_DIR, "tools", "scope.ts");
const SMART_FETCH = "npm:pi-smart-fetch";
const WEB_SEARCH = "npm:pi-web-search";

/**
 * Where each custom tool comes from: an extension file in this package,
 * or the source of a Pi package the user installed.
 */
const CUSTOM_TOOL_SOURCES: Record<string, string> = {
  web_fetch: SMART_FETCH,
  batch_web_fetch: SMART_FETCH,
  web_search: WEB_SEARCH,
  ask_parent: join(EXTENSION_DIR, "tools", "ask-parent.ts"),
};

/** Returns the directory of an installed Pi package, or undefined. */
export type PackageLocator = (source: string) => string | undefined;

/** Finds a package the user installed with `pi install`. */
export function installedUserPackage(source: string): string | undefined {
  const cwd = process.cwd();
  const agentDir = getAgentDir();
  const manager = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir),
  });
  return manager.getInstalledPath(source, "user");
}

function parseTools(value: unknown): string[] {
  let values: unknown[] = [];
  if (Array.isArray(value)) {
    values = value;
  } else if (typeof value === "string") {
    values = value.split(",");
  }
  return values
    .filter((tool): tool is string => typeof tool === "string")
    .map((tool) => tool.trim())
    .filter(Boolean);
}

/** The extensions that provide an agent's tools, and the tools not installed. */
interface ResolvedTools {
  extensions: string[];
  missing: MissingTools[];
}

/** Returns the extension file a tool needs, or fails if this package lacks it. */
function requireFile(
  fileName: string,
  tool: string,
  path: string,
  exists: (path: string) => boolean,
): string {
  if (!exists(path)) {
    const shown = relative(PACKAGE_DIR, path);
    throw new Error(`${fileName}: tool ${tool} needs ${shown}, which is missing`);
  }
  return path;
}

/**
 * Resolves an agent's tools to the extensions its child process loads.
 * A tool from a Pi package that is not installed is reported in `missing`,
 * which makes the agent unavailable. Unknown tools and missing files in this
 * package fail here, so a broken package fails when the extension loads
 * rather than inside a child process.
 */
export function resolveTools(
  fileName: string,
  tools: string[],
  locate: PackageLocator = installedUserPackage,
  exists: (path: string) => boolean = existsSync,
): ResolvedTools {
  const located = new Map<string, string | undefined>();
  const extensions = new Set<string>();
  const missing = new Map<string, string[]>();
  for (const tool of tools) {
    if (EDITING_TOOLS.has(tool)) {
      extensions.add(requireFile(fileName, tool, SCOPE_EXTENSION, exists));
      continue;
    }
    if (BUILTIN_TOOLS.has(tool)) {
      continue;
    }
    const source = CUSTOM_TOOL_SOURCES[tool];
    if (!source) {
      throw new Error(`${fileName}: unsupported subagent tool ${tool}`);
    }
    if (source.startsWith("npm:")) {
      if (!located.has(source)) {
        located.set(source, locate(source));
      }
      const packageDir = located.get(source);
      if (packageDir) {
        extensions.add(packageDir);
      } else {
        missing.set(source, [...(missing.get(source) ?? []), tool]);
      }
      continue;
    }
    extensions.add(requireFile(fileName, tool, source, exists));
  }
  return {
    extensions: [...extensions],
    missing: [...missing].map(([source, missingTools]) => ({ source, tools: missingTools })),
  };
}

/** Whether the agent can change files, and therefore works within a scope. */
export function canEdit(agent: AgentDefinition): boolean {
  return agent.tools.some((tool) => EDITING_TOOLS.has(tool));
}

/** Whether every tool the agent needs is installed. */
export function isAvailable(agent: AgentDefinition): boolean {
  return agent.missing.length === 0;
}

/** Says why an agent cannot run and how to fix it, or undefined if it can. */
export function unavailableReason(agent: AgentDefinition): string | undefined {
  if (isAvailable(agent)) {
    return undefined;
  }
  const reasons = agent.missing.map(
    ({ source, tools }) =>
      `${tools.join(", ")} ${tools.length === 1 ? "needs" : "need"} the Pi package ${source}, which is not installed. Install it with: pi install ${source}`,
  );
  return `Subagent ${agent.name} unavailable: ${reasons.join("; ")}`;
}

/** Agent names become part of session ids, so they use a restricted set. */
export function assertAgentName(fileName: string, name: string): string {
  if (!AGENT_NAME_PATTERN.test(name)) {
    throw new Error(
      `${fileName}: agent name ${name} may contain only letters, digits, _, and -, and must start with a letter or digit`,
    );
  }
  return name;
}

export function loadAgents(
  config: SubagentConfig,
  locate: PackageLocator = installedUserPackage,
): AgentDefinition[] {
  // Every child loads the listed extensions. Without one of them, an agent
  // with `bash` would run commands that the listed guard never sees.
  const listed = config.extensions.map((source) => ({
    source,
    path: locate(source),
  }));
  const agents = AGENT_NAMES.map((name): AgentDefinition => {
    const file = join(AGENTS_DIR, `${name}.md`);
    const label = file;
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(
      readFileSync(file, "utf8"),
    );
    if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
      throw new Error(`${label}: an agent needs a name and a description`);
    }
    const tools = parseTools(frontmatter.tools);
    const { extensions, missing } = resolveTools(label, tools, locate);
    for (const { source, path } of listed) {
      if (path) {
        extensions.push(path);
      } else if (tools.includes("bash")) {
        missing.push({ source, tools: ["bash"] });
      }
    }
    return {
      name: assertAgentName(label, frontmatter.name),
      description: frontmatter.description,
      tools,
      extensions: [...new Set(extensions)],
      missing,
      modelPreferences: config.agents[frontmatter.name]?.models ?? [],
      systemPrompt: body,
    };
  });

  const loadedNames = new Set(agents.map((agent) => agent.name));
  for (const name of Object.keys(config.agents)) {
    if (!loadedNames.has(name)) {
      throw new Error(
        `${CONFIG_PATH}: agents.${name} is not a built-in agent. Supported agents: ${AGENT_NAMES.join(", ")}`,
      );
    }
  }
  return agents;
}

/** Finds an agent that can run, or says why the named one cannot. */
export function findAgent(agents: AgentDefinition[], name: string): AgentDefinition {
  const agent = agents.find((candidate) => candidate.name === name);
  if (!agent) {
    throw new Error(
      `Unknown agent ${name}. Available agents: ${agents
        .filter((candidate) => isAvailable(candidate))
        .map((candidate) => candidate.name)
        .join(", ")}`,
    );
  }
  const reason = unavailableReason(agent);
  if (reason) {
    throw new Error(reason);
  }
  return agent;
}
