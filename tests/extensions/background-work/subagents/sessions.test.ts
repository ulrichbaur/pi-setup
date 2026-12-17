import assert from "node:assert/strict";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  newSessionId,
  pruneSessions,
  sessionAgent,
  sessionArguments,
  sessionName,
} from "../../../../extensions/background-work/subagents/sessions.ts";
import { MS_PER_DAY } from "../../../../lib/units.ts";
import { withTempDir } from "../../../helpers.ts";

const NAME_TASK_LENGTH = 60;
const RETENTION_DAYS = 90;
const LONG_EXPIRED_DAYS = 400;

test("session ids carry the agent name", () => {
  const id = newSessionId("code-review", () => "0a1b2c3d");
  assert.equal(id, "code-review-0a1b2c3d");
  assert.equal(sessionAgent(id), "code-review");
  assert.match(newSessionId("scout"), /^scout-[0-9a-f]{8}$/u);
  assert.equal(sessionAgent("scout"), undefined);
  assert.equal(sessionAgent("scout-0A1B2C3D"), undefined);
  assert.equal(sessionAgent("../scout-0a1b2c3d"), undefined);
});

test("session names show the agent and the start of the task", () => {
  assert.equal(sessionName("scout", "  Find\n the parser "), "scout: Find the parser");
  assert.equal(
    sessionName("scout", "x".repeat(NAME_TASK_LENGTH + 10)),
    `scout: ${"x".repeat(NAME_TASK_LENGTH)}…`,
  );
});

test("new sessions get an id and name; resumed sessions open their file", () => {
  assert.deepEqual(
    sessionArguments({ kind: "new", id: "scout-0a1b2c3d", name: "scout: x" }, "/s"),
    ["--session-dir", "/s", "--session-id", "scout-0a1b2c3d", "--name", "scout: x"],
  );
  assert.deepEqual(
    sessionArguments({ kind: "resume", id: "scout-0a1b2c3d", path: "/s/a.jsonl" }, "/s"),
    ["--session-dir", "/s", "--session", "/s/a.jsonl"],
  );
});

test("cleanup deletes only session files past the retention period", async () => {
  await withTempDir("subagent-prune-", async (directory) => {
    const now = Date.now();
    const file = (name: string, ageDays: number) => {
      const path = join(directory, name);
      writeFileSync(path, "{}\n");
      const time = new Date(now - ageDays * MS_PER_DAY);
      utimesSync(path, time, time);
      return path;
    };
    const old = file("old.jsonl", RETENTION_DAYS + 1);
    const recent = file("recent.jsonl", RETENTION_DAYS - 1);
    const other = file("notes.txt", LONG_EXPIRED_DAYS);

    assert.equal(await pruneSessions(RETENTION_DAYS, directory, now), 1);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(recent), true);
    assert.equal(existsSync(other), true);
  });
  assert.equal(await pruneSessions(RETENTION_DAYS, "/nonexistent/subagent-sessions"), 0);
});
