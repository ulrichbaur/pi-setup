import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ExtensionContext,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { showStatuslineMenu } from "../../../extensions/pi-statusline/menu.ts";

initTheme("dark");

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const SPACE = " ";

const initial = {
  config: { quotas: { codex: true, opencodeGo: false } },
  configPath: "config.json",
};

/** Each dialog the menu opens receives the next list of keys. */
function pressing(...dialogs: string[][]): ExtensionContext {
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (t: string) => t,
  };
  return {
    ui: {
      custom: (factory: any) =>
        new Promise((resolve) => {
          const keys = dialogs.shift();
          assert.ok(keys, "the menu opened an unexpected dialog");
          const component = factory(
            { requestRender() {} },
            theme,
            undefined,
            resolve,
          );
          for (const key of keys) component.handleInput(key);
        }),
    },
  } as unknown as ExtensionContext;
}

test("toggling the Codex quota and saving returns the changed config", async () => {
  const final = await showStatuslineMenu(
    initial,
    pressing([ENTER], [SPACE, ESC], [DOWN, DOWN, ENTER]),
  );
  assert.deepEqual(final, {
    ...initial,
    config: { quotas: { codex: false, opencodeGo: false } },
  });
});

test("Esc on the top menu discards", async () => {
  assert.equal(await showStatuslineMenu(initial, pressing([ESC])), null);
});
