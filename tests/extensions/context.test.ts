import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

import contextExtension, {
  type ContextBreakdown,
  computeContextBreakdown,
  renderContextOverlay,
} from "../../extensions/context.ts";

const CONTEXT_WINDOW_TOKENS = 10_000;
const ASSISTANT_CACHE_READ_TOKENS = 40;
const ASSISTANT_CACHE_WRITE_TOKENS = 20;
const ASSISTANT_COST = 0.0033;
const OVERLAY_WIDTH = 80;
const NARROW_OVERLAY_WIDTH = 60;
const SHORT_MESSAGE_CHARS = 400;

function entry(type: SessionEntry["type"], value: object): SessionEntry {
  return {
    type,
    id: `${type}-id`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00Z",
    ...value,
  } as SessionEntry;
}

function assistantMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Consider the request" },
      { type: "text", text: "Here is the answer" },
      { type: "toolCall", id: "call-1", name: "read", arguments: {} },
    ],
    usage: {
      input: 100,
      output: 50,
      cacheRead: ASSISTANT_CACHE_READ_TOKENS,
      cacheWrite: ASSISTANT_CACHE_WRITE_TOKENS,
      totalTokens: 150,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0.0001,
        cacheWrite: 0.0002,
        total: ASSISTANT_COST,
      },
    },
  } as AssistantMessage;
}

const theme = {
  fg(_color: string, text: string) {
    return text;
  },
  bg(_color: string, text: string) {
    return text;
  },
  bold(text: string) {
    return text;
  },
  italic(text: string) {
    return text;
  },
  strikethrough(text: string) {
    return text;
  },
} as unknown as Theme;

test("computeContextBreakdown categorizes active context and session stats", () => {
  const reportedTokens = 8500;
  const branchMessages = 5;
  const costTolerance = 1e-12;
  const assistant = entry("message", { message: assistantMessage() });
  const compacted = entry("message", {
    message: {
      role: "toolResult",
      toolCallId: "call-0",
      toolName: "grep",
      content: [{ type: "text", text: "old match" }],
      isError: false,
      timestamp: 0,
    },
  });
  const contextEntries: SessionEntry[] = [
    entry("message", {
      message: { role: "user", content: "Explain this code", timestamp: 0 },
    }),
    assistant,
    entry("message", {
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "const value = 1;" }],
        isError: false,
        timestamp: 0,
      },
    }),
    entry("compaction", {
      summary: "Earlier work was compacted",
      firstKeptEntryId: "message-id",
      tokensBefore: 500,
    }),
    entry("custom_message", {
      customType: "test",
      content: "Injected context",
      display: false,
    }),
  ];
  const context = {
    getContextUsage: () => ({
      tokens: reportedTokens,
      contextWindow: CONTEXT_WINDOW_TOKENS,
      percent: 85,
    }),
    getSystemPrompt: () => "System instructions",
    sessionManager: {
      buildContextEntries: () => contextEntries,
      // The branch also holds the turn the compaction summarized.
      getBranch: () => [compacted, assistant, ...contextEntries],
    },
  } as unknown as ExtensionCommandContext;

  const breakdown = computeContextBreakdown(context);
  assert.ok(breakdown);
  assert.equal(breakdown.totalTokens, reportedTokens);
  assert.equal(breakdown.contextWindow, CONTEXT_WINDOW_TOKENS);
  // Session stats count the whole branch; categories only the context.
  // The branch holds the assistant message twice.
  assert.equal(breakdown.turnCount, 2);
  assert.equal(breakdown.messageCount, branchMessages);
  assert.equal(breakdown.cacheRead, 2 * ASSISTANT_CACHE_READ_TOKENS);
  assert.equal(breakdown.cacheWrite, 2 * ASSISTANT_CACHE_WRITE_TOKENS);
  assert.ok(Math.abs(breakdown.totalCost - 2 * ASSISTANT_COST) < costTolerance);
  assert.ok(!breakdown.categories.some((category) => category.key === "tool:grep"));
  assert.equal(
    breakdown.categories.reduce((total, category) => total + category.tokens, 0),
    CONTEXT_WINDOW_TOKENS,
  );
  assert.equal(
    breakdown.categories.find((category) => category.key === "free")?.tokens,
    CONTEXT_WINDOW_TOKENS - reportedTokens,
  );
  for (const key of [
    "system",
    "user",
    "assistant",
    "thinking",
    "tool:read",
    "compaction",
    "custom",
  ]) {
    assert.ok(
      breakdown.categories.some((category) => category.key === key),
      `missing category ${key}`,
    );
  }
});

