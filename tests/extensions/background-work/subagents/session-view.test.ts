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
import { keys } from "../fake-keys.ts";
import { fakeRun } from "./fake-run.ts";

initTheme("dark");
const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;
const display = { hideThinking: false, invalidate: () => {} };

function view(registry: RunRegistry, rows: number): BackgroundView {
  return new BackgroundView(
    { terminal: { rows }, requestRender() {} } as unknown as TUI,
    theme,
    keys,
    () => {},
    {
      subagents: { registry, hideThinking: () => false },
      unavailable: [],
    },
    undefined,
  );
}

function fixture() {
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

test("a continued session stays one row, live while running and whole once finished", () => {
  const f = fixture();
  try {
    const registry = new RunRegistry();
    registry.add(f.first);
    const overlay = view(registry, 100);
    const screen = () => overlay.render(120).join("\n");
    screen();
    overlay.handleInput("\r");
    registry.add(f.resumed);
    const live = f.resumed.result.live ?? assert.fail("no live transcript");
    live.messages.push(f.answer);
    live.streaming = f.newest;
    // The file already holds messages the live events also report.
    f.save([...f.earlier, f.answer, f.newest]);
    // While running, the transcript is the run's live events only.
    const running = screen();
    assert.match(running, /Parent answer: blue/u);
    assert.equal(running.match(/Newest response/gu)?.length, 1);
    assert.doesNotMatch(running, /Original task/u);
    overlay.handleInput("x");
    assert.equal(f.resumed.stop.signal.aborted, true);
    assert.equal(f.first.stop.signal.aborted, false);
    f.resumed.result.live = undefined;
    f.resumed.result.progress.status = "completed";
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
    const entries = [f.first, f.resumed].map((run) => ({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "subagent",
        details: { results: [run.result] },
      },
    }));
    const restored = sessionRows(savedRuns(entries).toReversed());
    assert.equal(restored.length, 1);
    assert.equal(restored[0].result.usage.cost, 0.05);
    continuous(
      (transcriptView(restored[0].result, display) ?? assert.fail("no transcript view"))
        .render(120)
        .join("\n"),
    );
    // An expanded result of either run shows the whole session too.
    continuous(
      (transcriptView(f.first.result, display) ?? assert.fail("no transcript view"))
        .render(120)
        .join("\n"),
    );
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("session rows deduplicate saved results of the same run", () => {
  const a = fakeRun("scout-12345678", "completed");
  a.result.id = "run-a";
  a.result.usage.cost = 0.02;
  const duplicate = { ...a, result: { ...a.result } };
  const rows = sessionRows([a, duplicate, fakeRun("scout-87654321")]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].result.usage.cost, 0.02);
  assert.equal(a.result.usage.cost, 0.02);
});

test("unreadable and oversized history shows a visible warning", () => {
  const f = fixture();
  try {
    const registry = new RunRegistry();
    registry.add(f.first);
    const overlay = view(registry, 40);
    overlay.handleInput("\r");
    writeFileSync(f.path, " ".repeat(10 * 1024 * 1024 + 1));
    assert.match(overlay.render(200).join("\n"), /Transcript unavailable: .*exceeds 10 MiB/u);
    rmSync(f.path);
    assert.match(
      overlay.render(200).join("\n"),
      /Transcript unavailable: .*session file no longer exists/u,
    );
  } finally {
    rmSync(f.directory, { recursive: true, force: true });
  }
});
