import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMENT_HINT,
  isDetails,
  submittedText,
} from "../../../extensions/ask-user/result.ts";

test("the result lists selections, comments, and unanswered questions", () => {
  const text = submittedText([
    {
      header: "Storage",
      question: "Where should the cache live?",
      selected: ["Memory", "Disk"],
      comment: "disk only for files over 1 MB\nand never in CI",
    },
    { header: "Scope", question: "Which commands?", selected: [] },
    {
      header: "Name",
      question: "What name?",
      selected: [],
      comment: "cachet",
    },
  ]);
  assert.equal(
    text,
    [
      "1. Storage: Where should the cache live?",
      "   Selected: Memory, Disk",
      "   Comment: disk only for files over 1 MB",
      "   and never in CI",
      "2. Scope: Which commands?",
      "   No answer",
      "3. Name: What name?",
      "   Comment: cachet",
      COMMENT_HINT,
    ].join("\n"),
  );
});

test("the chat hint appears only when a comment exists", () => {
  const text = submittedText([
    { header: "Storage", question: "Where?", selected: ["Disk"] },
  ]);
  assert.equal(text, "1. Storage: Where?\n   Selected: Disk");
});

test("details in the current shape are recognized", () => {
  assert.ok(isDetails({ cancelled: true, answers: [] }));
  assert.ok(
    isDetails({
      cancelled: false,
      answers: [{ header: "A", question: "Q", selected: [] }],
    }),
  );
  assert.ok(!isDetails({ cancelled: false, mode: "submit", answers: {} }));
  assert.ok(!isDetails(undefined));
});
