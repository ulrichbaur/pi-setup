import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import type {
  ExtensionAPI,
  ExtensionUIContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type { AskForm } from "../../../extensions/ask-user/form/component.ts";
import askUser, { BLOCKED_TEXT, NO_TUI_TEXT } from "../../../extensions/ask-user/index.ts";
import { CANCELLED_TEXT, type Details } from "../../../extensions/ask-user/result.ts";
import { fakeTui, KEYS, plainTheme, QUESTIONS } from "./fakes.ts";

const DEFAULT_PARAMS = { questions: QUESTIONS };

type RunResult = {
  content: { type: "text"; text: string }[];
  details: Details;
  isError?: boolean;
  terminate?: boolean;
};
type CustomFactory = Parameters<ExtensionUIContext["custom"]>[0];
type Handler = (event: unknown, ctx: unknown) => unknown;

function load() {
  let tool: ToolDefinition<TSchema, Details> | undefined;
  const handlers = new Map<string, Handler>();
  let active = ["read", "ask_user", "bash"];
  askUser({
    registerTool(definition: ToolDefinition<TSchema, Details>) {
      tool = definition;
    },
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
    getActiveTools: () => active,
    setActiveTools(names: string[]) {
      active = names;
    },
  } as unknown as ExtensionAPI);

  let forms = 0;
  // Each opened form receives these keys, then the test sees the result.
  let script: string[] = [KEYS.space, KEYS.tab, KEYS.tab, KEYS.enter];
  const ctx = (mode = "tui") => ({
    mode,
    cwd: process.cwd(),
    ui: {
      custom: (factory: CustomFactory) =>
        new Promise((resolve) => {
          forms++;
          const form = factory(fakeTui(), plainTheme as never, {} as never, resolve) as AskForm;
          for (const key of script) {
            form.handleInput(key);
          }
        }),
    },
  });
  const registered = tool ?? assert.fail("ask_user was not registered");
  const run = (params: unknown = DEFAULT_PARAMS, mode = "tui", signal?: AbortSignal) =>
    registered.execute(
      "call",
      params as never,
      signal,
      undefined,
      ctx(mode) as never,
    ) as Promise<RunResult>;
  const emit = (name: string, event: unknown, mode = "tui") =>
    handlers.get(name)?.(event, ctx(mode));

  return {
    tool: registered,
    run,
    emit,
    forms: () => forms,
    active: () => active,
    setScript: (keys: string[]) => {
      script = keys;
    },
  };
}

let written: string[] = [];
const originalWrite = process.stdout.write;
beforeEach(() => {
  written = [];
  process.stdout.write = ((chunk: string) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
});
afterEach(() => {
  process.stdout.write = originalWrite;
});

test("the tool is offered only to the model", () => {
  const { tool } = load();
  assert.equal(tool.name, "ask_user");
  assert.equal(tool.exposure, "model-only");
});

test("a submitted form returns the answers and rings the bell", async () => {
  const { run } = load();
  const result = await run();
  assert.equal(result.isError, undefined);
  assert.equal(result.terminate, undefined);
  assert.match(result.content[0].text, /^1\. Storage: .*\n {3}Selected: Memory/u);
  assert.equal(result.details.cancelled, false);
  assert.deepEqual(written, ["\u0007"]);
});

test("a cancelled form ends the turn", async () => {
  const { run, setScript } = load();
  setScript([KEYS.escape]);
  const result = await run();
  assert.equal(result.content[0].text, CANCELLED_TEXT);
  assert.equal(result.terminate, true);
  assert.deepEqual(result.details, { cancelled: true, answers: [] });
});

test("an aborted turn closes the form as cancelled", async () => {
  const { run, setScript } = load();
  setScript([]);
  const controller = new AbortController();
  const pending = run({ questions: QUESTIONS }, "tui", controller.signal);
  controller.abort();
  const result = await pending;
  assert.equal(result.content[0].text, CANCELLED_TEXT);
});

test("a second form waits for a message the user wrote", async () => {
  const { run, emit, forms } = load();
  await run();
  const blocked = await run();
  assert.equal(blocked.isError, true);
  assert.equal(blocked.content[0].text, BLOCKED_TEXT);
  assert.equal(forms(), 1);

  emit("input", { source: "extension", text: "notice" });
  const fromExtension = await run();
  assert.equal(fromExtension.isError, true);

  emit("input", { source: "interactive", text: "go on" });
  const fromUser = await run();
  assert.equal(fromUser.isError, undefined);
  assert.equal(forms(), 2);

  const formsBefore = forms();
  emit("input", { source: "rpc", text: "and on" });
  const fromRpc = await run();
  assert.equal(fromRpc.isError, undefined);
  assert.equal(forms(), formsBefore + 1);
});

test("a cancelled form also uses up the message", async () => {
  const { run, setScript } = load();
  setScript([KEYS.escape]);
  await run();
  const second = await run();
  assert.equal(second.content[0].text, BLOCKED_TEXT);
});

test("invalid params show no form and keep the limit free", async () => {
  const { run, forms } = load();
  const duplicate = {
    questions: [QUESTIONS[0], { ...QUESTIONS[1], header: "Storage" }],
  };
  const result = await run(duplicate);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^No form shown\. Two questions use the header "Storage"/u);
  assert.equal(forms(), 0);
  const valid = await run();
  assert.equal(valid.isError, undefined);
});

test("outside the terminal the tool is hidden and refuses to run", async () => {
  const { run, emit, active, forms } = load();
  emit("session_start", { reason: "startup" }, "tui");
  assert.deepEqual(active(), ["read", "ask_user", "bash"]);
  emit("session_start", { reason: "startup" }, "rpc");
  assert.deepEqual(active(), ["read", "bash"]);
  const result = await run({ questions: QUESTIONS }, "print");
  assert.equal(result.content[0].text, NO_TUI_TEXT);
  assert.equal(forms(), 0);
});

test("a new session resets the limit", async () => {
  const { run, emit } = load();
  await run();
  emit("session_start", { reason: "resume" });
  const afterResume = await run();
  assert.equal(afterResume.isError, undefined);
});
