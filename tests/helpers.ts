import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  createEventBus,
  type ExtensionAPI,
  type RegisteredCommand,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 25;

export async function withTempDir<T>(
  prefix: string,
  fn: (directory: string) => T | Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Places an empty Pi package where `pi install npm:<name>` puts it
 * below the agent directory, and returns its directory.
 */
export function installFakePiPackage(agentDir: string, name: string): string {
  const directory = join(agentDir, "npm", "node_modules", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name, pi: { extensions: ["./index.js"] } }),
  );
  writeFileSync(join(directory, "index.js"), "export default () => {};\n");
  return directory;
}

/**
 * Calls `check` every `intervalMs` until it returns a truthy value, and returns
 * that value. Throws once `timeoutMs` passes, naming what it waited for.
 */
export async function waitUntil<T>(
  check: () => T | false | null | undefined,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
    describe = () => "a condition",
  }: { timeoutMs?: number; intervalMs?: number; describe?: () => string } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${describe()}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await delay(intervalMs);
  }
}

type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = Omit<RegisteredCommand, "name" | "sourceInfo">;
type Shortcut = Parameters<ExtensionAPI["registerShortcut"]>[1];
type Flag = Parameters<ExtensionAPI["registerFlag"]>[1];
type Renderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];

interface FakePiOptions {
  activeTools?: string[];
  flags?: Record<string, boolean | string>;
  exec?: ExtensionAPI["exec"];
  settings?: ReturnType<ExtensionAPI["getSettings"]>;
  thinkingLevel?: ReturnType<ExtensionAPI["getThinkingLevel"]>;
}

/** What the extension registered and sent, and the active tools it set. */
interface FakePiRecords {
  tools: Map<string, ToolDefinition>;
  commands: Map<string, Command>;
  shortcuts: Map<string, Shortcut>;
  renderers: Map<string, Renderer>;
  flags: Map<string, Flag>;
  handlers: Map<string, Handler[]>;
  sent: Parameters<ExtensionAPI["sendMessage"]>[];
  entries: [customType: string, data: unknown][];
  activeTools: string[];
}

function emptyRecords(activeTools: string[]): FakePiRecords {
  return {
    tools: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    renderers: new Map(),
    flags: new Map(),
    handlers: new Map(),
    sent: [],
    entries: [],
    activeTools,
  };
}

/** The ExtensionAPI members fakePi supports, writing into `records`. */
function supportedMembers(records: FakePiRecords, options: FakePiOptions): Record<string, unknown> {
  const { tools, commands, shortcuts, renderers, flags, handlers, sent, entries } = records;
  return {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerShortcut: (key: string, shortcut: Shortcut) => shortcuts.set(key, shortcut),
    registerFlag: (name: string, flag: Flag) => flags.set(name, flag),
    getFlag: (name: string) => options.flags?.[name],
    registerMessageRenderer: (customType: string, renderer: Renderer) =>
      renderers.set(customType, renderer),
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () =>
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((other) => other !== handler),
        );
    },
    events: createEventBus(),
    getActiveTools: () => [...records.activeTools],
    setActiveTools(names: string[]) {
      records.activeTools = [...names];
    },
    sendMessage: (...args: Parameters<ExtensionAPI["sendMessage"]>) => sent.push(args),
    appendEntry: (customType: string, data: unknown) => entries.push([customType, data]),
    getSettings: () => options.settings ?? {},
    getThinkingLevel: () => options.thinkingLevel ?? "off",
    ...(options.exec && { exec: options.exec }),
  };
}

/** An ExtensionAPI that serves `members` and throws for any other member. */
function guardedApi(members: Record<string, unknown>): ExtensionAPI {
  return new Proxy(members, {
    get(target, property) {
      // Symbols and `then` are probed by Node and promises, not by extensions.
      if (typeof property === "symbol" || property === "then") {
        return undefined;
      }
      if (!(property in target)) {
        throw new Error(`fakePi does not support pi.${property}`);
      }
      return target[property];
    },
  }) as unknown as ExtensionAPI;
}

/** The members that inspect and call the recorded handlers, commands, and tools. */
function dispatchers({ handlers, commands, tools }: FakePiRecords) {
  return {
    /** The events that have at least one handler. */
    subscribed: () => [...handlers].filter(([, list]) => list.length > 0).map(([event]) => event),
    /**
     * Calls the handlers of `event` in registration order, awaiting each, as
     * Pi does ("Handlers run in extension load order, then registration
     * order", extensions.md). Unlike Pi, a handler that throws stops the
     * dispatch, so the test sees the error. Returns the handlers' results.
     */
    async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
      const results: unknown[] = [];
      for (const handler of handlers.get(event) ?? []) {
        // oxlint-disable-next-line no-await-in-loop -- Pi awaits each handler before the next.
        results.push(await handler(payload, ctx));
      }
      return results;
    },
    runCommand(name: string, args: string, ctx: unknown) {
      const command = commands.get(name) ?? assert.fail(`no command ${name}`);
      return command.handler(args, ctx as never);
    },
    executeTool(name: string, params: unknown, ctx: unknown, signal?: AbortSignal) {
      const tool = tools.get(name) ?? assert.fail(`no tool ${name}`);
      return tool.execute("call", params as never, signal, undefined, ctx as never);
    },
  };
}

/**
 * A stand-in for the ExtensionAPI an extension registers with. It records the
 * registrations, calls them the way Pi does, and records what the extension
 * sends. It supports only the members tests use; any other member throws.
 */
export function fakePi(options: FakePiOptions = {}) {
  const records = emptyRecords(options.activeTools ?? []);
  const { tools, commands, shortcuts, renderers, flags, sent, entries } = records;
  return {
    api: guardedApi(supportedMembers(records, options)),
    tools,
    commands,
    shortcuts,
    renderers,
    flags,
    sent,
    entries,
    activeTools: () => [...records.activeTools],
    ...dispatchers(records),
  };
}
