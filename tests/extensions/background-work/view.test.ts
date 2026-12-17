import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import type { Snapshot } from "../../../extensions/background-work/rows.ts";
import { RunRegistry } from "../../../extensions/background-work/subagents/runs.ts";
import type { JobRegistry } from "../../../extensions/background-work/tasks/registry.ts";
import { readJob } from "../../../extensions/background-work/tasks/runner.ts";
import { BackgroundView, type ViewSources } from "../../../extensions/background-work/view.ts";
import { MS_PER_MINUTE } from "../../../lib/units.ts";
import { withTempDir } from "../../helpers.ts";
import { KEYS, keys } from "./fake-keys.ts";
import { fakeRun } from "./subagents/fake-run.ts";
import { record } from "./tasks/fake-jobs.ts";

const ASYNC_SETTLE_MS = 50;
const STOP_SETTLE_MS = 20;

function noop(): void {}

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => text,
} as unknown as Theme;
const JOB = "a1f03e00-0000-4000-8000-000000000001";
const PAST = "c2000000-0000-4000-8000-000000000002";

async function setup(root: string, fields: Partial<ViewSources> = {}) {
  const live = record(root, JOB, {
    label: "Build",
    // A minute before the subagent, so the subagent is the newest.
    startedAt: new Date(Date.now() - MS_PER_MINUTE).toISOString(),
  });
  writeFileSync(join(live, "output.log"), "compiling\n");
  const past = record(root, PAST, {
    state: "exited",
    exitCode: 2,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:14.000Z",
  });
  const snapshot: Snapshot = {
    rows: [
      { job: readJob(live), state: "running", dir: live },
      { job: readJob(past), state: "exited", dir: past },
    ],
    errors: [],
  };
  const stopped: string[] = [];
  let acceptsStops = true;
  let changed = noop;
  let current = snapshot;
  const jobs = {
    stop: (id: string) => {
      stopped.push(id);
      return acceptsStops;
    },
    subscribe: (listener: () => void) => {
      changed = listener;
      return () => {};
    },
  } as unknown as JobRegistry;
  const runs = new RunRegistry();
  const done = fakeRun("scout-77aa01bc", "completed");
  const busy = fakeRun("scout-1a2b3c4d");
  busy.startedAt = Date.now();
  runs.add(done);
  runs.add(busy);
  let closed = false;
  const view = new BackgroundView(
    {
      tui: { terminal: { rows: 40 }, requestRender() {} } as unknown as TUI,
      theme,
      keys,
      done: () => {
        closed = true;
      },
    },
    {
      tasks: { registry: jobs, load: async () => current },
      subagents: { registry: runs, hideThinking: () => false },
      unavailable: [],
      ...fields,
    },
    snapshot,
  );
  const screen = () => view.render(100).join("\n");
  return {
    view,
    screen,
    stopped,
    busy,
    isClosed: () => closed,
    refuseStops: () => {
      acceptsStops = false;
    },
    // The job records change, and the registry reports it.
    replaceJobs: (next: Snapshot) => {
      current = next;
      changed();
    },
  };
}

test("the list shows active work, then each kind's history", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, screen } = await setup(root);
    const lines = screen()
      .split("\n")
      .map((line) => line.replaceAll(/^│ | *│$/gu, "").trimEnd())
      .filter((line) => line && !/^[╭╰]/u.test(line));
    const [title, active, agentRow, taskRow, shellHistory, failedRow, subagentHistory, doneRow] =
      lines;
    assert.equal(title, "Background work");
    assert.equal(active, "Active");
    assert.match(agentRow, /^> agent {2}scout-1a2b3c4d {2}Running · \ds +task of scout-1a2b3c4d$/u);
    assert.match(taskRow, /^ {2}task {3}a1f03 +Running · 1m 0s +Build$/u);
    assert.equal(shellHistory, "Shell history");
    assert.match(failedRow, /^ {2}task {3}c2000 +Failed \(exit 2\) · 14s +true$/u);
    assert.equal(subagentHistory, "Subagent history");
    assert.match(doneRow, /^ {2}agent {2}scout-77aa01bc {2}Completed · 0s/u);
    assert.equal(lines.at(-1), "↑↓ select · Enter details · x stop · Esc close");
    view.dispose();
  });
});

