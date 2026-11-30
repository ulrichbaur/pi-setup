import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Text } from "@earendil-works/pi-tui";
import {
  callLines,
  renderCall,
  renderResult,
  resultLines,
} from "../../../extensions/ask-user/render.ts";
import { plainTheme, QUESTIONS } from "./fakes.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./pi-ask-call.json", import.meta.url), "utf8"),
);

function result(text: string, details: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

const draw = (component: unknown) =>
  (component as Text).render(200).map((line) => line.trimEnd());

test("a current call lists its headers and questions", () => {
  assert.deepEqual(callLines({ questions: QUESTIONS }, plainTheme), [
    "  Storage: Where should the cache live?",
    "  Scope: Which commands should use it?",
  ]);
});

test("a pi-ask call lists its prompts", () => {
  assert.deepEqual(callLines(fixture.arguments, plainTheme), [
    "  (pi-ask format)",
    "  Where should the cache live?",
    "  Which commands should use it?",
  ]);
});

test("a call in neither format says so", () => {
  assert.deepEqual(callLines({ other: 1 }, plainTheme), [
    "  unrecognized format",
  ]);
});

test("a call still streaming shows only the title", () => {
  const context = { argsComplete: false, lastComponent: undefined } as never;
  assert.deepEqual(draw(renderCall({}, plainTheme, context)), ["ask_user"]);
});

test("a saved call shows its questions although Pi marks it incomplete", () => {
  const context = { argsComplete: false, lastComponent: undefined } as never;
  assert.deepEqual(draw(renderCall(fixture.arguments, plainTheme, context)), [
    "ask_user",
    "  (pi-ask format)",
    "  Where should the cache live?",
    "  Which commands should use it?",
  ]);
});

test("a submitted result shows selections and comments", () => {
  const lines = resultLines(
    result("ignored", {
      cancelled: false,
      answers: [
        { header: "Storage", question: "Where?", selected: ["Disk"] },
        { header: "Scope", question: "Which?", selected: [], comment: "a\nb" },
        { header: "Name", question: "What?", selected: [] },
      ],
    }),
    false,
    plainTheme,
  );
  assert.deepEqual(lines, [
    "Storage: Disk",
    "Scope: comment only",
    "  Comment: a",
    "  b",
    "Name: No answer",
  ]);
});

test("a cancelled result and an error result read as such", () => {
  assert.deepEqual(
    resultLines(
      result("x", { cancelled: true, answers: [] }),
      false,
      plainTheme,
    ),
    ["Cancelled"],
  );
  assert.deepEqual(
    resultLines(result("No form shown.", undefined), true, plainTheme),
    ["No form shown."],
  );
});

test("a pi-ask result shows its stored text", () => {
  assert.deepEqual(resultLines(fixture.result, false, plainTheme), [
    "Storage: Memory",
    "Scope: (no answer)",
    "Note: only for local runs.",
  ]);
});

test("the result component is reused and shows a wait message while partial", () => {
  const first = renderResult(result("", undefined), plainTheme, {
    isPartial: true,
    lastComponent: undefined,
  } as never);
  assert.deepEqual(draw(first), ["Waiting for answers…"]);
  const second = renderResult(
    result("", { cancelled: true, answers: [] }),
    plainTheme,
    { isPartial: false, isError: false, lastComponent: first } as never,
  );
  assert.equal(second, first);
  assert.deepEqual(draw(second), ["Cancelled"]);
});
