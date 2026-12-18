import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * A rough estimate that splits the context into categories.
 * Pi's token count, when it has one, sets the total.
 */
const CHARS_PER_TOKEN = 4;
const MIN_GRID_ROWS = 6;
const MAX_GRID_ROWS = 10;
const WIDTH_PER_GRID_ROW = 10;
const MIN_OVERLAY_WIDTH = 4;
const MIN_TWO_COLUMN_WIDTH = 72;
/** The space between the two legend columns. */
const COLUMN_GAP = "  ";
const COST_DECIMALS = 4;
const COMPACT_PERCENT = 80;
const URGENT_COMPACT_PERCENT = 95;
/** A tool whose output fills this share of the window gets its own suggestion. */
const LARGE_TOOL_SHARE = 0.2;

const IMAGE_TOKEN_ESTIMATE = 1600;
const TOOL_COLORS: ThemeColor[] = [
  "syntaxFunction",
  "error",
  "toolDiffAdded",
  "toolDiffRemoved",
  "syntaxType",
  "syntaxKeyword",
  "mdLink",
  "mdCode",
  "syntaxString",
  "syntaxNumber",
  "mdQuote",
  "borderAccent",
];

export interface ContextCategory {
  key: string;
  label: string;
  tokens: number;
  color: ThemeColor;
}

export interface ContextBreakdown {
  categories: ContextCategory[];
  totalTokens: number;
  contextWindow: number;
  percent: number | null;
  cacheRead: number;
  cacheWrite: number;
  totalCost: number;
  messageCount: number;
  turnCount: number;
}

function estimateStringTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimateContentTokens(content: string | { type: string; text?: string }[]): number {
  if (typeof content === "string") {
    return estimateStringTokens(content);
  }
  return content.reduce((total, block) => {
    if (block.type === "text") {
      return total + estimateStringTokens(block.text ?? "");
    }
    if (block.type === "image") {
      return total + IMAGE_TOKEN_ESTIMATE;
    }
    return total;
  }, 0);
}

function normalizeCategories(
  categories: ContextCategory[],
  targetTokens: number,
): ContextCategory[] {
  const estimated = categories.reduce((total, category) => total + category.tokens, 0);
  if (targetTokens <= 0) {
    return [];
  }
  if (estimated <= 0) {
    return [
      {
        key: "other",
        label: "Other / overhead",
        tokens: targetTokens,
        color: "muted",
      },
    ];
  }

  const normalized = categories.map((category) => ({
    ...category,
    tokens: Math.max(1, Math.round((category.tokens / estimated) * targetTokens)),
  }));
  const normalizedTotal = normalized.reduce((total, category) => total + category.tokens, 0);
  const largest = normalized.reduce((best, category) =>
    category.tokens > best.tokens ? category : best,
  );
  largest.tokens = Math.max(1, largest.tokens + targetTokens - normalizedTotal);
  return normalized;
}

/** Estimate how the active model context is distributed across message types. */
type ContextMessage = Extract<SessionEntry, { type: "message" }>["message"];

/** The estimated tokens of each kind of context content. */
interface ContextTokens {
  user: number;
  assistant: number;
  thinking: number;
  shell: number;
  compaction: number;
  custom: number;
  images: number;
  tools: Map<string, number>;
}

function addMessageTokens(tokens: ContextTokens, message: ContextMessage): void {
  if (message.role === "user") {
    if (typeof message.content === "string") {
      tokens.user += estimateStringTokens(message.content);
      return;
    }
    for (const block of message.content) {
      if (block.type === "text") {
        tokens.user += estimateStringTokens(block.text);
      } else if (block.type === "image") {
        tokens.images += IMAGE_TOKEN_ESTIMATE;
      }
    }
  } else if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "text") {
        tokens.assistant += estimateStringTokens(block.text);
      } else if (block.type === "thinking") {
        tokens.thinking += estimateStringTokens(block.thinking);
      } else if (block.type === "toolCall") {
        tokens.assistant += estimateStringTokens(JSON.stringify(block.arguments));
      }
    }
  } else if (message.role === "toolResult") {
    const toolTokens = estimateContentTokens(message.content);
    tokens.tools.set(message.toolName, (tokens.tools.get(message.toolName) ?? 0) + toolTokens);
  } else if (message.role === "bashExecution" && !message.excludeFromContext) {
    // `!cmd` output reaches the model; `!!cmd` output does not.
    tokens.shell += estimateStringTokens(`${message.command}\n${message.output}`);
  }
}

