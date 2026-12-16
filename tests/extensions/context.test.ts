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
      cacheRead: 40,
      cacheWrite: 20,
      totalTokens: 150,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0.0001,
        cacheWrite: 0.0002,
        total: 0.0033,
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
      tokens: 8_500,
      contextWindow: 10_000,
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
  assert.equal(breakdown.totalTokens, 8_500);
  assert.equal(breakdown.contextWindow, 10_000);
  // Session stats count the whole branch; categories only the context.
  assert.equal(breakdown.turnCount, 2);
  assert.equal(breakdown.messageCount, 5);
  assert.equal(breakdown.cacheRead, 80);
  assert.equal(breakdown.cacheWrite, 40);
  assert.ok(Math.abs(breakdown.totalCost - 0.0066) < 1e-12);
  assert.ok(
    !breakdown.categories.some((category) => category.key === "tool:grep"),
  );
  assert.equal(
    breakdown.categories.reduce(
      (total, category) => total + category.tokens,
      0,
    ),
    10_000,
  );
  assert.equal(
    breakdown.categories.find((category) => category.key === "free")?.tokens,
    1_500,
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

test("computeContextBreakdown counts `!` shell output but not `!!` output", () => {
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
  const contextEntries = [
    // "git diff\n" plus 39 characters is 48 characters, or 12 tokens.
    shell("git diff", "x".repeat(39), false),
    shell("cat big.log", "y".repeat(4_000), true),
  ];
  const context = {
    // Without a reported token count, the estimate is used unscaled.
    getContextUsage: () => ({
      tokens: null,
      contextWindow: 10_000,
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
    [{ key: "shell", label: "Shell output", tokens: 12, color: "bashMode" }],
  );
});

/** A breakdown of `entries` while Pi reports the given token count. */
function breakdownOf(
  contextEntries: SessionEntry[],
  tokens: number | null,
): ContextBreakdown {
  const breakdown = computeContextBreakdown({
    getContextUsage: () => ({
      tokens,
      contextWindow: 10_000,
      percent: tokens === null ? null : (tokens / 10_000) * 100,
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
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(36_000), timestamp: 0 },
      }),
    ],
    null,
  );
  assert.equal(breakdown.totalTokens, 9_000);
  assert.equal(
    breakdown.categories.find((category) => category.key === "free")?.tokens,
    1_000,
  );
  const text = renderContextOverlay(breakdown, theme, 80).join("\n");
  assert.match(text, /│ Context Window Usage +│/);
  assert.doesNotMatch(text, /Consider \/compact/);
});

test("user images count as Images and tool-result images toward their tool", () => {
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
      ["tool:screenshot", 1_600],
      ["images", 1_600],
    ],
  );
});

test("renderContextOverlay fills the width inside its border and suggests fixes", () => {
  const breakdown: ContextBreakdown = {
    categories: [
      {
        key: "system",
        label: "System prompt",
        tokens: 2_000,
        color: "mdHeading",
      },
      {
        key: "tool:read",
        label: "Tool: read",
        tokens: 6_500,
        color: "syntaxFunction",
      },
      { key: "free", label: "Free", tokens: 1_500, color: "dim" },
    ],
    totalTokens: 8_500,
    contextWindow: 10_000,
    percent: 85,
    cacheRead: 4_000,
    cacheWrite: 500,
    totalCost: 0.1234,
    messageCount: 12,
    turnCount: 6,
  };

  // 60 columns fit one legend column, 80 fit two.
  for (const width of [60, 80]) {
    const lines = renderContextOverlay(breakdown, theme, width);
    assert.ok(
      lines.every((line) => visibleWidth(line) === width),
      `${width}`,
    );
    assert.match(lines[0], /^╭─+╮$/);
    assert.match(lines.at(-1) ?? "", /^╰─+╯$/);
    assert.ok(
      lines.slice(1, -1).every((line) => /^│.*│$/.test(line)),
      `${width}`,
    );
  }
  const text = renderContextOverlay(breakdown, theme, 80).join("\n");
  assert.match(text, /Context Window Usage \(85\.0%\)/);
  assert.match(text, /Consider \/compact/);
  assert.match(text, /Tool: read uses 65% of context/);
});

test("/context reports that non-TUI modes cannot show the overlay", async () => {
  let command:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | undefined;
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
  let command:
    | ((args: string, ctx: ExtensionCommandContext) => Promise<void>)
    | undefined;
  contextExtension({
    registerCommand(
      _name: string,
      definition: { handler: NonNullable<typeof command> },
    ) {
      command = definition.handler;
    },
  } as unknown as ExtensionAPI);
  assert.ok(command);
  const notices: Array<[string, string]> = [];
  await command("", {
    mode: "tui",
    getContextUsage: () => undefined,
    ui: {
      notify: (message: string, level: string) =>
        notices.push([message, level]),
      custom: () => assert.fail("no overlay without usage"),
    },
  } as unknown as ExtensionCommandContext);
  assert.deepEqual(notices, [
    ["No context usage is available yet. Send a message first.", "warning"],
  ]);
});

test("usage above the context window fills it, with nothing free", () => {
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(400), timestamp: 0 },
      }),
    ],
    12_000,
  );
  assert.equal(
    breakdown.categories.find((category) => category.key === "free")?.tokens,
    0,
  );
  assert.equal(
    breakdown.categories.reduce(
      (total, category) => total + category.tokens,
      0,
    ),
    10_000,
  );
});

test("usage that nothing explains shows as Other / overhead", () => {
  assert.deepEqual(
    breakdownOf([], 500).categories.map(({ key, label, tokens }) => [
      key,
      label,
      tokens,
    ]),
    [
      ["other", "Other / overhead", 500],
      ["free", "Free", 9_500],
    ],
  );
});

test("above 95% usage, the overlay strongly recommends compaction", () => {
  const breakdown = breakdownOf(
    [
      entry("message", {
        message: { role: "user", content: "x".repeat(400), timestamp: 0 },
      }),
    ],
    9_600,
  );
  const text = renderContextOverlay(breakdown, theme, 100).join("\n");
  assert.match(text, /Consider \/compact/);
  assert.match(
    text,
    /Context is near its limit\. Compaction is strongly recommended\./,
  );
  assert.doesNotMatch(
    renderContextOverlay(breakdownOf([], 9_000), theme, 100).join("\n"),
    /near its limit/,
  );
});
