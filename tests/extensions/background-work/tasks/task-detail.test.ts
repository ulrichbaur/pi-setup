import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { readJob } from "../../../../extensions/background-work/tasks/runner.ts";
import { TaskDetail } from "../../../../extensions/background-work/tasks/task-detail.ts";
import { withTempDir } from "../../../helpers.ts";
import { keys } from "../fake-keys.ts";
import { record, session } from "./fake-jobs.ts";

const DISPLAY_ID_CHARS = 5;
const RENDER_DELAY_MS = 50;
const PANE_HEIGHT = 19;
const HEADER_LINES = 4;

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => `[${text}]`,
} as unknown as Theme;
const tui = { requestRender: () => {} } as unknown as TUI;
const ID = "aaaaaaaa-0000-4000-8000-000000000001";

async function setup(root: string) {
  const dir = record(root, ID, {
    label: "Build",
    command: "make",
    startedAt: new Date().toISOString(),
  });
  writeFileSync(
    join(dir, "output.log"),
    `${Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join("\n")}\n`,
  );
  const stops: string[] = [];
  const pane = new TaskDetail(
    tui,
    theme,
    keys,
    { job: readJob(dir), state: "running", dir },
    {
      stop: (id) => {
        stops.push(id);
        return true;
      },
      refresh: async () => {},
      displayId: (id) => id.slice(0, DISPLAY_ID_CHARS),
    },
  );
  const view = async () => {
    await delay(RENDER_DELAY_MS);
    return pane.render(100, PANE_HEIGHT);
  };
  const type = (text: string) => {
    for (const key of text) {
      pane.handleInput(key);
    }
  };
  return { pane, stops, view, type };
}

test("the pane fits its height and follows the end of the log", async () => {
  await withTempDir("pi-task-detail-", async (root) => {
    const { view } = await setup(root);
    const { lines, hint, notice } = await view();
    assert.ok(lines.length + 1 <= PANE_HEIGHT);
    assert.equal(notice, undefined);
    assert.deepEqual(lines.slice(0, HEADER_LINES), [
      "Build",
      lines[1],
      "Command: make",
      `Log: …/${session}/${ID}/output.log`,
    ]);
    assert.match(lines[1], /^Running · \d+s · Task aaaaa$/u);
    assert.equal(lines[HEADER_LINES], "Output (following) · lines 29–40 of 40");
    assert.equal(lines.at(-1), "40  line-40");
    assert.match(hint, /c full command · w wrap · \/\? search/u);
    assert.match(hint, /x stop · Esc back$/u);
  });
});

test("keys expand the command, wrap, search, stop, and go back", async () => {
  await withTempDir("pi-task-detail-", async (root) => {
    const { pane, stops, view, type } = await setup(root);
    await view();
    type("c");
    const expanded = await view();
    assert.match(expanded.hint, /^c collapse command/u);
    type("c");
    type("w");
    const wrapped = await view();
    assert.match(wrapped.hint, /w unwrap/u);

    type("/");
    type("line-3");
    pane.handleInput("\r");
    // Search starts at the first visible line, 29.
    const firstMatch = await view();
    assert.match(firstMatch.lines[HEADER_LINES], /Match on line 30$/u);
    type("n");
    const nextMatch = await view();
    assert.match(nextMatch.lines[HEADER_LINES], /Match on line 31$/u);
    type("N");
    const previousMatch = await view();
    assert.match(previousMatch.lines[HEADER_LINES], /Match on line 30$/u);

    type("x");
    assert.deepEqual(stops, [ID]);
    assert.equal(pane.handleInput("\u001B"), "back");
    pane.dispose();
  });
});
