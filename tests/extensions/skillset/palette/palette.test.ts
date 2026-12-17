import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import skillPalette from "../../../../extensions/skillset/palette/palette.ts";

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

function unregistered(): never {
  assert.fail("the command was not registered");
}
type PaletteFactory = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (value: unknown) => void,
) => { render: (width: number) => string[]; handleInput: (data: string) => void };

function skill(name: string, description = name) {
  return { name, description, filePath: `/missing/${name}/SKILL.md` };
}

/**
 * Opens the palette, types `query`, and presses `finish`. Notices are
 * collected; with `mode` other than "tui" or no `skills`, no menu opens.
 */
async function open(
  query: string,
  {
    finish = "\r",
    mode = "tui",
    skills = [skill("zeta", "database migration"), skill("alpha", "frontend deployment")],
  } = {},
) {
  let handler: CommandHandler = unregistered;
  let editor = "draft";
  let rendered = "";
  const notices: [string, string][] = [];
  skillPalette({
    registerCommand(_name: string, command: { handler: CommandHandler }) {
      ({ handler } = command);
    },
    on() {
      assert.fail("palette must not register background hooks");
    },
  } as unknown as ExtensionAPI);
  await handler("", {
    mode,
    getSystemPromptOptions: () => ({ skills }),
    ui: {
      notify: (message: string, level: string) => notices.push([message, level]),
      setEditorText(text: string) {
        editor = text;
      },
      custom: (build: PaletteFactory) =>
        new Promise((done) => {
          const component = build(
            { requestRender() {} },
            {
              fg: (_: string, text: string) => text,
              bold: (text: string) => text,
            },
            {
              matches: (data: string, binding: string) =>
                (binding === "tui.select.confirm" && data === "\r") ||
                (binding === "tui.select.cancel" && data === "\u001B"),
            },
            done,
          );
          for (const character of query) {
            component.handleInput(character);
          }
          rendered = component.render(100).join("\n");
          component.handleInput(finish);
        }),
    },
  });
  return { editor, rendered, notices };
}

test("picker uses alphabetical loaded skills and prefills native invocation without background hooks", async () => {
  const { editor, rendered, notices } = await open("");
  assert.deepEqual(notices, []);
  assert.equal(editor, "/skill:alpha ");
  assert.ok(rendered.indexOf("alpha") < rendered.indexOf("zeta"));
});

test("picker searches descriptions", async () => {
  const { editor, rendered, notices } = await open("database");
  assert.deepEqual(notices, []);
  assert.equal(editor, "/skill:zeta ");
  assert.doesNotMatch(rendered, /alpha/u);
});

test("Esc closes the picker and leaves the draft alone", async () => {
  const { editor, notices } = await open("", { finish: "\u001B" });
  assert.equal(editor, "draft");
  assert.deepEqual(notices, []);
});

test("outside the terminal UI, or without skills, the picker does not open", async () => {
  const outside = await open("", { mode: "rpc" });
  assert.deepEqual(outside.notices, [["The skill palette requires TUI mode", "error"]]);
  const noSkills = await open("", { skills: [] });
  assert.deepEqual(noSkills.notices, [["No skills are loaded", "warning"]]);
});
