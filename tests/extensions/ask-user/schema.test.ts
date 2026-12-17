import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Value } from "typebox/value";

import {
  checkParams,
  isCurrentCall,
  isPiAskCall,
  type Params,
  ParamsSchema,
  piAskPrompts,
} from "../../../extensions/ask-user/schema.ts";

const fixture = JSON.parse(readFileSync(new URL("./pi-ask-call.json", import.meta.url), "utf8"));

function question(header: string, labels = ["A", "B"]) {
  return {
    header,
    question: `Question ${header}?`,
    options: labels.map((label) => ({ label })),
  };
}

const withQuestions = (questions: unknown[]) => ({ questions });

test("the schema allows 1 to 4 questions with 2 to 4 options each", () => {
  assert.ok(Value.Check(ParamsSchema, withQuestions([question("One")])));
  assert.ok(
    Value.Check(
      ParamsSchema,
      withQuestions(["A", "B", "C", "D"].map((header) => question(header))),
    ),
  );
  assert.ok(!Value.Check(ParamsSchema, withQuestions([])));
  assert.ok(
    !Value.Check(
      ParamsSchema,
      withQuestions(["A", "B", "C", "D", "E"].map((header) => question(header))),
    ),
  );
  assert.ok(!Value.Check(ParamsSchema, withQuestions([question("One", ["A"])])));
  assert.ok(
    !Value.Check(ParamsSchema, withQuestions([question("One", ["A", "B", "C", "D", "E"])])),
  );
});

test("valid params pass the extra checks", () => {
  assert.equal(checkParams({ questions: [question("One"), question("Two")] }), undefined);
});

test("duplicate headers and labels are named in the error", () => {
  assert.equal(
    checkParams({ questions: [question("Scope"), question(" Scope ")] }),
    'Two questions use the header "Scope". Give each question its own header.',
  );
  assert.equal(
    checkParams({ questions: [question("Scope", ["Disk", "Disk"])] }),
    'Question "Scope" has two options labeled "Disk". Give each option its own label.',
  );
});

test("text that is only whitespace is rejected", () => {
  const params: Params = { questions: [question(" ")] };
  assert.equal(checkParams(params), "Question 1 has an empty header.");
  assert.equal(
    checkParams({ questions: [{ ...question("One"), question: " " }] }),
    'Question "One" has empty question text.',
  );
  assert.equal(
    checkParams({ questions: [question("One", ["A", "  "])] }),
    'Question "One" has an option with an empty label.',
  );
});

test("a pi-ask call is told apart from a current call", () => {
  const current = { questions: [question("One")] };
  assert.ok(isPiAskCall(fixture.arguments));
  assert.ok(!isCurrentCall(fixture.arguments));
  assert.ok(isCurrentCall(current));
  assert.ok(!isPiAskCall(current));
  assert.ok(!isPiAskCall({ questions: "nope" }));
  // Older pi-ask calls may lack ids; a prompt or an option value still marks them.
  assert.ok(isPiAskCall({ questions: [{ prompt: "Which?", options: [] }] }));
  assert.ok(
    isPiAskCall({
      questions: [{ question: "Which?", options: [{ value: "a" }] }],
    }),
  );
  assert.ok(!isCurrentCall(undefined));
  assert.deepEqual(piAskPrompts(fixture.arguments), [
    "Where should the cache live?",
    "Which commands should use it?",
  ]);
});
