// Counts `ask_user` forms in saved Pi sessions.
// Usage: node --experimental-strip-types scripts/ask-user-stats.ts [--since YYYY-MM-DD] [sessions-dir]
// The sessions directory defaults to `<getAgentDir()>/sessions`.
// pi-ask calls and calls in the current format are counted separately.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { parseJson } from "../lib/json.ts";

type Format = "pi-ask" | "current";

interface Counts {
  forms: number;
  questionsPerForm: Map<number, number>;
  optionsPerQuestion: Map<number, number>;
  submitted: number;
  cancelled: number;
  blocked: number;
  otherErrors: number;
  withComment: number;
}

function emptyCounts(): Counts {
  return {
    forms: 0,
    questionsPerForm: new Map(),
    optionsPerQuestion: new Map(),
    submitted: 0,
    cancelled: 0,
    blocked: 0,
    otherErrors: 0,
    withComment: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function increment(map: Map<number, number>, key: number): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function callFormat(args: unknown): Format {
  const questions = isRecord(args) ? asArray(args.questions) : [];
  const old = questions.some(
    (question) =>
      isRecord(question) &&
      ("id" in question ||
        "prompt" in question ||
        asArray(question.options).some((option) => isRecord(option) && "value" in option)),
  );
  return old ? "pi-ask" : "current";
}

function hasComment(format: Format, details: Record<string, unknown>): boolean {
  if (format === "current") {
    return asArray(details.answers).some(
      (answer) => isRecord(answer) && typeof answer.comment === "string" && answer.comment !== "",
    );
  }
  const answers = isRecord(details.answers) ? Object.values(details.answers) : [];
  return answers.some(
    (answer) =>
      isRecord(answer) &&
      (Boolean(answer.customText) ||
        Boolean(answer.note) ||
        (isRecord(answer.optionNotes) && Object.keys(answer.optionNotes).length > 0)),
  );
}

function resultText(message: Record<string, unknown>): string {
  return asArray(message.content)
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

async function sessionFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(join(entry.parentPath, entry.name));
    }
  }
  return files;
}

/** The messages of a session file's entries from `since` on. */
function sessionMessages(text: string, since: string | undefined): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const entry = parseJson(line);
    if (!isRecord(entry) || !isRecord(entry.message)) {
      continue;
    }
    if (since && String(entry.timestamp ?? "") < since) {
      continue;
    }
    messages.push(entry.message);
  }
  return messages;
}

/** The `ask_user` calls in a message; only assistant messages have any. */
function askUserCalls(message: Record<string, unknown>): Record<string, unknown>[] {
  if (message.role !== "assistant") {
    return [];
  }
  return asArray(message.content).filter(
    (part): part is Record<string, unknown> =>
      isRecord(part) && part.type === "toolCall" && part.name === "ask_user",
  );
}

/** Counts a form, and remembers its format for the result that follows. */
function countCall(
  counts: Record<Format, Counts>,
  callFormats: Map<string, Format>,
  call: Record<string, unknown>,
): void {
  const format = callFormat(call.arguments);
  callFormats.set(String(call.id), format);
  const formatCounts = counts[format];
  const questions = isRecord(call.arguments) ? asArray(call.arguments.questions) : [];
  formatCounts.forms++;
  increment(formatCounts.questionsPerForm, questions.length);
  for (const question of questions) {
    increment(
      formatCounts.optionsPerQuestion,
      isRecord(question) ? asArray(question.options).length : 0,
    );
  }
}

/** Counts how a form ended, in the format of the call it answers. */
function countResult(
  counts: Record<Format, Counts>,
  callFormats: Map<string, Format>,
  message: Record<string, unknown>,
): void {
  const format = callFormats.get(String(message.toolCallId));
  if (!format) {
    return;
  }
  const formatCounts = counts[format];
  const details = isRecord(message.details) ? message.details : {};
  if (message.isError === true) {
    if (resultText(message).startsWith("No form shown")) {
      formatCounts.blocked++;
    } else {
      formatCounts.otherErrors++;
    }
  } else if (details.cancelled === true) {
    formatCounts.cancelled++;
  } else {
    formatCounts.submitted++;
    if (hasComment(format, details)) {
      formatCounts.withComment++;
    }
  }
}

async function collect(dir: string, since: string | undefined): Promise<Record<Format, Counts>> {
  const counts: Record<Format, Counts> = {
    "pi-ask": emptyCounts(),
    current: emptyCounts(),
  };

  for (const file of await sessionFiles(dir)) {
    const callFormats = new Map<string, Format>();
    // oxlint-disable-next-line no-await-in-loop -- One file at a time keeps memory bounded.
    const text = await readFile(file, "utf8");
    for (const message of sessionMessages(text, since)) {
      for (const call of askUserCalls(message)) {
        countCall(counts, callFormats, call);
      }
      if (message.role === "toolResult" && message.toolName === "ask_user") {
        countResult(counts, callFormats, message);
      }
    }
  }
  return counts;
}

function distribution(map: Map<number, number>): string {
  return [...map.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "n/a" : `${Math.round((part / whole) * 100)}%`;
}

function report(format: Format, counts: Counts): void {
  console.log(`${format} format`);
  if (counts.forms === 0) {
    console.log("  no calls\n");
    return;
  }
  const single = counts.questionsPerForm.get(1) ?? 0;
  console.log(`  calls: ${counts.forms}`);
  console.log(`  forms with one question: ${single} (${percent(single, counts.forms)})`);
  console.log(`  questions per form: ${distribution(counts.questionsPerForm)}`);
  console.log(`  options per question: ${distribution(counts.optionsPerQuestion)}`);
  console.log(
    `  submitted: ${counts.submitted}, with a comment: ${counts.withComment}, cancelled: ${counts.cancelled}`,
  );
  console.log(`  blocked: ${counts.blocked}, other errors: ${counts.otherErrors}\n`);
}

const { values, positionals } = parseArgs({
  options: { since: { type: "string" } },
  allowPositionals: true,
});
if (values.since && !/^\d{4}-\d{2}-\d{2}$/u.test(values.since)) {
  console.error(`--since "${values.since}" is not a date. Use YYYY-MM-DD.`);
  process.exit(1);
}
const dir = positionals[0] ?? join(getAgentDir(), "sessions");
const counts = await collect(dir, values.since);
console.log(`Sessions: ${dir}${values.since ? `, since ${values.since}` : ""}\n`);
report("pi-ask", counts["pi-ask"]);
report("current", counts.current);
