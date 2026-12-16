import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSessionFile } from "../../../../extensions/skillset/usage/session-file.ts";

const header = JSON.stringify({
  type: "session",
  id: "session",
  cwd: "/project",
  parentSession: "/parent.jsonl",
});

test("read-only parser retains session provenance", () => {
  assert.deepEqual(parseSessionFile(header), {
    id: "session",
    cwd: "/project",
    parentSession: "/parent.jsonl",
    entries: [],
  });
});

test("malformed lines and entries are reported", () => {
  assert.throws(
    () => parseSessionFile(`${header}\n{`),
    /malformed session line 2/,
  );
  for (const entry of ["null", "[]", "{}", '{"type":"message"}']) {
    assert.throws(
      () => parseSessionFile(`${header}\n${entry}`),
      /invalid session/,
    );
  }
});
