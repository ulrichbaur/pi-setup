import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
  createState,
  moveCursor,
  nextTab,
  setComment,
  toggleOption,
} from "../../../../extensions/ask-user/form/state.ts";
import { renderForm, SIDE_BY_SIDE_WIDTH } from "../../../../extensions/ask-user/form/view.ts";
import { plainTheme, QUESTIONS } from "../fakes.ts";

const TERMINAL_WIDTH = 80;
const NARROW_WIDTH = 30;
const MEDIUM_WIDTH = 60;
const WIDE_WIDTH = 120;
const LONG_TEXT_CHARS = 200;

const editor = (width: number) => ["─".repeat(width)];

const withPreview = [
  {
    header: "Layout",
    question: "Which layout?",
    options: [{ label: "Tabs", preview: "┌ tabs ┐\n│ body │" }, { label: "List" }],
  },
];

test("a question tab shows tabs, the question, options, and markers", () => {
  const state = createState(QUESTIONS);
  toggleOption(state, 1);
  const text = renderForm(state, plainTheme, TERMINAL_WIDTH, editor).join("\n");
  assert.match(text, /● Storage {2}│ {2}○ Scope {2}│ {2}Review/u);
  assert.match(text, /Where should the cache live\?/u);
  assert.match(text, /› \[ \] 1\. Memory \(recommended\)/u);
  assert.match(text, /Lost on restart/u);
  assert.match(text, /\[x\] 2\. Disk/u);
  assert.match(text, /space or 1-2 select/u);
});

test("the review tab lists answers and the actions", () => {
  const state = createState(QUESTIONS);
  toggleOption(state, 1);
  setComment(state, 1, "later");
  nextTab(state);
  nextTab(state);
  const text = renderForm(state, plainTheme, TERMINAL_WIDTH, editor).join("\n");
  assert.match(text, /Storage: Where should the cache live\?\n {2}Selected: Disk/u);
  assert.match(text, /Scope: .*\n {2}Comment: later/u);
  assert.match(text, /› Submit\n {2}Cancel/u);
});

test("an unanswered question shows No answer on the review tab", () => {
  const state = createState(QUESTIONS);
  state.tab = QUESTIONS.length;
  assert.match(renderForm(state, plainTheme, TERMINAL_WIDTH, editor).join("\n"), /No answer/u);
});

test("the preview sits beside the options on a wide terminal", () => {
  const state = createState(withPreview);
  const lines = renderForm(state, plainTheme, SIDE_BY_SIDE_WIDTH, editor);
  const row = lines.find((line) => line.includes("1. Tabs"));
  assert.ok(row?.includes("│ Preview: Tabs"));
  moveCursor(state, 1);
  const text = renderForm(state, plainTheme, SIDE_BY_SIDE_WIDTH, editor).join("\n");
  assert.match(text, /No preview/u);
});

test("on the comment row the preview stays on the last option", () => {
  const state = createState(withPreview);
  moveCursor(state, 1);
  moveCursor(state, 1);
  const text = renderForm(state, plainTheme, SIDE_BY_SIDE_WIDTH, editor).join("\n");
  assert.match(text, /Preview: List/u);
});

test("the preview moves under the options on a narrow terminal", () => {
  const state = createState(withPreview);
  const lines = renderForm(state, plainTheme, SIDE_BY_SIDE_WIDTH - 1, editor);
  const options = lines.findIndex((line) => line.includes("2. List"));
  const preview = lines.findIndex((line) => line.includes("Preview: Tabs"));
  assert.ok(preview > options);
});

test("no line is wider than the terminal", () => {
  const long = [
    {
      header: "A very long header that does not fit",
      question: "word ".repeat(LONG_TEXT_CHARS / "word ".length),
      options: [
        {
          label: "x".repeat(MEDIUM_WIDTH),
          description: "y ".repeat(WIDE_WIDTH / "y ".length),
          preview: "z".repeat(LONG_TEXT_CHARS),
        },
        { label: "Short" },
      ],
    },
  ];
  for (const width of [NARROW_WIDTH, MEDIUM_WIDTH, WIDE_WIDTH]) {
    const state = createState(long);
    for (const line of renderForm(state, plainTheme, width, editor)) {
      assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    }
  }
});

test("a long preview is cut off with a count of the lines left", () => {
  const preview = Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n");
  const state = createState([
    {
      header: "Layout",
      question: "Which layout?",
      options: [{ label: "Tall", preview }, { label: "Short" }],
    },
  ]);
  const text = renderForm(state, plainTheme, SIDE_BY_SIDE_WIDTH, editor).join("\n");
  assert.match(text, /row 23/u);
  assert.doesNotMatch(text, /row 24/u);
  assert.match(text, /… 6 more lines/u);
});
