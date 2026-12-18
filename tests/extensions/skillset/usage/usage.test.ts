import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import skillUsage, { exportSkillUsage } from "../../../../extensions/skillset/usage/usage.ts";
import { fakePi, withTempDir } from "../../../helpers.ts";

const PERMISSION_BITS = 0o777;
const OWNER_READ_WRITE = 0o600;
const OWNER_READ_WRITE_EXECUTE = 0o700;

/** Runs `fn` with PI_CODING_AGENT_DIR set to a new temporary directory. */
async function withAgentDir(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "skill-export-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  try {
    await fn(directory);
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs `/usage` with `args` in a UI session and returns its notifications. */
async function runUsage(pi: ReturnType<typeof fakePi>, args: string): Promise<[string, string][]> {
  const notifications: [string, string][] = [];
  await pi.runCommand("usage", args, {
    hasUI: true,
    ui: {
      notify(text: string, level: string) {
        notifications.push([text, level]);
      },
    },
  });
  return notifications;
}

test("/usage exports a report beneath the configured agent directory and warns about scan errors", async () => {
  await withAgentDir(async (directory) => {
    await mkdir(join(directory, "sessions"));
    await writeFile(join(directory, "sessions", "bad.jsonl"), "broken");
    const pi = fakePi();
    skillUsage(pi.api);
    assert.deepEqual(pi.subscribed(), [], "no background hooks");
    const notifications = await runUsage(pi, "");
    assert.equal(notifications[0]?.[1], "warning");
    assert.match(
      (notifications[0] ?? assert.fail("no notification"))[0],
      /0 sessions analyzed; 1 scan errors/u,
    );
    const reports = await readdir(join(directory, "skill-usage"));
    assert.equal(reports.length, 1);
    assert.ok(
      (notifications[0] ?? assert.fail("no notification"))[0].includes(
        join(directory, "skill-usage"),
      ),
    );
  });
});

test("exports immutable unique timestamped reports", async () => {
  await withTempDir("skill-export-", async (directory) => {
    const now = new Date("2026-01-02T03:04:05Z");
    const first = await exportSkillUsage(directory, now);
    const second = await exportSkillUsage(directory, now);
    assert.notEqual(first.path, second.path);
    assert.equal(first.report.schemaVersion, 1);
    assert.equal(first.report.generatedAt, now.toISOString());
    assert.deepEqual(JSON.parse(await readFile(first.path, "utf8")), first.report);
    assert.match(first.path, /skill-usage\/2026-01-02T03-04-05\.000Z-.*\.json$/u);
    const reports = await readdir(join(directory, "skill-usage"));
    assert.equal(reports.length, 2);
  });
});

test("/usage rejects arguments without writing a report", async () => {
  await withAgentDir(async (directory) => {
    const pi = fakePi();
    skillUsage(pi.api);
    const rejected = await runUsage(pi, "extra");
    assert.deepEqual(rejected, [["Skill usage: `/usage` has no arguments", "error"]]);
    await assert.rejects(readdir(join(directory, "skill-usage")), { code: "ENOENT" });
  });
});

test("write failure includes the full destination path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-export-fail-"));
  try {
    await writeFile(join(directory, "skill-usage"), "not a directory");
    await assert.rejects(exportSkillUsage(directory), (error: Error) =>
      error.message.includes(join(directory, "skill-usage")),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "reports are readable only by the user",
  {
    skip: process.platform === "win32",
  },
  async () => {
    // Reports name projects and sessions.
    const directory = await mkdtemp(join(tmpdir(), "skill-export-mode-"));
    try {
      const { path } = await exportSkillUsage(directory);
      const reportInfo = await stat(path);
      assert.equal(reportInfo.mode & PERMISSION_BITS, OWNER_READ_WRITE);
      const reportDirInfo = await stat(join(directory, "skill-usage"));
      assert.equal(reportDirInfo.mode & PERMISSION_BITS, OWNER_READ_WRITE_EXECUTE);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
