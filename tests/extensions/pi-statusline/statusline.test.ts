import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { QuotaAdapter, QuotaStatus } from "../../../extensions/pi-statusline/quota/types.ts";
import {
  createStatuslineRuntime,
  createStatusSnapshot,
} from "../../../extensions/pi-statusline/statusline.ts";

const TICK_MS = 30_000;
const FOOTER_WIDTH = 200;

const quota = (overrides: Partial<QuotaStatus> = {}): QuotaStatus => ({
  windows: [{ label: "5h", percentRemaining: 75, precision: 0 }],
  ...overrides,
});

const assistant = (cost: number, input: number, cacheRead: number, cacheWrite = 0) => ({
  type: "message",
  message: {
    role: "assistant",
    usage: { cost: { total: cost }, input, cacheRead, cacheWrite },
  },
});

test("snapshot derives context, token totals, cost, and latest cache-hit rate", () => {
  const firstCost = 0.1;
  const firstInput = 80;
  const firstCacheRead = 20;
  const latestCost = 0.2;
  const latestInput = 25;
  const latestCacheRead = 75;
  const ctx = {
    model: { provider: "codex", id: "gpt", contextWindow: 200_000 },
    getContextUsage: () => ({
      tokens: 10_000,
      contextWindow: 200_000,
      percent: 5,
    }),
    sessionManager: {
      getBranch: () => [
        assistant(firstCost, firstInput, firstCacheRead),
        { type: "message", message: { role: "user" } },
        assistant(latestCost, latestInput, latestCacheRead),
      ],
    },
  } as unknown as ExtensionContext;

  const snapshot = createStatusSnapshot(
    { getThinkingLevel: () => "high" } as Pick<ExtensionAPI, "getThinkingLevel">,
    ctx,
  );
  assert.deepEqual(snapshot.context, { tokens: 10_000, maxTokens: 200_000 });
  assert.equal(snapshot.inputTokens, firstInput + latestInput);
  assert.equal(snapshot.outputTokens, 0);
  const expectedCost = 0.3;
  assert.ok(Math.abs((snapshot.sessionCost ?? 0) - expectedCost) < Number.EPSILON);
  assert.equal(snapshot.cacheHitRate, (latestCacheRead / (latestInput + latestCacheRead)) * 100);
});

test("statusline installs one footer, rerenders, and restores it on shutdown", async () => {
  const footerCalls: unknown[] = [];
  let renders = 0;
  const ui = {
    setFooter(value: unknown) {
      footerCalls.push(value);
    },
  };
  const ctx = makeContext("tui", ui);
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, []);

  await runtime.update(ctx);
  await runtime.update(ctx);
  assert.equal(footerCalls.length, 1);

  const factory = footerCalls[0] as (
    tui: unknown,
    theme: unknown,
    data: unknown,
  ) => { render: (width: number) => string[] };
  const component = factory(
    { requestRender: () => renders++ },
    { fg: (_color: string, text: string) => text },
    {
      getGitBranch: () => "main",
      onBranchChange: () => () => {},
      getExtensionStatuses: () =>
        new Map([
          ["subagents", "Subagents: 1 running"],
          ["empty", "  "],
          ["background-tasks", "Tasks: 1 running"],
        ]),
    },
  );
  assert.match(component.render(100)[0], /pi-temp-extensions \(main\)/u);
  assert.equal(component.render(100).at(-1)?.trim(), "Tasks: 1 running │ Subagents: 1 running");

  await runtime.update(ctx);
  assert.equal(renders, 1);
  runtime.dispose(ctx);
  assert.equal(footerCalls.at(-1), undefined);
});

test("statusline installs its footer before quota I/O completes", async () => {
  const footerCalls: unknown[] = [];
  let resolveQuota!: (status: QuotaStatus) => void;
  const pendingQuota = new Promise<QuotaStatus>((resolve) => {
    resolveQuota = resolve;
  });
  const adapter: QuotaAdapter = {
    provider: "codex",
    getQuota: () => pendingQuota,
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);

  const update = runtime.update(
    makeContext("tui", { setFooter: (value) => footerCalls.push(value) }),
  );
  assert.equal(footerCalls.length, 1);

  resolveQuota(quota());
  await update;
});

