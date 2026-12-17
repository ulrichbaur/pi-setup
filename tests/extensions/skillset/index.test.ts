import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import skillset from "../../../extensions/skillset/index.ts";
import { fakePi } from "../../helpers.ts";

/** Wraps `api` so that `overrides` replace some of its members. */
function withMembers(api: ExtensionAPI, overrides: Record<string, unknown>): ExtensionAPI {
  return new Proxy(api, {
    get: (target, property) =>
      typeof property === "string" && Object.hasOwn(overrides, property)
        ? overrides[property]
        : Reflect.get(target, property),
  });
}

test("the combined extension registers the palette and usage features", () => {
  const pi = fakePi();
  skillset(pi.api);
  assert.deepEqual([...pi.commands.keys()], ["skill", "usage"]);
  assert.deepEqual(pi.subscribed(), []);
});

test("registration failures are shown when the session starts", async () => {
  const pi = fakePi();
  const diagnostics: string[] = [];
  const originalConsoleError = console.error;
  console.error = (message: string) => diagnostics.push(message);

  try {
    skillset(
      withMembers(pi.api, {
        registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) {
          if (name === "skill") {
            throw new Error("palette unavailable");
          }
          pi.api.registerCommand(name, options);
        },
      }),
    );
  } finally {
    console.error = originalConsoleError;
  }

  const notifications: { message: string; level: string }[] = [];
  await pi.emit(
    "session_start",
    {},
    {
      ui: {
        notify(message: string, level: string) {
          notifications.push({ message, level });
        },
      },
    },
  );

  assert.deepEqual([...pi.commands.keys()], ["usage"]);
  assert.deepEqual(diagnostics, ["Skillset palette registration failed: palette unavailable"]);
  assert.deepEqual(notifications, [
    {
      message: "Skillset palette registration failed: palette unavailable",
      level: "error",
    },
  ]);
});