function estimateContextTokens(entries: SessionEntry[]): ContextTokens {
  const tokens: ContextTokens = {
    user: 0,
    assistant: 0,
    thinking: 0,
    shell: 0,
    compaction: 0,
    custom: 0,
    images: 0,
    tools: new Map(),
  };
  for (const entry of entries) {
    if (entry.type === "message") {
      addMessageTokens(tokens, entry.message);
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      tokens.compaction += estimateStringTokens(entry.summary);
    } else if (entry.type === "custom_message") {
      tokens.custom += estimateContentTokens(entry.content);
    }
  }
  return tokens;
}

/** Usage and counts over the whole branch, including messages compacted out of the context. */
function branchStats(branch: SessionEntry[]): {
  cacheRead: number;
  cacheWrite: number;
  totalCost: number;
  messageCount: number;
  turnCount: number;
} {
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalCost = 0;
  let messageCount = 0;
  let turnCount = 0;
  for (const entry of branch) {
    if (entry.type !== "message") {
      continue;
    }
    messageCount += 1;
    if (entry.message.role !== "assistant") {
      continue;
    }
    turnCount += 1;
    const { usage } = entry.message;
    cacheRead += usage?.cacheRead ?? 0;
    cacheWrite += usage?.cacheWrite ?? 0;
    totalCost += usage?.cost?.total ?? 0;
  }
  return { cacheRead, cacheWrite, totalCost, messageCount, turnCount };
}

export function computeContextBreakdown(ctx: ExtensionCommandContext): ContextBreakdown | null {
  const usage = ctx.getContextUsage();
  if (!usage) {
    return null;
  }

  const contextTokens = estimateContextTokens(ctx.sessionManager.buildContextEntries());
  const systemTokens = estimateStringTokens(ctx.getSystemPrompt());
  const { cacheRead, cacheWrite, totalCost, messageCount, turnCount } = branchStats(
    ctx.sessionManager.getBranch(),
  );

  const estimatedCategories: ContextCategory[] = [];
  const add = (key: string, label: string, tokens: number, color: ThemeColor) => {
    if (tokens > 0) {
      estimatedCategories.push({ key, label, tokens, color });
    }
  };
  add("system", "System prompt", systemTokens, "mdHeading");
  add("user", "User messages", contextTokens.user, "accent");
  add("assistant", "Assistant text", contextTokens.assistant, "success");
  add("thinking", "Thinking", contextTokens.thinking, "warning");

  const sortedTools = [...contextTokens.tools.entries()].toSorted(
    (left, right) => right[1] - left[1],
  );
  sortedTools.forEach(([name, toolTokens], index) => {
    add(`tool:${name}`, `Tool: ${name}`, toolTokens, TOOL_COLORS[index % TOOL_COLORS.length]);
  });

  add("shell", "Shell output", contextTokens.shell, "bashMode");
  add("compaction", "Compaction", contextTokens.compaction, "muted");
  add("custom", "Custom messages", contextTokens.custom, "customMessageLabel");
  add("images", "Images", contextTokens.images, "mdLink");

  const estimatedTotal = estimatedCategories.reduce(
    (total, category) => total + category.tokens,
    0,
  );
  const totalTokens = usage.tokens ?? estimatedTotal;
  const usedTokens = Math.max(0, Math.min(totalTokens, usage.contextWindow));
  const categories = normalizeCategories(estimatedCategories, usedTokens);
  categories.push({
    key: "free",
    label: "Free",
    tokens: Math.max(0, usage.contextWindow - usedTokens),
    color: "dim",
  });

  return {
    categories,
    totalTokens,
    contextWindow: usage.contextWindow,
    percent: usage.percent,
    cacheRead,
    cacheWrite,
    totalCost,
    messageCount,
    turnCount,
  };
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return String(tokens);
}

function contextCell(category: ContextCategory, theme: Theme): string {
  if (category.key === "free") {
    return theme.fg("dim", "░░");
  }
  return theme.fg(category.color, "██");
}