test("statusline is inert outside TUI mode", async () => {
  let footerCalls = 0;
  let quotaCalls = 0;
  const adapter: QuotaAdapter = {
    provider: "codex",
    async getQuota() {
      quotaCalls++;
      return quota();
    },
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);
  await runtime.update(makeContext("rpc", { setFooter: () => footerCalls++ }));
  assert.equal(footerCalls, 0);
  assert.equal(quotaCalls, 0);
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("statusline redraws while idle and refreshes once a window resets", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  // Each reading's window resets halfway between two ticks.
  const resetAfterMs = TICK_MS + TICK_MS / 2;
  const footerCalls: unknown[] = [];
  let renders = 0;
  let calls = 0;
  const adapter: QuotaAdapter = {
    provider: "codex",
    async getQuota() {
      calls++;
      return quota({
        windows: [
          {
            label: "5h",
            percentRemaining: 75,
            resetsAt: new Date(Date.now() + resetAfterMs),
          },
        ],
      });
    },
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);
  const ctx = makeContext("tui", {
    setFooter: (value) => footerCalls.push(value),
  });
  await runtime.update(ctx);
  const factory = footerCalls[0] as (tui: unknown, theme: unknown, data: unknown) => unknown;
  factory(
    { requestRender: () => renders++ },
    { fg: (_color: string, text: string) => text },
    { getGitBranch: () => null, getExtensionStatuses: () => new Map() },
  );

  // 30 s: the reset at 45 s has not passed, so the tick only redraws.
  t.mock.timers.tick(TICK_MS);
  await flush();
  assert.equal(renders, 1);
  assert.equal(calls, 1);

  // 60 s: the reset has passed, so the tick refreshes once.
  t.mock.timers.tick(TICK_MS);
  await flush();
  assert.equal(calls, 2);

  // 90 s: the refreshed window resets at 105 s, so no further refresh.
  t.mock.timers.tick(TICK_MS);
  await flush();
  assert.equal(calls, 2);

  runtime.dispose(ctx);
  const rendersAfterDispose = renders;
  t.mock.timers.tick(2 * TICK_MS);
  assert.equal(renders, rendersAfterDispose);
});

test("cancelling a turn does not cancel quota requests; shutdown does", async () => {
  const turn = new AbortController();
  let received: AbortSignal | undefined;
  const adapter: QuotaAdapter = {
    provider: "codex",
    async getQuota({ signal }) {
      received = signal;
      return quota();
    },
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);
  const ctx = {
    ...makeContext("tui", { setFooter: () => {} }),
    signal: turn.signal,
  } as ExtensionContext;
  await runtime.update(ctx);

  turn.abort();
  assert.equal(received?.aborted, false);
  runtime.dispose(ctx);
  assert.equal(received?.aborted, true);
});

test("quota adapters receive the active model's base URL", async () => {
  let received: string | undefined;
  const adapter: QuotaAdapter = {
    provider: "codex",
    async getQuota({ baseUrl }) {
      received = baseUrl;
      return quota();
    },
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);
  const base = makeContext("tui", { setFooter: () => {} });
  const ctx = {
    ...base,
    model: { ...base.model, baseUrl: "https://example.com/v1" },
  } as ExtensionContext;
  await runtime.update(ctx);
  runtime.dispose(ctx);
  assert.equal(received, "https://example.com/v1");
});

/** Renders the installed footer and returns its text. */
function footerText(footerCalls: unknown[]): string {
  const factory = footerCalls[0] as (
    tui: unknown,
    theme: unknown,
    data: unknown,
  ) => { render: (width: number) => string[] };
  return factory(
    { requestRender() {} },
    { fg: (_color: string, text: string) => text },
    {
      getGitBranch: () => undefined,
      onBranchChange: () => () => {},
      getExtensionStatuses: () => new Map(),
    },
  )
    .render(FOOTER_WIDTH)
    .join("\n");
}

function withProvider(ctx: ExtensionContext, provider: string) {
  return { ...ctx, model: { ...ctx.model, provider } } as ExtensionContext;
}

const windowNamed = (label: string) =>
  quota({ windows: [{ label, percentRemaining: 50, precision: 0 }] });

test("Pi's openai-codex provider gets the Codex quota; others get none", async () => {
  const asked: string[] = [];
  const adapter: QuotaAdapter = {
    provider: "codex",
    async getQuota() {
      asked.push("codex");
      return quota();
    },
  };
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    adapter,
  ]);
  const ctx = makeContext("tui", { setFooter: () => {} });
  await runtime.update(withProvider(ctx, "openai-codex"));
  await runtime.update(withProvider(ctx, "anthropic"));
  runtime.dispose(ctx);
  assert.deepEqual(asked, ["codex"]);
});

