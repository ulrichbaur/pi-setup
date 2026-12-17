import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { CURSOR_MARKER } from "@earendil-works/pi-tui";

import {
  AskForm,
  type FormResult,
  findFd,
} from "../../../../extensions/ask-user/form/component.ts";
import { fakeTui, KEYS, plainTheme, QUESTIONS } from "../fakes.ts";

const TERMINAL_WIDTH = 80;
const WIDE_TERMINAL_WIDTH = 120;
const EXECUTABLE_MODE = 0o755;

function open() {
  const results: FormResult[] = [];
  const tui = fakeTui();
  const form = new AskForm(tui, plainTheme, QUESTIONS, process.cwd(), (result) =>
    results.push(result),
  );
  form.focused = true;
  const press = (...keys: string[]) => {
    for (const key of keys) {
      form.handleInput(key);
    }
  };
  const type = (text: string) => press(...text);
  return { form, tui, results, press, type };
}

test("selecting, commenting, and submitting returns the answers", () => {
  const { form, results, press, type } = open();
  press(KEYS.space, "2", KEYS.enter);
  assert.equal(form.state.tab, 1);
  press(KEYS.down, KEYS.space, KEYS.down, KEYS.down);
  type("only in CI");
  press(KEYS.enter);
  assert.equal(form.state.tab, 2);
  assert.match(form.render(TERMINAL_WIDTH).join("\n"), /Selected: Memory, Disk/u);
  press(KEYS.enter);
  assert.deepEqual(results, [
    {
      kind: "submit",
      answers: [
        {
          header: "Storage",
          question: "Where should the cache live?",
          selected: ["Memory", "Disk"],
        },
        {
          header: "Scope",
          question: "Which commands should use it?",
          selected: ["Test"],
          comment: "only in CI",
        },
      ],
    },
  ]);
});

test("a clean form cancels at the first press", () => {
  const { results, press } = open();
  press(KEYS.escape);
  assert.deepEqual(results, [{ kind: "cancel" }]);
});

test("a dirty form needs a second press, and another key disarms it", () => {
  const { form, results, press } = open();
  press(KEYS.space, KEYS.ctrlC);
  assert.equal(form.state.cancelArmed, true);
  assert.match(form.render(WIDE_TERMINAL_WIDTH).join("\n"), /again to cancel/u);
  press(KEYS.down);
  assert.equal(form.state.cancelArmed, false);
  press(KEYS.escape);
  assert.deepEqual(results, []);
  press(KEYS.escape);
  assert.deepEqual(results, [{ kind: "cancel" }]);
});

test("Cancel on the review tab cancels", () => {
  const { results, press } = open();
  press(KEYS.tab, KEYS.tab, KEYS.down, KEYS.enter);
  assert.deepEqual(results, [{ kind: "cancel" }]);
});

test("tab keys switch tabs and stop at both ends", () => {
  const { form, press } = open();
  press(KEYS.left);
  assert.equal(form.state.tab, 0);
  press(KEYS.right, KEYS.tab, KEYS.tab);
  assert.equal(form.state.tab, 2);
  press(KEYS.shiftTab);
  assert.equal(form.state.tab, 1);
});

test("in an empty comment field, keys navigate; typed digits stay text", () => {
  const { form, press, type } = open();
  press(KEYS.down, KEYS.down);
  assert.equal(form.state.cursors[0], 2);
  press(KEYS.up);
  assert.equal(form.state.cursors[0], 1);
  press(KEYS.down);
  type("1 2");
  assert.equal(form.state.comments[0], "1 2");
  assert.deepEqual(form.state.selected[0], [false, false]);
});

test("in an empty comment field, Tab and the side arrows switch tabs and Down stays", () => {
  const { form, press } = open();
  // Each question keeps its cursor, so a tab reopens on its comment row.
  press(KEYS.down, KEYS.down);
  press(KEYS.tab);
  assert.equal(form.state.tab, 1);
  press(KEYS.down, KEYS.down);
  press(KEYS.shiftTab);
  assert.equal(form.state.tab, 0);
  press(KEYS.right);
  assert.equal(form.state.tab, 1);
  press(KEYS.left);
  assert.equal(form.state.tab, 0);
  press(KEYS.down);
  assert.equal(form.state.cursors[0], 2);
  assert.deepEqual(form.state.comments, ["", ""]);
});

test("with text, arrows and Tab edit, and Up on the first line leaves", () => {
  const { form, press, type } = open();
  press(KEYS.down, KEYS.down);
  type("ab");
  press(KEYS.left, KEYS.tab, KEYS.right);
  assert.equal(form.state.tab, 0);
  assert.equal(form.state.cursors[0], 2);
  press(KEYS.up);
  assert.equal(form.state.cursors[0], 1);
  assert.equal(form.state.comments[0], "ab");
});

test("the comment editor is focused only on the comment row", () => {
  const { form, press } = open();
  assert.ok(!form.render(TERMINAL_WIDTH).join("\n").includes(CURSOR_MARKER));
  press(KEYS.down, KEYS.down);
  assert.ok(form.render(TERMINAL_WIDTH).join("\n").includes(CURSOR_MARKER));
  form.focused = false;
  assert.ok(!form.render(TERMINAL_WIDTH).join("\n").includes(CURSOR_MARKER));
});

test("each key press requests a render", () => {
  const { tui, press } = open();
  press(KEYS.down, KEYS.space);
  assert.equal(tui.renders, 2);
});

const executable = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, EXECUTABLE_MODE);
  return path;
};

test(
  "@ completion prefers Pi's own fd, then fd or fdfind on the PATH",
  {
    skip: process.platform === "win32",
  },
  () => {
    const root = mkdtempSync(join(tmpdir(), "ask-user-fd-"));
    const previous = {
      agentDir: process.env.PI_CODING_AGENT_DIR,
      path: process.env.PATH,
    };
    try {
      process.env.PI_CODING_AGENT_DIR = join(root, "agent");
      const fdfind = executable(join(root, "bin", "fdfind"));
      process.env.PATH = [join(root, "empty"), join(root, "bin")].join(delimiter);
      assert.equal(findFd(), fdfind);
      const own = executable(join(root, "agent", "bin", "fd"));
      assert.equal(findFd(), own);
      rmSync(own);
      rmSync(fdfind);
      assert.equal(findFd(), null);
    } finally {
      for (const [key, value] of [
        ["PI_CODING_AGENT_DIR", previous.agentDir],
        ["PATH", previous.path],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);
