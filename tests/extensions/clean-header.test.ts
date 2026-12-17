import assert from "node:assert/strict";
import { test } from "node:test";

import { type Theme, VERSION } from "@earendil-works/pi-coding-agent";

import cleanHeader, { cleanHeaderText } from "../../extensions/clean-header.ts";
import { fakePi } from "../helpers.ts";

const theme = {
  fg(_color: string, text: string) {
    return text;
  },
  bold(text: string) {
    return text;
  },
} as unknown as Theme;

test("cleanHeaderText keeps the compact startup header to two lines", () => {
  const text = cleanHeaderText(theme);
  assert.ok(text.startsWith("\n"), "header starts with a blank line");

  const lines = text.slice(1).split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], ` pi v${VERSION}`);
  assert.match(lines[1], /^ /u);
  assert.match(lines[1], /interrupt/u);
  assert.match(lines[1], /clear\/exit/u);
  assert.match(lines[1], /commands/u);
  assert.match(lines[1], /bash/u);
  assert.match(lines[1], /more/u);
});

test("the header is replaced only in the terminal UI", async () => {
  const pi = fakePi();
  cleanHeader(pi.api);
  const headers: string[] = [];
  for (const mode of ["tui", "rpc", "print", "json"]) {
    // oxlint-disable-next-line no-await-in-loop -- Pi starts one session at a time.
    await pi.emit("session_start", {}, { mode, ui: { setHeader: () => headers.push(mode) } });
  }
  assert.deepEqual(headers, ["tui"]);
});
