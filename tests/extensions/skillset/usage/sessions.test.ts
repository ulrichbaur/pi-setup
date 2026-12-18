import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { collectSkillUsage } from "../../../../extensions/skillset/usage/sessions.ts";

const OWNER_READ_WRITE_EXECUTE = 0o700;

const invocation = {
  type: "message",
  id: "stable",
  timestamp: "2026-01-02T00:00:00Z",
  message: {
    role: "user",
    content:
      '<skill name="deleted" location="/gone/SKILL.md">\nReferences are relative to /gone.\n\nhistorical\n</skill>',
  },
};

/**
 * Writes the sessions the scan test reads: a fork of `z-original.jsonl`, the
 * original, unrelated, empty and legacy sessions, and three malformed files.
 * Returns the original session's path and contents.
 */
async function writeScanSessions(directory: string): Promise<{ path: string; raw: string }> {
  const originalPath = join(directory, "z-original.jsonl");
  const save = async (
    name: string,
    id: string,
    cwd: string,
    entries: unknown[],
    parentSession?: string,
  ) => {
    const path = join(directory, name);
    const raw = [
      JSON.stringify({ type: "session", id, cwd, parentSession }),
      ...entries.map((entry) => JSON.stringify(entry)),
    ].join("\n");
    await writeFile(path, raw);
    return { path, raw };
  };
  await save(
    "a-fork.jsonl",
    "fork",
    "/other",
    [invocation, { ...invocation, id: "new", timestamp: "2026-01-03T00:00:00Z" }],
    originalPath,
  );
  const original = await save("z-original.jsonl", "origin", "/original", [invocation]);
  // Unrelated short IDs do not establish inheritance.
  await save("unrelated.jsonl", "unrelated", "/unrelated", [invocation]);
  await save("empty.jsonl", "empty", "/empty", []);
  await save("legacy.jsonl", "legacy", "/legacy", [{ ...invocation, id: undefined }]);
  await writeFile(join(directory, "bad-header.jsonl"), "not json\n");
  await writeFile(join(directory, "bad-tail.jsonl"), `${JSON.stringify({ type: "session" })}\n{`);
  await writeFile(join(directory, "wrong-header.jsonl"), "{}\n");
  return original;
}

test("scans all files, reports malformed files and deduplicates native fork inheritance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-scan-"));
  try {
    const original = await writeScanSessions(directory);
    const result = await collectSkillUsage(directory);
    const analyzedSessions = 5;
    assert.equal(result.sessionsAnalyzed, analyzedSessions);
    const failed = (scan: typeof result) =>
      scan.errors.map((error) => relative(directory, error.sessionFile)).toSorted();
    assert.deepEqual(failed(result), ["bad-header.jsonl", "bad-tail.jsonl", "wrong-header.jsonl"]);
    const skillEvents = 4;
    assert.equal(result.events.length, skillEvents);
    assert.equal(result.events.filter((event) => event.sessionId === "origin").length, 1);
    assert.equal(result.events.filter((event) => event.sessionId === "fork").length, 1);
    assert.equal(result.events.find((event) => event.sessionId === "legacy")?.entryId, null);
    assert.equal(await readFile(original.path, "utf8"), original.raw);
    assert.deepEqual(await collectSkillUsage(directory), result);
    await writeFile(
      original.path,
      `${original.raw}\n${JSON.stringify({ ...invocation, id: "another" })}`,
    );
    const collected = await collectSkillUsage(directory);
    assert.equal(collected.events.length, skillEvents + 1);
    await mkdir(join(directory, "nested"));
    await writeFile(join(directory, "nested", "broken.jsonl"), "null");
    assert.deepEqual(failed(await collectSkillUsage(directory)), [
      "bad-header.jsonl",
      "bad-tail.jsonl",
      join("nested", "broken.jsonl"),
      "wrong-header.jsonl",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a missing optional sessions directory is an empty scan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-missing-"));
  try {
    assert.deepEqual(await collectSkillUsage(join(directory, "missing")), {
      events: [],
      errors: [],
      sessionsAnalyzed: 0,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Writes a session file with a header and the given entries. */
async function saveSession(
  path: string,
  id: string,
  entries: unknown[],
  parentSession?: string,
): Promise<void> {
  await writeFile(
    path,
    [
      JSON.stringify({ type: "session", id, cwd: "/project", parentSession }),
      ...entries.map((entry) => JSON.stringify(entry)),
    ].join("\n"),
  );
}

test("forks count an inherited invocation once, even without their parent file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-forks-"));
  try {
    // Two forks of a session whose file is gone.
    const missing = join(directory, "deleted.jsonl");
    await saveSession(join(directory, "a.jsonl"), "a", [invocation], missing);
    await saveSession(join(directory, "b.jsonl"), "b", [invocation], missing);
    // A fork of a fork: each level inherits the levels above it.
    const own = { ...invocation, id: "own", timestamp: "2026-01-03T00:00:00Z" };
    const root = join(directory, "root.jsonl");
    const child = join(directory, "child.jsonl");
    await saveSession(root, "root", [invocation]);
    await saveSession(child, "child", [invocation, own], root);
    await saveSession(join(directory, "grandchild.jsonl"), "grandchild", [invocation, own], child);
    const { events, errors } = await collectSkillUsage(directory);
    assert.deepEqual(errors, []);
    assert.deepEqual(events.map((event) => [event.sessionId, event.entryId]).toSorted(), [
      ["a", "stable"],
      ["child", "own"],
      ["root", "stable"],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "a directory that cannot be read is reported with its path",
  {
    // Root reads any directory, and Windows has no such mode.
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "skill-locked-"));
    const locked = join(directory, "locked");
    try {
      await mkdir(locked);
      await saveSession(join(directory, "open.jsonl"), "open", [invocation]);
      await chmod(locked, 0o000);
      const result = await collectSkillUsage(directory);
      assert.equal(result.sessionsAnalyzed, 1);
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0]?.sessionFile, locked);
      assert.match(result.errors[0]?.message ?? "", /^EACCES/u);
    } finally {
      await chmod(locked, OWNER_READ_WRITE_EXECUTE).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "a parentSession cycle does not stop the scan",
  {
    timeout: 5000,
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "skill-cycle-"));
    try {
      const firstFile = join(directory, "a.jsonl");
      const secondFile = join(directory, "b.jsonl");
      await saveSession(firstFile, "a", [invocation], secondFile);
      await saveSession(secondFile, "b", [invocation], firstFile);
      const result = await collectSkillUsage(directory);
      assert.equal(result.sessionsAnalyzed, 2);
      assert.deepEqual(result.errors, []);
      assert.ok(result.events.length > 0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("an invocation without a valid time fails its whole session file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-time-"));
  try {
    const broken = join(directory, "broken.jsonl");
    await saveSession(broken, "broken", [
      invocation,
      { ...invocation, id: "later", timestamp: "not a date" },
    ]);
    const result = await collectSkillUsage(directory);
    assert.equal(result.sessionsAnalyzed, 0);
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.errors, [
      { sessionFile: broken, message: "invalid explicit invocation timestamp" },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