const shell = (command: string, output: string, excluded: boolean) =>
  entry("message", {
    message: {
      role: "bashExecution",
      command,
      output,
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 0,
      excludeFromContext: excluded,
    },
  });

test("computeContextBreakdown counts `!` shell output but not `!!` output", () => {
  // "git diff\n" plus 39 characters is 48 characters, or 12 tokens.
  const outputChars = 39;
  const shellTokens = 12;
  const excludedOutputChars = 4000;
  const contextEntries = [
    shell("git diff", "x".repeat(outputChars), false),
    shell("cat big.log", "y".repeat(excludedOutputChars), true),
  ];
  const context = {
    // Without a reported token count, the estimate is used unscaled.
    getContextUsage: () => ({
      tokens: null,
      contextWindow: CONTEXT_WINDOW_TOKENS,
      percent: null,
    }),
    getSystemPrompt: () => "",
    sessionManager: {
      buildContextEntries: () => contextEntries,
      getBranch: () => contextEntries,
    },
  } as unknown as ExtensionCommandContext;

  const breakdown = computeContextBreakdown(context);
  assert.deepEqual(
    breakdown?.categories.filter((category) => category.key !== "free"),
    [{ key: "shell", label: "Shell output", tokens: shellTokens, color: "bashMode" }],
  );
});

/** A breakdown of `entries` while Pi reports the given token count. */
function breakdownOf(contextEntries: SessionEntry[], tokens: number | null): ContextBreakdown {
  const breakdown = computeContextBreakdown({
    getContextUsage: () => ({
      tokens,
      contextWindow: CONTEXT_WINDOW_TOKENS,
      percent: tokens === null ? null : (tokens / CONTEXT_WINDOW_TOKENS) * 100,
    }),
    getSystemPrompt: () => "",
    sessionManager: {
      buildContextEntries: () => contextEntries,
      getBranch: () => contextEntries,
    },
  } as unknown as ExtensionCommandContext);
  assert.ok(breakdown);
  return breakdown;
}

test("without a token count from Pi, the overlay uses the estimate and no percent", () => {
  // Right after compaction, Pi knows no token count until the next response.
  const messageChars = 36_000;
  const estimatedTokens = 9000;
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(messageChars), timestamp: 0 },
      }),
    ],
    null,
  );
  assert.equal(breakdown.totalTokens, estimatedTokens);
  assert.equal(
    breakdown.categories.find((category) => category.key === "free")?.tokens,
    CONTEXT_WINDOW_TOKENS - estimatedTokens,
  );
  const text = renderContextOverlay(breakdown, theme, OVERLAY_WIDTH).join("\n");
  assert.match(text, /│ Context Window Usage +│/u);
  assert.doesNotMatch(text, /Consider \/compact/u);
});

test("user images count as Images and tool-result images toward their tool", () => {
  const imageTokens = 1600;
  const image = { type: "image", data: "", mimeType: "image/png" };
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: [image], timestamp: 0 },
      }),
      entry("message", {
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "screenshot",
          content: [image],
          isError: false,
          timestamp: 0,
        },
      }),
    ],
    null,
  );
  assert.deepEqual(
    breakdown.categories
      .filter((category) => category.key !== "free")
      .map(({ key, tokens }) => [key, tokens]),
    [
      ["tool:screenshot", imageTokens],
      ["images", imageTokens],
    ],
  );
});

