import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { extractSkillUsageEvents } from "./extract.ts";
import { parseSessionFile } from "./session-file.ts";
import type { SkillUsageCollection, SkillUsageEvent } from "./types.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Session = { path: string; parent?: string; events: SkillUsageEvent[] };

type Loaded = { session: Session } | { error: SkillUsageCollection["errors"][number] };

/**
 * Reads every session file below `directory`, in parallel, and returns the
 * sessions and errors in name order, directories first in place.
 */
async function loadSessions(directory: string, sessionsDirectory: string): Promise<Loaded[]> {
  const listing = await readdir(directory, { withFileTypes: true }).then(
    (children) => ({ children }),
    (error: unknown) => ({ error }),
  );
  if ("error" in listing) {
    const { error } = listing;
    if (directory === sessionsDirectory && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    return [{ error: { sessionFile: directory, message: message(error) } }];
  }
  const { children } = listing;
  const loaded = await Promise.all(
    children
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map(async (child): Promise<Loaded[]> => {
        const path = resolve(directory, child.name);
        if (child.isDirectory()) {
          return loadSessions(path, sessionsDirectory);
        }
        if (!child.isFile() || !child.name.endsWith(".jsonl")) {
          return [];
        }
        try {
          const parsed = parseSessionFile(await readFile(path, "utf8"));
          const events = extractSkillUsageEvents({
            entries: parsed.entries,
            project: parsed.cwd ?? "",
            sessionId: parsed.id ?? null,
          });
          const parent = parsed.parentSession
            ? resolve(dirname(path), parsed.parentSession)
            : undefined;
          return [{ session: { path, parent, events } }];
        } catch (error) {
          return [{ error: { sessionFile: path, message: message(error) } }];
        }
      }),
  );
  return loaded.flat();
}

function findForkRoot(
  path: string,
  sessions: Map<string, Session>,
): { root: string; depth: number } {
  let root = path;
  let depth = 0;
  const seen = new Set<string>();
  while (!seen.has(root)) {
    seen.add(root);
    const parent = sessions.get(root)?.parent;
    if (!parent) {
      break;
    }
    root = parent;
    depth += 1;
  }
  return { root, depth };
}

/** Keeps one copy of each event that forks share, the one from the shallowest session. */
function dedupeEvents(sessions: Map<string, Session>): SkillUsageEvent[] {
  const unique = new Map<string, { event: SkillUsageEvent; depth: number }>();
  for (const session of sessions.values()) {
    const { root, depth } = findForkRoot(session.path, sessions);
    for (const [index, event] of session.events.entries()) {
      // IDs survive native forks. Missing legacy IDs cannot prove inheritance.
      const key =
        event.entryId === null
          ? JSON.stringify([session.path, index])
          : JSON.stringify([root, event.entryId, event.timestamp, event.skill]);
      const previous = unique.get(key);
      if (!previous || depth < previous.depth) {
        unique.set(key, { event, depth });
      }
    }
  }
  return [...unique.values()].map(({ event }) => event);
}

/** Scans saved JSONL files directly so listing cannot silently hide bad files. */
export async function collectSkillUsage(
  sessionsDirectory = join(getAgentDir(), "sessions"),
): Promise<SkillUsageCollection> {
  const result: SkillUsageCollection = {
    events: [],
    sessionsAnalyzed: 0,
    errors: [],
  };
  const sessions = new Map<string, Session>();
  for (const item of await loadSessions(sessionsDirectory, sessionsDirectory)) {
    if ("error" in item) {
      result.errors.push(item.error);
    } else {
      sessions.set(item.session.path, item.session);
      result.sessionsAnalyzed += 1;
    }
  }

  result.events = dedupeEvents(sessions).toSorted(
    (left, right) =>
      left.timestamp.localeCompare(right.timestamp) ||
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
  );
  return result;
}
