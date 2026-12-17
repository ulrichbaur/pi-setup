import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import skillset from "../../../extensions/skillset/index.ts";

test("the combined extension registers the palette and usage features", () => {
  const commands: string[] = [];
  const events: string[] = [];

  skillset({
    registerCommand(name: string) {
      commands.push(name);
    },
    on(name: string) {
      events.push(name);
    },
  } as unknown as ExtensionAPI);

  assert.deepEqual(commands, ["skill", "usage"]);
  assert.deepEqual(events, []);
});

test("registration failures are shown when the session starts", async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const commands: string[] = [];
  const handlers = new Map<string, Handler[]>();
  const diagnostics: string[] = [];
  const originalConsoleError = console.error;
  console.error = (message: string) => diagnostics.push(message);

  try {
    skillset({
      registerCommand(name: string) {
        if (name === "skill") {
          throw new Error("palette unavailable");
        }
        commands.push(name);
      },
      on(name: string, handler: Handler) {
        const registered = handlers.get(name) ?? [];
        registered.push(handler);
        handlers.set(name, registered);
      },
    } as unknown as ExtensionAPI);
  } finally {
    console.error = originalConsoleError;
  }

  const notifications: { message: string; level: string }[] = [];
  for (const handler of handlers.get("session_start") ?? []) {
    // oxlint-disable-next-line no-await-in-loop -- Pi runs handlers in registration order.
    await handler(
      {},
      {
        ui: {
          notify(message: string, level: string) {
            notifications.push({ message, level });
          },
        },
      },
    );
  }

  assert.deepEqual(commands, ["usage"]);
  assert.deepEqual(diagnostics, ["Skillset palette registration failed: palette unavailable"]);
  assert.deepEqual(notifications, [
    {
      message: "Skillset palette registration failed: palette unavailable",
      level: "error",
    },
  ]);
});
