import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DefaultPackageManager,
  getAgentDir,
  parseFrontmatter,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH, type SubagentConfig } from "./config.ts";
import { AGENT_NAME_PATTERN } from "./sessions.ts";
import type { AgentDefinition } from "./types.ts";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = join(EXTENSION_DIR, "..", "..", "..");
const AGENTS_DIR = join(EXTENSION_DIR, "agents");
const AGENT_NAMES = ["scout", "researcher", "analyst"];
const BUILTIN_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SMART_FETCH = "npm:pi-smart-fetch";

/**
 * Where each custom tool comes from: an extension file in this package,
 * or the source of a Pi package the user installed.
 */
const CUSTOM_TOOL_SOURCES: Record<string, string> = {
  web_fetch: SMART_FETCH,
  batch_web_fetch: SMART_FETCH,
  web_search: join(EXTENSION_DIR, "..", "..", "web-search", "index.ts"),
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
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  return values
    .filter((tool): tool is string => typeof tool === "string")
    .map((tool) => tool.trim())
    .filter(Boolean);
}

/**
 * Returns the extensions the child process loads for these tools.
 * Unknown tools and missing extensions fail here, so a broken dependency
 * fails when the extension loads rather than inside a child process.
 */
export function toolExtensions(
  fileName: string,
  tools: string[],
  locate: PackageLocator = installedUserPackage,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const located = new Map<string, string | undefined>();
  const extensions = new Set<string>();
  for (const tool of tools) {
    if (BUILTIN_TOOLS.has(tool)) continue;
    const source = CUSTOM_TOOL_SOURCES[tool];
    if (!source) {
      throw new Error(`${fileName}: unsupported subagent tool ${tool}`);
    }
    if (source.startsWith("npm:")) {
      if (!located.has(source)) located.set(source, locate(source));
      const packageDir = located.get(source);
      if (!packageDir) {
        throw new Error(
          `${fileName}: tool ${tool} needs the Pi package ${source}, which is not installed. Install it with: pi install ${source}`,
        );
      }
      extensions.add(packageDir);
      continue;
    }
    if (!exists(source)) {
      const shown = relative(PACKAGE_DIR, source);
      throw new Error(
        `${fileName}: tool ${tool} needs ${shown}, which is missing`,
      );
    }
    extensions.add(source);
  }
  return [...extensions];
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
  const agents = AGENT_NAMES.map((name): AgentDefinition => {
    const file = join(AGENTS_DIR, `${name}.md`);
    const label = file;
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(
      readFileSync(file, "utf8"),
    );
    if (
      typeof frontmatter.name !== "string" ||
      typeof frontmatter.description !== "string"
    ) {
      throw new Error(`${label}: an agent needs a name and a description`);
    }
    const tools = parseTools(frontmatter.tools);
    return {
      name: assertAgentName(label, frontmatter.name),
      description: frontmatter.description,
      tools,
      extensions: toolExtensions(label, tools, locate),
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

export function findAgent(
  agents: AgentDefinition[],
  name: string,
): AgentDefinition {
  const agent = agents.find((candidate) => candidate.name === name);
  if (!agent) {
    throw new Error(
      `Unknown agent ${name}. Available agents: ${agents.map((candidate) => candidate.name).join(", ")}`,
    );
  }
  return agent;
}
