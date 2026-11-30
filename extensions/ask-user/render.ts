import type {
  AgentToolResult,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { isDetails } from "./result.ts";
import { isCurrentCall, isPiAskCall, piAskPrompts } from "./schema.ts";

type ToolRenderContext = Parameters<
  NonNullable<ToolDefinition["renderCall"]>
>[2];

function textComponent(context: ToolRenderContext, value: string): Component {
  const text =
    context.lastComponent instanceof Text
      ? context.lastComponent
      : new Text("", 0, 0);
  text.setText(value);
  return text;
}

/** The lines that describe a call, without styling of the title. */
export function callLines(args: unknown, theme: Theme): string[] {
  if (isCurrentCall(args)) {
    return args.questions.map((question) =>
      theme.fg("muted", `  ${question.header}: ${question.question}`),
    );
  }
  if (isPiAskCall(args)) {
    return [
      theme.fg("dim", "  (pi-ask format)"),
      ...piAskPrompts(args).map((prompt) => theme.fg("muted", `  ${prompt}`)),
    ];
  }
  return [theme.fg("warning", "  unrecognized format")];
}

export function renderCall(
  args: unknown,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  const title = theme.fg("toolTitle", theme.bold("ask_user"));
  // Calls loaded from a saved session also report incomplete arguments,
  // so only arguments that match neither format count as still streaming.
  const recognized = isCurrentCall(args) || isPiAskCall(args);
  if (!recognized && !context.argsComplete) {
    return textComponent(context, title);
  }
  return textComponent(context, [title, ...callLines(args, theme)].join("\n"));
}

function contentText(result: AgentToolResult<unknown>): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

/** The lines that show a result. */
export function resultLines(
  result: AgentToolResult<unknown>,
  isError: boolean,
  theme: Theme,
): string[] {
  if (isError) return [theme.fg("error", contentText(result))];
  const details = result.details;
  if (!isDetails(details)) return contentText(result).split("\n");
  if (details.cancelled) return [theme.fg("warning", "Cancelled")];

  const lines: string[] = [];
  for (const answer of details.answers) {
    const chosen =
      answer.selected.length > 0
        ? theme.fg("success", answer.selected.join(", "))
        : theme.fg("muted", answer.comment ? "comment only" : "No answer");
    lines.push(`${answer.header}: ${chosen}`);
    if (answer.comment) {
      lines.push(
        ...answer.comment
          .split("\n")
          .map((line, index) =>
            theme.fg("muted", index === 0 ? `  Comment: ${line}` : `  ${line}`),
          ),
      );
    }
  }
  return lines;
}

export function renderResult(
  result: AgentToolResult<unknown>,
  theme: Theme,
  context: ToolRenderContext,
): Component {
  if (context.isPartial) {
    return textComponent(context, theme.fg("muted", "Waiting for answers…"));
  }
  return textComponent(
    context,
    resultLines(result, context.isError, theme).join("\n"),
  );
}