test("renderContextOverlay fills the width inside its border and suggests fixes", () => {
  const breakdown: ContextBreakdown = {
    categories: [
      {
        key: "system",
        label: "System prompt",
        tokens: 2000,
        color: "mdHeading",
      },
      {
        key: "tool:read",
        label: "Tool: read",
        tokens: 6500,
        color: "syntaxFunction",
      },
      { key: "free", label: "Free", tokens: 1500, color: "dim" },
    ],
    totalTokens: 8500,
    contextWindow: CONTEXT_WINDOW_TOKENS,
    percent: 85,
    cacheRead: 4000,
    cacheWrite: 500,
    totalCost: 0.1234,
    messageCount: 12,
    turnCount: 6,
  };

  // The narrow width fits one legend column, the overlay width two.
  for (const width of [NARROW_OVERLAY_WIDTH, OVERLAY_WIDTH]) {
    const lines = renderContextOverlay(breakdown, theme, width);
    assert.ok(
      lines.every((line) => visibleWidth(line) === width),
      `${width}`,
    );
    assert.match(lines[0], /^╭─+╮$/u);
    assert.match(lines.at(-1) ?? "", /^╰─+╯$/u);
    assert.ok(
      lines.slice(1, -1).every((line) => /^│.*│$/u.test(line)),
      `${width}`,
    );
  }
  const text = renderContextOverlay(breakdown, theme, OVERLAY_WIDTH).join("\n");
  assert.match(text, /Context Window Usage \(85\.0%\)/u);
  assert.match(text, /Consider \/compact/u);
  assert.match(text, /Tool: read uses 65% of context/u);
});

test("/context reports that non-TUI modes cannot show the overlay", async () => {
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  contextExtension({
    registerCommand(
      name: string,
      definition: {
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      },
    ) {
      assert.equal(name, "context");
      command = definition.handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(command);

  const notifications: string[] = [];
  await command("", {
    mode: "print",
    ui: {
      notify(message: string) {
        notifications.push(message);
      },
    },
  } as unknown as ExtensionCommandContext);
  assert.deepEqual(notifications, ["The context overlay requires TUI mode"]);
});

test("/context before any usage tells the user to send a message", async () => {
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  contextExtension({
    registerCommand(_name: string, definition: { handler: NonNullable<typeof command> }) {
      command = definition.handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(command);
  const notices: [string, string][] = [];
  await command("", {
    mode: "tui",
    getContextUsage: () => undefined,
    ui: {
      notify: (message: string, level: string) => notices.push([message, level]),
      custom: () => assert.fail("no overlay without usage"),
    },
  } as unknown as ExtensionCommandContext);
  assert.deepEqual(notices, [
    ["No context usage is available yet. Send a message first.", "warning"],
  ]);
});

test("usage above the context window fills it, with nothing free", () => {
  const overflowTokens = 2000;
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(SHORT_MESSAGE_CHARS), timestamp: 0 },
      }),
    ],
    CONTEXT_WINDOW_TOKENS + overflowTokens,
  );
  assert.equal(breakdown.categories.find((category) => category.key === "free")?.tokens, 0);
  assert.equal(
    breakdown.categories.reduce((total, category) => total + category.tokens, 0),
    CONTEXT_WINDOW_TOKENS,
  );
});

test("usage that nothing explains shows as Other / overhead", () => {
  const unexplainedTokens = 500;
  assert.deepEqual(
    breakdownOf([], unexplainedTokens).categories.map(({ key, label, tokens }) => [
      key,
      label,
      tokens,
    ]),
    [
      ["other", "Other / overhead", unexplainedTokens],
      ["free", "Free", CONTEXT_WINDOW_TOKENS - unexplainedTokens],
    ],
  );
});

test("above 95% usage, the overlay strongly recommends compaction", () => {
  const nearLimitTokens = 9600;
  const belowNearLimitTokens = 9000;
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(SHORT_MESSAGE_CHARS), timestamp: 0 },
      }),
    ],
    nearLimitTokens,
  );
  const text = renderContextOverlay(breakdown, theme, 100).join("\n");
  assert.match(text, /Consider \/compact/u);
  assert.match(text, /Context is near its limit\. Compaction is strongly recommended\./u);
  assert.doesNotMatch(
    renderContextOverlay(breakdownOf([], belowNearLimitTokens), theme, 100).join("\n"),
    /near its limit/u,
  );
});