test("the cursor crosses sections and opens the matching pane", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, screen, isClosed } = await setup(root);
    view.handleInput(KEYS.down);
    assert.match(screen(), /> task {3}a1f03/u);
    view.handleInput(KEYS.enter);
    await delay(ASYNC_SETTLE_MS);
    assert.match(screen(), /Command: true/u);
    assert.match(screen(), /1 {2}compiling/u);
    view.handleInput(KEYS.escape);
    assert.match(screen(), /Background work/u);
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.down);
    assert.match(screen(), /> agent {2}scout-77aa01bc/u);
    view.handleInput(KEYS.enter);
    assert.match(screen(), /Finished: read-only/u);
    view.handleInput(KEYS.escape);
    assert.equal(isClosed(), false);
    view.handleInput(KEYS.escape);
    assert.equal(isClosed(), true);
  });
});

test("x stops the selected job or subagent", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, stopped, busy } = await setup(root);
    view.handleInput("x");
    assert.equal(busy.stop.signal.aborted, true);
    view.handleInput(KEYS.down);
    view.handleInput("x");
    assert.deepEqual(stopped, [JOB]);
    view.dispose();
  });
});

test("a stop the registry refuses shows why", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, screen, refuseStops } = await setup(root);
    refuseStops();
    view.handleInput(KEYS.down);
    view.handleInput("x");
    await delay(STOP_SETTLE_MS);
    assert.match(
      screen(),
      /Stop not accepted\. The job has ended or runs in another Pi process\./u,
    );
    view.dispose();
  });
});

test("an open job that disappears returns to the list with a notice", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, screen, replaceJobs } = await setup(root);
    view.handleInput(KEYS.down);
    view.handleInput(KEYS.enter);
    await delay(ASYNC_SETTLE_MS);
    assert.match(screen(), /Command: true/u);
    replaceJobs({ rows: [], errors: [] });
    await delay(ASYNC_SETTLE_MS);
    assert.match(screen(), /Background work/u);
    assert.match(screen(), /The job is no longer available\./u);
    view.dispose();
  });
});

test("a feature that failed to load shows its error in the list", async () => {
  await withTempDir("pi-background-view-", async (root) => {
    const { view, screen } = await setup(root, {
      subagents: undefined,
      unavailable: ["Subagents unavailable: subagents.json: invalid JSON"],
    });
    assert.match(screen(), /Subagents unavailable: subagents\.json: invalid JSON/u);
    assert.match(screen(), /> task {3}a1f03/u);
    assert.doesNotMatch(screen(), /agent {2}scout/u);
    view.dispose();
  });
});

test("a change during a read of the job records leads to one more read", async () => {
  const id = "a1f03e00-0000-4000-8000-000000000009";
  const snapshot = (state: "running" | "exited"): Snapshot => ({
    rows: [
      {
        state,
        dir: `/jobs/${id}`,
        job: {
          id,
          command: "make",
          cwd: "/",
          timeoutMs: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:00.000Z",
          state,
          ...(state === "exited" && {
            exitCode: 0,
            finishedAt: "2026-01-01T00:00:05.000Z",
          }),
        },
      },
    ],
    errors: [],
  });
  let changed = noop;
  const jobs = {
    stop: () => true,
    subscribe: (listener: () => void) => {
      changed = listener;
      return () => {};
    },
  } as unknown as JobRegistry;
  const reads: ((value: Snapshot) => void)[] = [];
  const view = new BackgroundView(
    {
      tui: { terminal: { rows: 40 }, requestRender() {} } as unknown as TUI,
      theme,
      keys,
      done: () => {},
    },
    {
      tasks: {
        registry: jobs,
        load: () => new Promise((resolve) => reads.push(resolve)),
      },
      unavailable: [],
    },
    snapshot("running"),
  );
  changed();
  changed();
  changed();
  assert.equal(reads.length, 1);
  reads[0](snapshot("running"));
  await delay(0);
  // The two changes during the first read lead to exactly one more read.
  assert.equal(reads.length, 2);
  reads[1](snapshot("exited"));
  await delay(0);
  assert.equal(reads.length, 2);
  assert.match(view.render(100).join("\n"), /task {3}a1f03 +Completed \(exit 0\)/u);
  view.dispose();
});
