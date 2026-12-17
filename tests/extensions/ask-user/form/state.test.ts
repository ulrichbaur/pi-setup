import assert from "node:assert/strict";
import { test } from "node:test";

import {
  answers,
  createState,
  isAnswered,
  isDirty,
  moveCursor,
  nextTab,
  onCommentRow,
  onReviewTab,
  previousTab,
  setComment,
  toggleOption,
} from "../../../../extensions/ask-user/form/state.ts";

const MISSING_OPTION_INDEX = 9;

const questions = [
  {
    header: "Storage",
    question: "Where?",
    options: [{ label: "Memory" }, { label: "Disk" }, { label: "Both" }],
  },
  {
    header: "Scope",
    question: "Which?",
    options: [{ label: "Build" }, { label: "Test" }],
  },
];

test("the cursor stops at the first option and at the comment field", () => {
  const state = createState(questions);
  moveCursor(state, -1);
  assert.equal(state.cursors[0], 0);
  for (const _ of questions[0].options) {
    moveCursor(state, 1);
  }
  assert.ok(onCommentRow(state));
  moveCursor(state, 1);
  assert.equal(state.cursors[0], questions[0].options.length);
});

test("tabs stop at the first question and at the review tab", () => {
  const state = createState(questions);
  previousTab(state);
  assert.equal(state.tab, 0);
  nextTab(state);
  nextTab(state);
  assert.ok(onReviewTab(state));
  nextTab(state);
  assert.equal(state.tab, 2);
  moveCursor(state, 1);
  assert.equal(state.reviewCursor, 1);
  moveCursor(state, -1);
  assert.equal(state.reviewCursor, 0);
});

test("answers keep option order and trim comments", () => {
  const state = createState(questions);
  assert.equal(isDirty(state), false);
  toggleOption(state, 2);
  toggleOption(state, 0);
  toggleOption(state, MISSING_OPTION_INDEX);
  assert.ok(isAnswered(state, 0));
  setComment(state, 1, "  only in CI  ");
  assert.ok(isAnswered(state, 1));
  assert.ok(isDirty(state));
  assert.deepEqual(answers(state), [
    { header: "Storage", question: "Where?", selected: ["Memory", "Both"] },
    {
      header: "Scope",
      question: "Which?",
      selected: [],
      comment: "only in CI",
    },
  ]);
  toggleOption(state, 0);
  assert.deepEqual(answers(state)[0].selected, ["Both"]);
});

test("a comment of only whitespace does not count as an answer", () => {
  const state = createState(questions);
  setComment(state, 0, "   ");
  assert.equal(isAnswered(state, 0), false);
  assert.equal(answers(state)[0].comment, undefined);
});
