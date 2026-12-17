import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import skillUsage, { exportSkillUsage } from "../../../../extensions/skillset/usage/usage.ts";

const PERMISSION_BITS = 0o777;
const OWNER_READ_WRITE = 0o600;
const OWNER_READ_WRITE_EXECUTE = 0o700;

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

function unregistered(): never {
  assert.fail("the command was not registered");
}

test("exports immutable unique timestamped reports beneath the configured agent directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skill-export-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  try {
    await mkdir(join(directory, "sessions"));
    await writeFile(join(directory, "sessions", "bad.jsonl"), "broken");
    let handler: CommandHandler = unregistered;
    skillUsage({
      registerCommand(_name: string, command: { handler: CommandHandler }) {
        ({ handler } = command);
      },
      on() {
        assert.fail("no background hooks");
      },
    } as unknown as ExtensionAPI);
    const notifications: [string, string][] = [];
    await handler("", {
      hasUI: true,
      ui: {
        notify(text: string, level: string) {
          notifications.push([text, level]);
        },
      },
    });
    assert.equal(notifications[0]?.[1], "warning");
    assert.match(
      (notifications[0] ?? assert.fail("no notification"))[0],
      /0 sessions analyzed; 1 scan errors/u,
    );
    const now = new Date("2026-01-02T03:04:05Z");
    const first = await exportSkillUsage(directory, now);
    const second = await exportSkillUsage(directory, now);
    assert.notEqual(first.path, second.path);
    assert.equal(first.report.schemaVersion, 1);
    assert.equal(first.report.generatedAt, now.toISOString());
    assert.deepEqual(JSON.parse(await readFile(first.path, "utf8")), first.report);
    assert.match(first.path, /skill-usage\/2026-01-02T03-04-05\.000Z-.*\.json$/u);
    const reports = await readdir(join(directory, "skill-usage"));
    const reportsWritten = 3;
    assert.equal(reports.length, reportsWritten);
    assert.ok(
      (notifications[0] ?? assert.fail("no notification"))[0].includes(
        join(directory, "skill-usage"),
      ),
    );
    const rejected: [string, string][] = [];
    await handler("extra", {
      hasUI: true,
      ui: {
        notify(text: string, level: string) {
          rejected.push([text, level]);
        },
      },
    });
    assert.deepEqual(rejected, [["Skill usage: `/usage` has no arguments", "error"]]);
    const reportsAfter = await readdir(join(directory, "skill-usage"));
    assert.equal(reportsAfter.length, reportsWritten);
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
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
