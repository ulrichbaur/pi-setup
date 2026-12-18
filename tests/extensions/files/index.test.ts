import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import files from "../../../extensions/files/index.ts";
import { fakePi, withTempDir } from "../../helpers.ts";

const SCREEN_WIDTH = 120;

type Build = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (value: unknown) => void,
) => { render: (width: number) => string[]; handleInput: (data: string) => void };

/** What the fake Git prints: the repository root, the file listing, or nothing. */
function gitOutput(command: string, root: string, listing: string): string {
  if (command === "rev-parse") {
    return root;
  }
  if (command === "ls-files") {
    return listing;
  }
  return "";
}

/** A fakePi whose Git reports `directory` as the repository root and lists `listed`. */
function fakeGitPi(directory: string, listed: string[]) {
  return fakePi({
    async exec(_tool: string, args: string[]) {
      const stdout = gitOutput(args[0], directory, listed.map((file) => `${file}\0`).join(""));
      return { code: 0, stdout, stderr: "", killed: false, truncated: false };
    },
  });
}

/** A theme that leaves text unstyled. */
const plainTheme = { fg: (_: string, text: string) => text, bold: (text: string) => text };

/** The key the picker test sends for each picker action. */
const PICKER_KEYS: Record<string, string> = {
  "tui.select.down": "down",
  "tui.select.confirm": "enter",
  "tui.select.cancel": "esc",
  "tui.input.tab": "tab",
};

/** Builds the picker with keybindings that match `PICKER_KEYS`. */
function buildPicker(build: Build, done: (value: unknown) => void) {
  return build(
    { requestRender() {} },
    plainTheme,
    { matches: (data: string, action: string) => PICKER_KEYS[action] === data },
    done,
  );
}

test("files registers /files and alt+o", () => {
  const pi = fakePi();
  files(pi.api);

  assert.deepEqual([...pi.commands.keys()], ["files"]);
  assert.deepEqual([...pi.shortcuts.keys()], ["alt+o"]);
});

test("confirmation appends once to the exact existing draft; cancel and reopen leave it alone", async () => {
  await withTempDir("files-picker-", async (directory) => {
    await writeFile(join(directory, "alpha.ts"), "alpha");
    await writeFile(join(directory, "beta.ts"), "beta");
    const pi = fakeGitPi(directory, ["alpha.ts", "beta.ts"]);
    files(pi.api);
    const shortcut = pi.shortcuts.get("alt+o") ?? assert.fail("alt+o was not registered");
    const original = "  Existing @alpha.ts draft\nwith exact whitespace\t";
    let draft = original;
    let writes = 0;
    let opens = 0;
    // A failed assertion inside `custom` reaches the user as an error notice.
    const notices: [string, string][] = [];
    const context = {
      mode: "tui",
      cwd: directory,
      sessionManager: {
        getBranch: () => assert.fail("file discovery must not read session history"),
      },
      ui: {
        notify(text: string, level: string) {
          notices.push([text, level]);
        },
        select() {
          assert.fail("no per-file action menu");
        },
        getEditorText() {
          return draft;
        },
        setEditorText(value: string) {
          writes += 1;
          draft = value;
        },
        custom: (build: Build) =>
          new Promise((resolve) => {
            opens += 1;
            const component = buildPicker(build, resolve);
            assert.match(component.render(SCREEN_WIDTH).join("\n"), /0 selected/u);
            component.handleInput("tab");
            component.handleInput("down");
            component.handleInput("tab");
            if (opens === 1) {
              assert.equal(writes, 0);
              assert.equal(draft, original);
              component.handleInput("enter");
            } else {
              assert.equal(writes, 1);
              component.handleInput("esc");
            }
          }),
      },
    };
    await pi.runCommand("files", "", context);
    assert.equal(draft, `${original}@alpha.ts @beta.ts`);
    assert.equal(writes, 1);
    assert.equal(opens, 1);
    await shortcut.handler(context as never);
    assert.equal(draft, `${original}@alpha.ts @beta.ts`);
    assert.equal(writes, 1);
    assert.equal(opens, 2);
    assert.deepEqual(notices, [["Added 2 file mentions to prompt", "info"]]);
  });
});

test("a failed file discovery is shown as an error", async () => {
  const pi = fakePi({
    async exec() {
      return { code: 1, stdout: "", stderr: "boom", killed: false, truncated: false };
    },
  });
  files(pi.api);
  const notices: [string, string][] = [];
  await pi.runCommand("files", "", {
    mode: "tui",
    cwd: "/repo",
    ui: {
      notify: (message: string, level: string) => notices.push([message, level]),
      custom: () => assert.fail("no picker without files"),
    },
  });
  assert.deepEqual(notices, [
    ["Could not load files: Git discovery failed in /repo: boom", "error"],
  ]);
});

/**
 * Registers /files over a Git repository listing `listed`, and runs it with
 * the given mode and draft. The picker, if it opens, confirms its first file.
 */
async function runFiles(directory: string, listed: string[], { mode = "tui", draft = "" } = {}) {
  const pi = fakeGitPi(directory, listed);
  files(pi.api);
  const notices: [string, string][] = [];
  let editor = draft;
  await pi.runCommand("files", "", {
    mode,
    cwd: directory,
    ui: {
      notify: (message: string, level: string) => notices.push([message, level]),
      getEditorText: () => editor,
      setEditorText: (text: string) => {
        editor = text;
      },
      custom: (build: Build) =>
        new Promise((resolve) => {
          const picker = build(
            { requestRender() {} },
            plainTheme,
            {
              matches: (data: string, action: string) =>
                action === "tui.select.confirm" && data === "\r",
            },
            resolve,
          );
          picker.handleInput("\r");
        }),
    },
  });
  return { notices, editor };
}

test("an empty draft gets the mention without a leading space", async () => {
  await withTempDir("files-empty-draft-", async (directory) => {
    await writeFile(join(directory, "alpha.ts"), "alpha");
    const { editor } = await runFiles(directory, ["alpha.ts"]);
    assert.equal(editor, "@alpha.ts");
  });
});

test(
  "without files, or outside the terminal UI, no picker opens",
  {
    // An empty picker would wait for input forever.
    timeout: 5000,
  },
  async () => {
    await withTempDir("files-none-", async (directory) => {
      const none = await runFiles(directory, []);
      assert.deepEqual(none.notices, [["No files found", "info"]]);
      const printed = await runFiles(directory, ["alpha.ts"], { mode: "print" });
      assert.deepEqual(printed.notices, [["Files requires interactive mode", "error"]]);
    });
  },
);
