import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../../../lib/is-record.ts";

// Config is machine-local state, so it lives with Pi's other agent files.
export const CONFIG_PATH = join(getAgentDir(), "subagents.json");

interface AgentModelConfig {
  models: string[];
}

export interface SubagentConfig {
  maxConcurrency: number;
  maxParallelTasks: number;
  // Implementers that may run at once, each within its own scope.
  maxImplementers: number;
  sessionRetentionDays: number;
  // Pi package sources that every child loads, such as a command guard.
  extensions: string[];
  agents: Record<string, AgentModelConfig>;
}

export const DEFAULT_CONFIG: SubagentConfig = {
  maxConcurrency: 4,
  maxParallelTasks: 8,
  maxImplementers: 2,
  sessionRetentionDays: 365,
  extensions: [],
  agents: {},
};

type Limit =
  | "maxConcurrency"
  | "maxParallelTasks"
  | "maxImplementers"
  | "sessionRetentionDays";

/** A positive integer limit, or its default when the config omits it. */
function limit(config: Record<string, unknown>, field: Limit): number {
  const value = config[field];
  if (value === undefined) return DEFAULT_CONFIG[field];
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`${CONFIG_PATH}: ${field} must be a positive integer`);
  }
  return value as number;
}

/** Validates an optional config; omitted fields take the built-in defaults. */
export function parseSubagentConfig(value: unknown): SubagentConfig {
  if (!isRecord(value)) {
    throw new Error(`${CONFIG_PATH}: expected a JSON object`);
  }
  const agentValues = value.agents ?? {};
  if (!isRecord(agentValues)) {
    throw new Error(`${CONFIG_PATH}: agents must be an object`);
  }

  const extensions = value.extensions ?? [];
  if (
    !Array.isArray(extensions) ||
    extensions.some((source) => typeof source !== "string" || !source.trim())
  ) {
    throw new Error(
      `${CONFIG_PATH}: extensions must contain Pi package sources, such as npm:pi-warden`,
    );
  }

  const agents: Record<string, AgentModelConfig> = {};
  for (const [name, agentValue] of Object.entries(agentValues)) {
    if (!isRecord(agentValue)) {
      throw new Error(`${CONFIG_PATH}: agents.${name} must be an object`);
    }
    if (agentValue.model !== undefined) {
      throw new Error(
        `${CONFIG_PATH}: agents.${name}.model is unsupported; use models`,
      );
    }
    const configuredModels = agentValue.models ?? [];
    if (
      !Array.isArray(configuredModels) ||
      configuredModels.some(
        (model) => typeof model !== "string" || !model.trim(),
      )
    ) {
      throw new Error(
        `${CONFIG_PATH}: agents.${name}.models must contain model ids`,
      );
    }
    agents[name] = {
      models: configuredModels.map((model) => (model as string).trim()),
    };
  }

  return {
    maxConcurrency: limit(value, "maxConcurrency"),
    maxParallelTasks: limit(value, "maxParallelTasks"),
    maxImplementers: limit(value, "maxImplementers"),
    sessionRetentionDays: limit(value, "sessionRetentionDays"),
    extensions: extensions.map((source) => (source as string).trim()),
    agents,
  };
}

export function loadConfig(): SubagentConfig {
  if (!existsSync(CONFIG_PATH)) return DEFAULT_CONFIG;
  try {
    return parseSubagentConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${CONFIG_PATH}: invalid JSON`, { cause: error });
    }
    throw error;
  }
}
