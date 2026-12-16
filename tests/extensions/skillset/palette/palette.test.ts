import assert from "node:assert/strict";
import { test } from "node:test";
import skillPalette from "../../../../extensions/skillset/palette/palette.ts";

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
    skills = [
      skill("zeta", "database migration"),
      skill("alpha", "frontend deployment"),
    ],
  } = {},
) {
  let handler: any;
  let editor = "draft";
  let rendered = "";
  const notices: Array<[string, string]> = [];
  skillPalette({
    registerCommand(_name: string, command: any) {
      handler = command.handler;
    },
    on() {
      assert.fail("palette must not register background hooks");
    },
  } as any);
  await handler("", {
    mode,
    getSystemPromptOptions: () => ({ skills }),
    ui: {
      notify: (message: string, level: string) =>
        notices.push([message, level]),
      setEditorText(text: string) {
        editor = text;
      },
      custom: (build: any) =>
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
                (binding === "tui.select.cancel" && data === "\x1b"),
            },
            done,
          );
          for (const character of query) component.handleInput(character);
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
  assert.doesNotMatch(rendered, /alpha/);
});

test("Esc closes the picker and leaves the draft alone", async () => {
  const { editor, notices } = await open("", { finish: "\x1b" });
  assert.equal(editor, "draft");
  assert.deepEqual(notices, []);
});

test("outside the terminal UI, or without skills, the picker does not open", async () => {
  assert.deepEqual((await open("", { mode: "rpc" })).notices, [
    ["The skill palette requires TUI mode", "error"],
  ]);
  assert.deepEqual((await open("", { skills: [] })).notices, [
    ["No skills are loaded", "warning"],
  ]);
});
