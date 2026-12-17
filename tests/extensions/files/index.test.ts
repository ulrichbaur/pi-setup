import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import files from "../../../extensions/files/index.ts";
import { withTempDir } from "../../helpers.ts";

const SCREEN_WIDTH = 120;

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;
type ShortcutHandler = (ctx: unknown) => Promise<void>;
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

function unregistered(): never {
  assert.fail("the handler was not registered");
}

test("files registers /files and alt+o", () => {
  const shortcuts: string[] = [];
  const commands: string[] = [];
  files({
    registerCommand(name: string) {
      commands.push(name);
    },
    registerShortcut(shortcut: string) {
      shortcuts.push(shortcut);
    },
  } as unknown as ExtensionAPI);

  assert.deepEqual(commands, ["files"]);
  assert.deepEqual(shortcuts, ["alt+o"]);
});

test("confirmation appends once to the exact existing draft; cancel and reopen leave it alone", async () => {
  await withTempDir("files-picker-", async (directory) => {
    await writeFile(join(directory, "alpha.ts"), "alpha");
    await writeFile(join(directory, "beta.ts"), "beta");
    let command: CommandHandler = unregistered;
    let shortcut: ShortcutHandler = unregistered;
    files({
      registerCommand(_name: string, options: { handler: CommandHandler }) {
        command = options.handler;
      },
      registerShortcut(_key: string, options: { handler: ShortcutHandler }) {
        shortcut = options.handler;
      },
      async exec(_tool: string, args: string[]) {
        return {
          code: 0,
          stdout: gitOutput(args[0], directory, "alpha.ts\0beta.ts\0"),
        };
      },
    } as unknown as ExtensionAPI);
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
            const component = build(
              { requestRender() {} },
              {
                fg: (_: string, value: string) => value,
                bold: (value: string) => value,
              },
              {
                matches: (data: string, action: string) =>
                  ({
                    "tui.select.down": "down",
                    "tui.select.confirm": "enter",
                    "tui.select.cancel": "esc",
                    "tui.input.tab": "tab",
                  })[action] === data,
              },
              resolve,
            );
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
    await command("", context);
    assert.equal(draft, `${original}@alpha.ts @beta.ts`);
    assert.equal(writes, 1);
    assert.equal(opens, 1);
    await shortcut(context);
    assert.equal(draft, `${original}@alpha.ts @beta.ts`);
    assert.equal(writes, 1);
    assert.equal(opens, 2);
    assert.deepEqual(notices, [["Added 2 file mentions to prompt", "info"]]);
  });
});

test("a failed file discovery is shown as an error", async () => {
  let command: CommandHandler = unregistered;
  files({
    registerCommand(_name: string, options: { handler: CommandHandler }) {
      command = options.handler;
    },
    registerShortcut() {},
    async exec() {
      return { code: 1, stdout: "", stderr: "boom", killed: false };
    },
  } as unknown as ExtensionAPI);
  const notices: [string, string][] = [];
  await command("", {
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
  let command: CommandHandler = unregistered;
  files({
    registerCommand(_name: string, options: { handler: CommandHandler }) {
      command = options.handler;
    },
    registerShortcut() {},
    async exec(_tool: string, args: string[]) {
      const stdout = gitOutput(args[0], directory, listed.map((file) => `${file}\0`).join(""));
      return { code: 0, stdout, stderr: "", killed: false };
    },
  } as unknown as ExtensionAPI);
  const notices: [string, string][] = [];
  let editor = draft;
  await command("", {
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
            { fg: (_: string, text: string) => text, bold: (t: string) => t },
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
