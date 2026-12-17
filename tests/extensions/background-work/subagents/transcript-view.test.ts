import assert from "node:assert/strict";
import { test } from "node:test";

import { initTheme } from "@earendil-works/pi-coding-agent";

import {
  releaseTranscript,
  renderTranscript,
} from "../../../../extensions/background-work/subagents/transcript-view.ts";
import type { TranscriptMessage } from "../../../../extensions/background-work/subagents/transcript.ts";

const WIDTH = 80;

initTheme("dark");

// Strips colors, links, and prompt marks, trims lines, and drops empty ones.
const plain = (lines: readonly string[]) =>
  lines
    .join("\n")
    // oxlint-disable-next-line no-control-regex -- terminal escapes.
    .replaceAll(/\u001B\[[0-9;]*m|\u001B\]8;;[^\u001B]*\u001B\\|\u001B\]133;[A-Z]\u0007?/gu, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

test("a transcript shows messages and each tool call with its result", () => {
  const messages: TranscriptMessage[] = [
    { role: "user", content: [{ type: "text", text: "Task: list files" }] },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Listing now." },
        { type: "toolCall", id: "c1", name: "ls", arguments: { path: "lib" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "ls",
      content: [{ type: "text", text: "a.ts\nb.ts" }],
      isError: false,
    },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "c2",
          name: "grep",
          arguments: { pattern: "TODO", path: "lib" },
        },
      ],
    },
  ];
  const view = renderTranscript(messages, {
    cwd: "/repo",
    invalidate: () => {},
    pendingResults: {
      c2: {
        content: [{ type: "text", text: "lib/a.ts:1: TODO" }],
        isError: false,
        partial: true,
      },
    },
    streaming: {
      role: "assistant",
      content: [{ type: "text", text: "Streaming now" }],
    },
  });
  const lines = plain(view.render(WIDTH));
  try {
    assert.deepEqual(lines, [
      "Task: list files",
      "Listing now.",
      "ls lib",
      "a.ts",
      "b.ts",
      "grep /TODO/ in lib",
      "lib/a.ts:1: TODO",
      "Streaming now",
    ]);
  } finally {
    releaseTranscript(messages);
  }
  assert.ok(plain(view.render(WIDTH)).includes("Stopped"));
});

test("a tool call of an aborted message shows why it has no result", () => {
  const messages: TranscriptMessage[] = [
    {
      role: "assistant",
      stopReason: "aborted",
      content: [{ type: "toolCall", id: "c1", name: "ls", arguments: { path: "." } }],
    },
  ];
  const lines = plain(
    renderTranscript(messages, { cwd: "/repo", invalidate: () => {} }).render(WIDTH),
  );
  assert.ok(lines.includes("Operation aborted"), lines.join("\n"));
});

test("thinking blocks follow the setting, also on cached messages", () => {
  const messages: TranscriptMessage[] = [
    {
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "Weighing the options" },
        { type: "text", text: "Use Postgres." },
      ],
    },
  ];
  const render = (hideThinking: boolean) =>
    plain(
      renderTranscript(messages, {
        cwd: "/repo",
        invalidate: () => {},
        hideThinking,
      }).render(WIDTH),
    ).join("\n");

  assert.match(render(false), /Weighing the options/u);
  assert.doesNotMatch(render(true), /Weighing the options/u);
  assert.match(render(true), /Use Postgres\./u);
  assert.match(render(false), /Weighing the options/u);
});
