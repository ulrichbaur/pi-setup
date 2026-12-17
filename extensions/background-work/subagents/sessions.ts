import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { isRecord } from "../../../lib/is-record.ts";
import { parseJson } from "../../../lib/json.ts";
import { MS_PER_DAY } from "../../../lib/units.ts";

/** Four random bytes give the eight hex digits of a session ID. */
const ID_BYTES = 4;

// Kept apart from Pi's default session directory, so subagent sessions stay
// out of /resume and out of the skillset history.
export const SESSIONS_DIR = join(getAgentDir(), "subagents", "sessions");
// Pi session ids must start and end with a letter or digit.
export const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const SESSION_ID_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_-]*)-[0-9a-f]{8}$/u;
const NAME_TASK_LENGTH = 60;

export type SessionTarget =
  | { kind: "new"; id: string; name: string }
  | { kind: "resume"; id: string; path: string };

export function newSessionId(
  agent: string,
  random: () => string = () => randomBytes(ID_BYTES).toString("hex"),
): string {
  return `${agent}-${random()}`;
}

export function sessionAgent(id: string): string | undefined {
  return SESSION_ID_PATTERN.exec(id)?.[1];
}

export function sessionName(agent: string, task: string): string {
  const start = task.replaceAll(/\s+/gu, " ").trim();
  return `${agent}: ${start.length > NAME_TASK_LENGTH ? `${start.slice(0, NAME_TASK_LENGTH)}…` : start}`;
}

/** The names in `directory`, or none when it cannot be read. */
function listDirectory(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

export function findSession(id: string, directory: string = SESSIONS_DIR): string | undefined {
  if (!sessionAgent(id)) {
    return undefined;
  }
  const name = listDirectory(directory).find((candidate) => candidate.endsWith(`_${id}.jsonl`));
  return name ? join(directory, name) : undefined;
}

export function readSessionCwd(path: string): string {
  const [firstLine] = readFileSync(path, "utf8").split("\n", 1);
  const header = parseJson(firstLine);
  if (header === undefined) {
    throw new Error(`${path}: session header is not valid JSON`);
  }
  if (!isRecord(header) || header.type !== "session" || typeof header.cwd !== "string") {
    throw new Error(`${path}: session header has no working directory`);
  }
  return header.cwd;
}

export function sessionArguments(
  target: SessionTarget,
  directory: string = SESSIONS_DIR,
): string[] {
  return target.kind === "new"
    ? ["--session-dir", directory, "--session-id", target.id, "--name", target.name]
    : ["--session-dir", directory, "--session", target.path];
}

/** Age counts from a file's last change. */
export async function pruneSessions(
  maxAgeDays: number,
  directory: string = SESSIONS_DIR,
  now: number = Date.now(),
): Promise<number> {
  const names = await readdir(directory).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  });
  const deleted = await Promise.all(
    names
      .filter((candidate) => candidate.endsWith(".jsonl"))
      .map(async (name) => {
        const path = join(directory, name);
        const { mtimeMs } = await stat(path);
        if (now - mtimeMs <= maxAgeDays * MS_PER_DAY) {
          return false;
        }
        await rm(path, { force: true });
        return true;
      }),
  );
  return deleted.filter(Boolean).length;
}
