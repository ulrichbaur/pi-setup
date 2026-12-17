/** Loads and updates the statusline's optional local configuration and supplies its defaults. */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { isRecord } from "../../lib/is-record.ts";
import { writeFileAtomically } from "./write.ts";

export type StatuslineConfig = {
  quotas: {
    codex: boolean;
    opencodeGo: boolean;
  };
};

export const DEFAULT_CONFIG: StatuslineConfig = {
  quotas: {
    codex: true,
    opencodeGo: true,
  },
};

// Keep extension state alongside Pi's configured agent directory when one is supplied.
const AGENT_DIR = getAgentDir();
export const CONFIG_PATH = join(AGENT_DIR, "pi-statusline.json");

/** The parsed config file, or undefined when it does not exist. */
async function readConfigFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    // A missing config is an intentional, zero-setup state; other failures matter.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: ${message}`, { cause: error });
  }
}

export async function loadConfig(path = CONFIG_PATH): Promise<StatuslineConfig> {
  const raw = await readConfigFile(path);
  return raw === undefined ? DEFAULT_CONFIG : parseConfig(raw, path);
}

// Preserve defaults when a config only overrides selected nested quota settings.
function parseConfig(raw: unknown, source: string): StatuslineConfig {
  if (!isRecord(raw)) {
    throw new Error(`${source}: config must be an object`);
  }
  const quotas = raw.quotas ?? {};
  if (!isRecord(quotas)) {
    throw new Error(`${source}: quotas must be an object`);
  }
  for (const key of ["codex", "opencodeGo"] as const) {
    if (quotas[key] !== undefined && typeof quotas[key] !== "boolean") {
      throw new Error(`${source}: quotas.${key} must be true or false`);
    }
  }
  return { quotas: { ...DEFAULT_CONFIG.quotas, ...quotas } };
}

export async function saveConfig(config: StatuslineConfig, path = CONFIG_PATH): Promise<void> {
  await writeFileAtomically(path, `${JSON.stringify(config, null, 2)}\n`);
}
