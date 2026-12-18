import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import { savedRuns } from "../../../../extensions/background-work/subagents/restore.ts";
import { RunRegistry } from "../../../../extensions/background-work/subagents/runs.ts";
import { sessionRows } from "../../../../extensions/background-work/subagents/session-view.ts";
import { transcriptView } from "../../../../extensions/background-work/subagents/transcript-view.ts";
import { emptyTranscript } from "../../../../extensions/background-work/subagents/transcript.ts";
import { BackgroundView } from "../../../../extensions/background-work/view.ts";
import { BYTES_PER_MIB } from "../../../../lib/units.ts";
import { keys } from "../fake-keys.ts";
import { fakeRun } from "./fake-run.ts";

const WIDTH = 120;
const WARNING_WIDTH = 200;
const TERMINAL_ROWS = 40;
const MAX_TRANSCRIPT_BYTES = 10 * BYTES_PER_MIB;

initTheme("dark");
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;
const display = { hideThinking: false, invalidate: () => {} };

function view(registry: RunRegistry, rows: number): BackgroundView {
  return new BackgroundView(
    {
      tui: { terminal: { rows }, requestRender() {} } as unknown as TUI,
      theme,
      keys,
      done: () => {},
    },
    {
      subagents: { registry, hideThinking: () => false },
      unavailable: [],
    },
    undefined,
  );
}

function createFixture() {
  const directory = mkdtempSync(join(tmpdir(), "session-view-"));
  const path = join(directory, "session.jsonl");
  const earlier = [
    { role: "user", content: "Original task" },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "ask",
          name: "ask_parent",
          arguments: { question: "Which color?" },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "ask",
      toolName: "ask_parent",
      content: [{ type: "text", text: "Which color?" }],
      isError: false,
    },
  ];
  const answer = { role: "user", content: "Parent answer: blue" };
  const newest = {
    role: "assistant",
    content: [{ type: "text", text: "Newest response" }],
  };
  const save = (messages: unknown[]) =>
    writeFileSync(
      path,
      messages.map((message) => JSON.stringify({ type: "message", message })).join("\n"),
    );
  save(earlier);
  const first = fakeRun("scout-12345678", "completed");
  Object.assign(first.result, {
    sessionFile: path,
    question: "Which color?",
  });
  first.result.usage.cost = 0.02;
  const resumed = fakeRun("scout-12345678");
  Object.assign(resumed.result, {
    sessionFile: path,
    live: emptyTranscript(),
  });
  resumed.result.usage.cost = 0.03;
  return { directory, path, earlier, answer, newest, save, first, resumed };
}

function continuous(text: string) {
  assert.match(text, /Original task/u);
  assert.match(text, /Which color\?/u);
  assert.match(text, /Parent answer: blue/u);
  assert.match(text, /Newest response/u);
  assert.ok(text.indexOf("Original task") < text.indexOf("Which color?"));
  assert.ok(text.indexOf("Which color?") < text.indexOf("Parent answer: blue"));
  assert.ok(text.indexOf("Parent answer: blue") < text.indexOf("Newest response"));
}

type Fixture = ReturnType<typeof createFixture>;

// The resumed run reports the parent's answer and streams its newest response.
function resumeWithLiveEvents(registry: RunRegistry, fixture: Fixture): void {
  registry.add(fixture.resumed);
  const live = fixture.resumed.result.live ?? assert.fail("no live transcript");
  live.messages.push(fixture.answer);
  live.streaming = fixture.newest;
  // The file already holds messages the live events also report.
  fixture.save([...fixture.earlier, fixture.answer, fixture.newest]);
}

function assertLiveEventsOnly(running: string): void {
  assert.match(running, /Parent answer: blue/u);
  assert.equal(running.match(/Newest response/gu)?.length, 1);
  assert.doesNotMatch(running, /Original task/u);
}

function finishResumed(fixture: Fixture): void {
  fixture.resumed.result.live = undefined;
  fixture.resumed.result.progress.status = "completed";
}

// Saved results of both runs restore as one session row with the whole transcript.
function assertSavedRunsShowOneSession(fixture: Fixture): void {
  const entries = [fixture.first, fixture.resumed].map((run) => ({
    type: "message",
    message: {
      role: "toolResult",
      toolName: "subagent",
      details: { results: [run.result] },
    },
  }));
  const restored = sessionRows(savedRuns(entries).toReversed());
  assert.equal(restored.length, 1);
  const sessionCost = 0.05;
  assert.equal(restored[0].result.usage.cost, sessionCost);
  continuous(
    (transcriptView(restored[0].result, display) ?? assert.fail("no transcript view"))
      .render(WIDTH)
      .join("\n"),
  );
  // An expanded result of either run shows the whole session too.
  continuous(
    (transcriptView(fixture.first.result, display) ?? assert.fail("no transcript view"))
      .render(WIDTH)
      .join("\n"),
  );
}

test("a continued session stays one row, live while running and whole once finished", () => {
  const fixture = createFixture();
  try {
    const registry = new RunRegistry();
    registry.add(fixture.first);
    const overlay = view(registry, 100);
    const screen = () => overlay.render(WIDTH).join("\n");
    screen();
    overlay.handleInput("\r");
    resumeWithLiveEvents(registry, fixture);
    // While running, the transcript is the run's live events only.
    assertLiveEventsOnly(screen());
    overlay.handleInput("x");
    assert.equal(fixture.resumed.stop.signal.aborted, true);
    assert.equal(fixture.first.stop.signal.aborted, false);
    finishResumed(fixture);
    // Once finished, the transcript is the whole session file.
    continuous(screen());
    // The pane's header sums the session's runs.
    assert.match(screen(), /\$0\.050/u);
    overlay.handleInput("\u001B");
    // Both runs share one row.
    assert.match(screen(), /Subagent history/u);
    assert.equal(screen().match(/agent {2}scout-12345678/gu)?.length, 1);
    assert.doesNotMatch(screen(), /asks the parent/u);
    assert.equal(registry.list().length, 2);
    assertSavedRunsShowOneSession(fixture);
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test("session rows deduplicate saved results of the same run", () => {
  const original = fakeRun("scout-12345678", "completed");
  original.result.id = "run-original";
  const runCost = 0.02;
  original.result.usage.cost = runCost;
  const duplicate = { ...original, result: { ...original.result } };
  const rows = sessionRows([original, duplicate, fakeRun("scout-87654321")]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].result.usage.cost, runCost);
  assert.equal(original.result.usage.cost, runCost);
});

test("unreadable and oversized history shows a visible warning", () => {
  const fixture = createFixture();
  try {
    const registry = new RunRegistry();
    registry.add(fixture.first);
    const overlay = view(registry, TERMINAL_ROWS);
    overlay.handleInput("\r");
    writeFileSync(fixture.path, " ".repeat(MAX_TRANSCRIPT_BYTES + 1));
    assert.match(
      overlay.render(WARNING_WIDTH).join("\n"),
      /Transcript unavailable: .*exceeds 10 MiB/u,
    );
    rmSync(fixture.path);
    assert.match(
      overlay.render(WARNING_WIDTH).join("\n"),
      /Transcript unavailable: .*session file no longer exists/u,
    );
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});