function renderGrid(breakdown: ContextBreakdown, width: number, theme: Theme): string[] {
  const columns = Math.max(1, Math.floor(width / 2));
  const rows = Math.min(
    MAX_GRID_ROWS,
    Math.max(MIN_GRID_ROWS, Math.floor(width / WIDTH_PER_GRID_ROW)),
  );
  const cellCount = columns * rows;
  const tokenTotal = Math.max(1, breakdown.contextWindow);
  const cells: string[] = [];
  let remainingCells = cellCount;
  let remainingTokens = tokenTotal;

  for (let index = 0; index < breakdown.categories.length; index += 1) {
    const category = breakdown.categories[index];
    const isLast = index === breakdown.categories.length - 1;
    const count = isLast
      ? remainingCells
      : Math.min(
          remainingCells,
          Math.max(
            category.tokens > 0 ? 1 : 0,
            Math.round((category.tokens / remainingTokens) * remainingCells),
          ),
        );
    for (let cell = 0; cell < count; cell += 1) {
      cells.push(contextCell(category, theme));
    }
    remainingCells -= count;
    remainingTokens = Math.max(1, remainingTokens - category.tokens);
  }

  const lines: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    lines.push(cells.slice(row * columns, (row + 1) * columns).join(""));
  }
  return lines;
}

/** Draws the overlay's bordered rows inside `innerWidth` columns. */
type OverlayFrame = {
  innerWidth: number;
  border: (text: string) => string;
  row: (content?: string) => string;
  rule: () => string;
};

function createOverlayFrame(theme: Theme, innerWidth: number): OverlayFrame {
  const border = (text: string) => theme.fg("border", text);
  const row = (content = "") =>
    `${border("│")}${truncateToWidth(` ${content}`, innerWidth, "", true)}${border("│")}`;
  const rule = () => `${border("│")}${border("─".repeat(innerWidth))}${border("│")}`;
  return { innerWidth, border, row, rule };
}

function renderOverlayHeader(
  breakdown: ContextBreakdown,
  theme: Theme,
  { row }: OverlayFrame,
): string[] {
  const percent = breakdown.percent === null ? "" : ` (${breakdown.percent.toFixed(1)}%)`;
  return [
    row(theme.bold(theme.fg("accent", `Context Window Usage${percent}`))),
    row(
      theme.fg(
        "muted",
        `${formatTokens(breakdown.totalTokens)} / ${formatTokens(breakdown.contextWindow)} tokens`,
      ),
    ),
    row(theme.fg("dim", "Estimated category breakdown")),
    row(),
  ];
}

function renderLegend(
  breakdown: ContextBreakdown,
  theme: Theme,
  { innerWidth, row }: OverlayFrame,
): string[] {
  const legend = breakdown.categories.filter((category) => category.tokens > 0);
  const twoColumns = innerWidth >= MIN_TWO_COLUMN_WIDTH;
  const columnWidth = twoColumns
    ? Math.floor((innerWidth - 1 - COLUMN_GAP.length) / 2)
    : innerWidth - 1;
  const legendEntry = (category: ContextCategory): string => {
    const percentage = ((category.tokens / breakdown.contextWindow) * 100).toFixed(1);
    const text = `${contextCell(category, theme)} ${theme.fg(category.color, category.label)} ${theme.fg("dim", `${formatTokens(category.tokens)} (${percentage}%)`)}`;
    return truncateToWidth(text, columnWidth, "", true);
  };

  const lines: string[] = [];
  for (let index = 0; index < legend.length; index += twoColumns ? 2 : 1) {
    const left = legendEntry(legend[index]);
    const right = twoColumns && legend[index + 1] ? legendEntry(legend[index + 1]) : "";
    lines.push(row(`${left}${twoColumns ? `${COLUMN_GAP}${right}` : ""}`));
  }
  return lines;
}

/** Joins the stats into as few rows as fit in `width`. */
function wrapStats(stats: readonly string[], width: number): string[] {
  const rows: string[] = [];
  let current = "";
  for (const stat of stats) {
    const next = current ? `${current}  │  ${stat}` : stat;
    if (current && visibleWidth(next) > width) {
      rows.push(current);
      current = stat;
    } else {
      current = next;
    }
  }
  if (current) {
    rows.push(current);
  }
  return rows;
}