test("a quota that arrives after a model switch does not replace the new one", async () => {
  let resolveCodex!: (status: QuotaStatus) => void;
  const codex: QuotaAdapter = {
    provider: "codex",
    getQuota: () =>
      new Promise((resolve) => {
        resolveCodex = resolve;
      }),
  };
  const go: QuotaAdapter = {
    provider: "opencode-go",
    getQuota: async () => windowNamed("30d"),
  };
  const footerCalls: unknown[] = [];
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    codex,
    go,
  ]);
  const ctx = makeContext("tui", {
    setFooter: (value) => footerCalls.push(value),
  });
  const slow = runtime.update(withProvider(ctx, "openai-codex"));
  await runtime.update(withProvider(ctx, "opencode-go"));
  resolveCodex(windowNamed("5h"));
  await slow;
  const text = footerText(footerCalls);
  assert.match(text, /30d:/u);
  assert.doesNotMatch(text, /5h:/u);
  runtime.dispose(ctx);
});

test("switching back shows a provider's last quota until a new one arrives", async () => {
  let codexReply: Promise<QuotaStatus | undefined> = Promise.resolve(windowNamed("5h"));
  const codex: QuotaAdapter = { provider: "codex", getQuota: () => codexReply };
  const go: QuotaAdapter = {
    provider: "opencode-go",
    getQuota: async () => windowNamed("30d"),
  };
  const footerCalls: unknown[] = [];
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, [
    codex,
    go,
  ]);
  const ctx = makeContext("tui", {
    setFooter: (value) => footerCalls.push(value),
  });
  await runtime.update(withProvider(ctx, "openai-codex"));
  await runtime.update(withProvider(ctx, "opencode-go"));
  assert.match(footerText(footerCalls), /30d:/u);

  let answer!: (status: QuotaStatus | undefined) => void;
  codexReply = new Promise((resolve) => {
    answer = resolve;
  });
  const back = runtime.update(withProvider(ctx, "openai-codex"));
  assert.match(footerText(footerCalls), /5h:/u);
  // A refresh with no reading keeps the last one.
  answer(undefined);
  await back;
  assert.match(footerText(footerCalls), /5h:/u);
  runtime.dispose(ctx);
});

function makeContext(
  mode: "tui" | "rpc",
  ui: { setFooter: (value: unknown) => void },
): ExtensionContext {
  return {
    mode,
    hasUI: true,
    ui,
    cwd: "/home/ub/pi-temp-extensions",
    model: { provider: "codex", id: "gpt", contextWindow: 100_000 },
    getContextUsage: () => undefined,
    sessionManager: { getBranch: () => [], getSessionName: () => undefined },
  } as unknown as ExtensionContext;
}

test("a reported subagent cost survives later updates and redraws", async () => {
  const footerCalls: unknown[] = [];
  let renders = 0;
  const ctx = makeContext("tui", {
    setFooter: (value: unknown) => footerCalls.push(value),
  });
  const runtime = createStatuslineRuntime({ getThinkingLevel: () => "off" } as ExtensionAPI, []);
  await runtime.update(ctx);
  const factory = footerCalls[0] as (
    tui: unknown,
    theme: unknown,
    data: unknown,
  ) => { render: (width: number) => string[] };
  const component = factory(
    { requestRender: () => renders++ },
    { fg: (_color: string, text: string) => text },
    {
      getGitBranch: () => "main",
      onBranchChange: () => () => {},
      getExtensionStatuses: () => new Map(),
    },
  );

  const subagentCost = 0.045;
  runtime.setSubagentCost(subagentCost);
  assert.equal(renders, 1);
  assert.match(component.render(100)[1], /sub \$0\.045/u);
  await runtime.update(ctx);
  assert.match(component.render(100)[1], /sub \$0\.045/u);
  runtime.dispose(ctx);
});
