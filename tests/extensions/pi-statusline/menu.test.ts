import assert from "node:assert/strict";
import { test } from "node:test";
import { showStatuslineMenu } from "../../../extensions/pi-statusline/menu.ts";

test("showStatuslineMenu returns the working state on save", async () => {
  const initial = {
    config: { quotas: { codex: true, opencodeGo: false } },
    configPath: "config.json",
  };
  const final = await showStatuslineMenu(initial, {
    ui: { custom: async () => ({ kind: "save" }) },
  } as any);
  assert.deepEqual(final, initial);
});
