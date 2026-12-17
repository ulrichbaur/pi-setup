import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";

import { type PickerFile, showFilePicker } from "../../../extensions/files/picker.ts";

const files: PickerFile[] = ["alpha.ts", "beta.ts", "gamma.ts"].map((name) => ({
  canonicalPath: `/project/${name}`,
  displayPath: name,
}));
const bindings: Record<string, string[]> = {
  "tui.select.up": ["\u001B[A"],
  "tui.select.down": ["\u001B[B"],
  "tui.select.pageUp": ["\u001B[5~"],
  "tui.select.pageDown": ["\u001B[6~"],
  "tui.select.confirm": ["\r"],
  "tui.select.cancel": ["\u001B"],
  "tui.input.tab": ["\t"],
};

type PickerComponent = {
  focused: boolean;
  render: (width: number) => string[];
  handleInput: (data: string) => void;
  invalidate: () => void;
};
type PickerFactory = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (value: PickerFile[] | null) => void,
) => PickerComponent;

async function pick(
  drive: (component: PickerComponent, isDone: () => boolean) => void,
  inventory = files,
): Promise<PickerFile[] | null> {
  let completed = false;
  return showFilePicker(
    {
      ui: {
        getEditorText() {
          assert.fail("picker must not read draft");
        },
        setEditorText() {
          assert.fail("picker must not mutate draft");
        },
        custom: (build: PickerFactory) =>
          new Promise((resolve) => {
            const component = build(
              { requestRender() {} },
              {
                fg: (_: string, value: string) => value,
                bold: (value: string) => value,
              },
              {
                matches: (data: string, action: string) =>
                  bindings[action]?.includes(data) ?? false,
              },
              (value: PickerFile[] | null) => {
                completed = true;
                resolve(value);
              },
            );
            drive(component, () => completed);
          }),
      },
    } as unknown as ExtensionContext,
    inventory,
  );
}

const SCREEN_WIDTH = 120;
const NARROW_WIDTH = 28;

const screen = (component: PickerComponent) => component.render(SCREEN_WIDTH).join("\n");

test("toggles multiple checkboxes without closing and preserves hidden selections across filtering", async () => {
  const selected = await pick((component, done) => {
    assert.match(screen(component), /Select files \(0 selected\)/u);
    assert.doesNotMatch(screen(component), /\[x\]/u);
    component.handleInput("\t");
    assert.equal(done(), false);
    assert.match(screen(component), /\[x\] alpha.ts/u);
    component.handleInput("\t");
    assert.match(screen(component), /0 selected/u);
    component.handleInput("\t");
    const query = "beta";
    for (const char of query) {
      component.handleInput(char);
    }
    assert.doesNotMatch(screen(component), /alpha.ts/u);
    assert.match(screen(component), /1 selected/u);
    component.handleInput("\t");
    assert.match(screen(component), /2 selected/u);
    assert.match(screen(component), /\[x\] beta.ts/u);
    for (let i = 0; i < query.length; i += 1) {
      component.handleInput("\u007F");
    }
    assert.match(screen(component), /\[x\] alpha.ts/u);
    assert.match(screen(component), /\[x\] beta.ts/u);
    component.handleInput("\r");
  });
  assert.deepEqual(selected, files.slice(0, 2));
});

test("Enter without toggles adds the highlighted file", async () => {
  const result = await pick((component) => {
    assert.match(screen(component), /0 selected/u);
    component.handleInput("\u001B[B");
    component.handleInput("\r");
  });
  assert.deepEqual(result, [files[1]]);
});

test("Space edits the query, empty results keep checked files, and cancel returns no selection", async () => {
  assert.equal(
    await pick((component) => {
      component.handleInput("\t");
      for (const char of "no match") {
        component.handleInput(char);
      }
      assert.match(screen(component), /no match/u);
      assert.match(screen(component), /No matching files/u);
      assert.match(screen(component), /1 selected/u);
      component.handleInput("\u001B");
    }),
    null,
  );
  const selected = await pick((component) => {
    component.handleInput("\t");
    component.handleInput("zzzz");
    component.handleInput("\r");
  });
  assert.deepEqual(selected, [files[0]]);
});

test("Enter on an empty unselected result stays open, query cursor movement preserves highlight", async () => {
  const result = await pick((component, done) => {
    const query = "zzzz";
    component.handleInput(query);
    component.handleInput("\r");
    assert.equal(done(), false);
    for (let i = 0; i < query.length; i += 1) {
      component.handleInput("\u007F");
    }
    component.handleInput("\u001B[B");
    component.handleInput("\u001B[D");
    component.handleInput("\r");
  });
  assert.deepEqual(result, [files[1]]);
});

test("paging scrolls the list and focus propagates to the search input at narrow widths", async () => {
  const inventory = Array.from({ length: 30 }, (_, index) => ({
    canonicalPath: `/project/file-${index}`,
    displayPath: `file-${index}`,
  }));
  const result = await pick((component) => {
    component.focused = true;
    assert.ok(screen(component).includes(CURSOR_MARKER));
    component.handleInput("\u001B[6~");
    assert.match(screen(component), /→ \[ \] file-12/u);
    component.handleInput("\t");
    assert.match(screen(component), /1 selected/u);
    for (const line of component.render(NARROW_WIDTH)) {
      assert.ok(visibleWidth(line) <= NARROW_WIDTH);
    }
    component.handleInput("\u001B[5~");
    assert.match(screen(component), /→ \[ \] file-0/u);
    component.handleInput("\r");
  }, inventory);
  assert.deepEqual(result, [inventory.find((file) => file.displayPath === "file-12")]);
});

test("Up on the first file wraps to the last, and Down back to the first", async () => {
  const result = await pick((component) => {
    component.handleInput("\u001B[A");
    assert.match(screen(component), /→ \[ \] gamma\.ts/u);
    component.handleInput("\u001B[B");
    assert.match(screen(component), /→ \[ \] alpha\.ts/u);
    component.handleInput("\r");
  });
  assert.deepEqual(result, [files[0]]);
});
