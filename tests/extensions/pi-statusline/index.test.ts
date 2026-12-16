import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The config path is resolved when the module loads, so the agent directory
// is set before the import.
const agentDir = mkdtempSync(join(tmpdir(), "pi-statusline-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = agentDir;
const configPath = join(agentDir, "pi-statusline.json");
const { default: statusline, createQuotaAdapters } = await import(
  "../../../extensions/pi-statusline/index.ts"
);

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
  assert.deepEqual(
    createQuotaAdapters({ quotas: { codex: false, opencodeGo: false } }),
    [],
  );
});

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Loads the extension against a malformed config file. */
async function loadMalformed() {
  const malformed = '{ "quotas": ';
  writeFileSync(configPath, malformed);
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
      custom: () => assert.fail("the menu must not open"),
    },
    reload: () => assert.fail("nothing was saved, so nothing reloads"),
  };
  return { malformed, handlers, commands, notices, footers, ctx };
}

test("/statusline refuses to open the menu over a malformed config", async () => {
  const { malformed, commands, notices, ctx } = await loadMalformed();
  await commands.statusline!("", ctx);
  assert.equal(notices.length, 1);
  const [text, level] = notices[0]!;
  assert.equal(level, "error");
  assert.ok(
    text.startsWith(`Statusline menu unavailable: ${configPath}: `),
    text,
  );
  assert.equal(readFileSync(configPath, "utf8"), malformed);
});

test("a malformed config at startup reports its path and keeps the footer", async () => {
  const { handlers, notices, footers, ctx } = await loadMalformed();
  await handlers.session_start!({}, ctx);
  assert.equal(notices.length, 1);
  const [text, level] = notices[0]!;
  assert.equal(level, "error");
  assert.ok(
    text.startsWith(
      `Statusline config failed, quotas are off: ${configPath}: `,
    ),
    text,
  );
  assert.equal(footers.length, 1);
  await handlers.session_shutdown!({}, ctx);
});
