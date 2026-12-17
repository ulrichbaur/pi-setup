import assert from "node:assert/strict";
import { test } from "node:test";

import { type ExtensionContext, initTheme } from "@earendil-works/pi-coding-agent";

import { showStatuslineMenu } from "../../../extensions/pi-statusline/menu.ts";

initTheme("dark");

const ENTER = "\r";
const ESC = "\u001B";
const DOWN = "\u001B[B";
const SPACE = " ";

type MenuFactory = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (value: unknown) => void,
) => { handleInput: (data: string) => void };

const initial = { quotas: { codex: true, opencodeGo: false } };

/** Each dialog the menu opens receives the next list of keys. */
function pressing(...dialogs: string[][]): ExtensionContext {
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (t: string) => t,
  };
  return {
    ui: {
      custom: (factory: MenuFactory) =>
        new Promise((resolve) => {
          const keys = dialogs.shift();
          assert.ok(keys, "the menu opened an unexpected dialog");
          const component = factory({ requestRender() {} }, theme, undefined, resolve);
          for (const key of keys) {
            component.handleInput(key);
          }
        }),
    },
  } as unknown as ExtensionContext;
}

test("toggling the Codex quota and saving returns the changed config", async () => {
  const final = await showStatuslineMenu(initial, pressing([ENTER], [SPACE, ESC], [DOWN, ENTER]));
  assert.deepEqual(final, { quotas: { codex: false, opencodeGo: false } });
});

test("Esc on the top menu discards", async () => {
  assert.equal(await showStatuslineMenu(initial, pressing([ESC])), null);
});
