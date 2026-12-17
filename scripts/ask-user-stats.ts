// Counts `ask_user` forms in saved Pi sessions.
// Usage: node --experimental-strip-types scripts/ask-user-stats.ts [--since YYYY-MM-DD] [sessions-dir]
// The sessions directory defaults to `<getAgentDir()>/sessions`.
// pi-ask calls and calls in the current format are counted separately.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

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
    (q) =>
      isRecord(q) &&
      ("id" in q || "prompt" in q || asArray(q.options).some((o) => isRecord(o) && "value" in o)),
  );
  return old ? "pi-ask" : "current";
}

function hasComment(format: Format, details: Record<string, unknown>): boolean {
  if (format === "current") {
    return asArray(details.answers).some(
      (a) => isRecord(a) && typeof a.comment === "string" && a.comment !== "",
    );
  }
  const answers = isRecord(details.answers) ? Object.values(details.answers) : [];
  return answers.some(
    (a) =>
      isRecord(a) &&
      (Boolean(a.customText) ||
        Boolean(a.note) ||
        (isRecord(a.optionNotes) && Object.keys(a.optionNotes).length > 0)),
  );
}

function resultText(message: Record<string, unknown>): string {
  return asArray(message.content)
    .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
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

async function collect(dir: string, since: string | undefined): Promise<Record<Format, Counts>> {
  const counts: Record<Format, Counts> = {
    "pi-ask": emptyCounts(),
    current: emptyCounts(),
  };

  for (const file of await sessionFiles(dir)) {
    const callFormats = new Map<string, Format>();
    // oxlint-disable-next-line no-await-in-loop -- One file at a time keeps memory bounded.
    const text = await readFile(file, "utf8");
    for (const line of text.split("\n")) {
      if (line === "") {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry) || !isRecord(entry.message)) {
        continue;
      }
      if (since && String(entry.timestamp ?? "") < since) {
        continue;
      }
      const { message } = entry;

      if (message.role === "assistant") {
        for (const part of asArray(message.content)) {
          if (!isRecord(part) || part.type !== "toolCall") {
            continue;
          }
          if (part.name !== "ask_user") {
            continue;
          }
          const format = callFormat(part.arguments);
          callFormats.set(String(part.id), format);
          const c = counts[format];
          const questions = isRecord(part.arguments) ? asArray(part.arguments.questions) : [];
          c.forms++;
          increment(c.questionsPerForm, questions.length);
          for (const q of questions) {
            increment(c.optionsPerQuestion, isRecord(q) ? asArray(q.options).length : 0);
          }
        }
      }

      if (message.role === "toolResult" && message.toolName === "ask_user") {
        const format = callFormats.get(String(message.toolCallId));
        if (!format) {
          continue;
        }
        const c = counts[format];
        const details = isRecord(message.details) ? message.details : {};
        if (message.isError === true) {
          if (resultText(message).startsWith("No form shown")) {
            c.blocked++;
          } else {
            c.otherErrors++;
          }
        } else if (details.cancelled === true) {
          c.cancelled++;
        } else {
          c.submitted++;
          if (hasComment(format, details)) {
            c.withComment++;
          }
        }
      }
    }
  }
  return counts;
}

function distribution(map: Map<number, number>): string {
  return [...map.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "n/a" : `${Math.round((part / whole) * 100)}%`;
}

function report(format: Format, c: Counts): void {
  console.log(`${format} format`);
  if (c.forms === 0) {
    console.log("  no calls\n");
    return;
  }
  const single = c.questionsPerForm.get(1) ?? 0;
  console.log(`  calls: ${c.forms}`);
  console.log(`  forms with one question: ${single} (${percent(single, c.forms)})`);
  console.log(`  questions per form: ${distribution(c.questionsPerForm)}`);
  console.log(`  options per question: ${distribution(c.optionsPerQuestion)}`);
  console.log(
    `  submitted: ${c.submitted}, with a comment: ${c.withComment}, cancelled: ${c.cancelled}`,
  );
  console.log(`  blocked: ${c.blocked}, other errors: ${c.otherErrors}\n`);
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
