import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const READ_ONLY_DIR_MODE = 0o500;
const PRIVATE_DIR_MODE = 0o700;

// The config path is resolved when the module loads, so the agent directory
// is set before the import.
const agentDir = mkdtempSync(join(tmpdir(), "pi-statusline-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agentDir;
const configPath = join(agentDir, "pi-statusline.json");
const { default: statusline, createQuotaAdapters } =
  await import("../../../extensions/pi-statusline/index.ts");

const allQuotas = { quotas: { codex: true, opencodeGo: true } };

test("a missing config turns all quotas off", () => {
  assert.deepEqual(createQuotaAdapters(undefined), []);
});

test("enabled quotas create adapters in order", () => {
  assert.deepEqual(
    createQuotaAdapters(allQuotas).map(({ provider }) => provider),
    ["codex", "opencode-go"],
  );
});

test("disabled quotas create no adapters", () => {
  assert.deepEqual(createQuotaAdapters({ quotas: { codex: false, opencodeGo: false } }), []);
});

type Handler = (event: unknown, ctx: unknown) => unknown;
type MenuFactory = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (value: unknown) => void,
) => { handleInput: (data: string) => void };

function registered(handlers: Record<string, Handler>, name: string): Handler {
  return handlers[name] ?? assert.fail(`${name} was not registered`);
}

const DOWN = "\u001B[B";
const ENTER = "\r";
const plainTheme = {
  fg: (_: string, text: string) => text,
  bold: (t: string) => t,
};

/**
 * Loads the extension with `content` as its config file. With `keys`, the
 * menu opens and receives them; without, opening it fails the test.
 */
async function load(content: string, keys?: string[]) {
  writeFileSync(configPath, content);
  const handlers: Record<string, Handler> = {};
  const commands: Record<string, Handler> = {};
  await statusline({
    on: (event: string, handler: Handler) => {
      handlers[event] = handler;
    },
    events: { on() {} },
    registerCommand: (name: string, options: { handler: Handler }) => {
      commands[name] = options.handler;
    },
    getThinkingLevel: () => "off",
  } as unknown as ExtensionAPI);
  const notices: [string, string][] = [];
  const footers: unknown[] = [];
  let reloads = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: agentDir,
    model: { provider: "codex", id: "gpt", contextWindow: 100_000 },
    getContextUsage: () => undefined,
    sessionManager: { getBranch: () => [], getSessionName: () => undefined },
    ui: {
      notify: (text: string, level: string) => notices.push([text, level]),
      setFooter: (footer: unknown) => footers.push(footer),
      custom: (factory: MenuFactory) => {
        assert.ok(keys, "the menu must not open");
        return new Promise((resolve) => {
          const menu = factory({ requestRender() {} }, plainTheme, undefined, resolve);
          for (const key of keys) {
            menu.handleInput(key);
          }
        });
      },
    },
    reload: async () => {
      reloads += 1;
    },
  };
  return { handlers, commands, notices, footers, ctx, reloads: () => reloads };
}

const malformed = '{ "quotas": ';
const valid = '{ "quotas": { "codex": true, "opencodeGo": false } }\n';

test("/statusline refuses to open the menu over a malformed config", async () => {
  const { commands, notices, ctx, reloads } = await load(malformed);
  await registered(commands, "statusline")("", ctx);
  assert.equal(notices.length, 1);
  const [text, level] = notices[0] ?? assert.fail("no notice");
  assert.equal(level, "error");
  assert.ok(text.startsWith(`Statusline menu unavailable: ${configPath}: `), text);
  assert.equal(readFileSync(configPath, "utf8"), malformed);
  assert.equal(reloads(), 0);
});

test("a malformed config at startup reports its path and keeps the footer", async () => {
  const { handlers, notices, footers, ctx } = await load(malformed);
  await registered(handlers, "session_start")({}, ctx);
  assert.equal(notices.length, 1);
  const [text, level] = notices[0] ?? assert.fail("no notice");
  assert.equal(level, "error");
  assert.ok(text.startsWith(`Statusline config failed, quotas are off: ${configPath}: `), text);
  assert.equal(footers.length, 1);
  await registered(handlers, "session_shutdown")({}, ctx);
});

test("saving from /statusline writes the config, then reloads", async () => {
  const { commands, notices, ctx, reloads } = await load(valid, [DOWN, ENTER]);
  await registered(commands, "statusline")("", ctx);
  assert.deepEqual(notices, [[`Saved statusline configuration to ${configPath}`, "info"]]);
  // The save rewrites the one-line file in its own format.
  assert.equal(
    readFileSync(configPath, "utf8"),
    `${JSON.stringify({ quotas: { codex: true, opencodeGo: false } }, null, 2)}\n`,
  );
  assert.equal(reloads(), 1);
});

test(
  "a failed save from /statusline is reported and nothing reloads",
  {
    // A read-only directory does not stop root, and Windows has no such mode.
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async () => {
    const { commands, notices, ctx, reloads } = await load(valid, [DOWN, ENTER]);
    chmodSync(agentDir, READ_ONLY_DIR_MODE);
    try {
      await registered(commands, "statusline")("", ctx);
    } finally {
      chmodSync(agentDir, PRIVATE_DIR_MODE);
    }
    assert.equal(notices.length, 1);
    const [text, level] = notices[0] ?? assert.fail("no notice");
    assert.equal(level, "error");
    assert.match(text, /^Statusline save error: EACCES/u);
    assert.equal(readFileSync(configPath, "utf8"), valid);
    assert.equal(reloads(), 0);
  },
);