function renderSessionStats(
  breakdown: ContextBreakdown,
  theme: Theme,
  { innerWidth, row }: OverlayFrame,
): string[] {
  const stats = [
    `Turns: ${breakdown.turnCount}`,
    `Messages: ${breakdown.messageCount}`,
    `Cache read: ${formatTokens(breakdown.cacheRead)}`,
    `Cache write: ${formatTokens(breakdown.cacheWrite)}`,
    `Cost: $${breakdown.totalCost.toFixed(COST_DECIMALS)}`,
  ];
  return wrapStats(stats, innerWidth - 2).map((line) => row(theme.fg("muted", line)));
}

function contextSuggestions(breakdown: ContextBreakdown): string[] {
  const suggestions: string[] = [];
  if (breakdown.percent !== null && breakdown.percent > COMPACT_PERCENT) {
    suggestions.push("Context usage is above 80%. Consider /compact.");
  }
  if (breakdown.percent !== null && breakdown.percent > URGENT_COMPACT_PERCENT) {
    suggestions.push("Context is near its limit. Compaction is strongly recommended.");
  }
  const [biggestTool] = breakdown.categories
    .filter((category) => category.key.startsWith("tool:"))
    .toSorted((left, right) => right.tokens - left.tokens);
  if (biggestTool && biggestTool.tokens > breakdown.contextWindow * LARGE_TOOL_SHARE) {
    const percentage = ((biggestTool.tokens / breakdown.contextWindow) * 100).toFixed(0);
    suggestions.push(
      `${biggestTool.label} uses ${percentage}% of context. Consider summarizing large outputs.`,
    );
  }
  return suggestions;
}

function renderSuggestions(
  breakdown: ContextBreakdown,
  theme: Theme,
  { row, rule }: OverlayFrame,
): string[] {
  const suggestions = contextSuggestions(breakdown);
  if (suggestions.length === 0) {
    return [];
  }
  return [row(), rule(), row(), ...suggestions.map((text) => row(theme.fg("warning", text)))];
}

/** Render the context breakdown as a bounded overlay. */
export function renderContextOverlay(
  breakdown: ContextBreakdown,
  theme: Theme,
  width: number,
): string[] {
  if (width < MIN_OVERLAY_WIDTH) {
    return [truncateToWidth("Context", width, "")];
  }
  const frame = createOverlayFrame(theme, width - 2);
  const { innerWidth, border, row, rule } = frame;
  const grid = renderGrid(breakdown, innerWidth, theme).map(
    (gridLine) => `${border("│")}${truncateToWidth(gridLine, innerWidth, "", true)}${border("│")}`,
  );

  const lines = [
    border(`╭${"─".repeat(innerWidth)}╮`),
    ...renderOverlayHeader(breakdown, theme, frame),
    ...grid,
    row(),
    rule(),
    row(),
    ...renderLegend(breakdown, theme, frame),
    row(),
    rule(),
    row(),
    row(theme.bold(theme.fg("accent", "Session Stats"))),
    ...renderSessionStats(breakdown, theme, frame),
    ...renderSuggestions(breakdown, theme, frame),
    row(),
    row(theme.fg("dim", "Press Escape, q, or Enter to close")),
    border(`╰${"─".repeat(innerWidth)}╯`),
  ];
  return lines.map((line) => truncateToWidth(line, width, ""));
}

export default function contextExtension(pi: ExtensionAPI): void {
  pi.registerCommand("context", {
    description: "Visualize current context usage",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The context overlay requires TUI mode", "warning");
        return;
      }

      const breakdown = computeContextBreakdown(ctx);
      if (!breakdown) {
        ctx.ui.notify("No context usage is available yet. Send a message first.", "warning");
        return;
      }

      await ctx.ui.custom<void>(
        (_tui, theme, _keybindings, done) => ({
          handleInput(data: string) {
            if (
              matchesKey(data, Key.escape) ||
              matchesKey(data, Key.enter) ||
              matchesKey(data, Key.ctrl("c")) ||
              data === "q"
            ) {
              done(undefined);
            }
          },
          render(width: number) {
            return renderContextOverlay(breakdown, theme, width);
          },
          invalidate() {},
        }),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "80%",
            minWidth: 48,
            maxHeight: "90%",
          },
        },
      );
    },
  });
}
