import { isRecord } from "../../../lib/is-record.ts";

type ParsedSession = {
  cwd?: string;
  id?: string;
  parentSession?: string;
  entries: unknown[];
};

/**
 * Read-only JSONL parse of one session file. SessionManager.open would
 * migrate pre-current-version sessions and rewrite them on disk, which a
 * history scan must never do; it also sanitizes malformed lines away instead
 * of reporting them.
 */
export function parseSessionFile(raw: string): ParsedSession {
  const lines = raw.split("\n");
  const entries: unknown[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      throw new Error(`malformed session line ${index + 1}`);
    }
  }

  const [header, ...body] = entries;
  if (!isRecord(header) || header.type !== "session") {
    throw new Error("not a pi session file");
  }
  for (const [index, entry] of body.entries()) {
    if (!isRecord(entry) || typeof entry.type !== "string") {
      throw new Error(`invalid session entry ${index + 2}`);
    }
    if (
      entry.type === "message" &&
      !(isRecord(entry.message) && typeof entry.message.role === "string")
    ) {
      throw new Error(`invalid session message ${index + 2}`);
    }
  }
  return {
    cwd: typeof header.cwd === "string" ? header.cwd : undefined,
    id: typeof header.id === "string" ? header.id : undefined,
    parentSession: typeof header.parentSession === "string" ? header.parentSession : undefined,
    entries: body,
  };
}
