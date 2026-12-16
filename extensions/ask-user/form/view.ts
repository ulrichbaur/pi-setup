import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  answers,
  type FormState,
  isAnswered,
  onCommentRow,
  onReviewTab,
} from "./state.ts";

/** Below this width, the preview pane moves under the options. */
export const SIDE_BY_SIDE_WIDTH = 90;
const PREVIEW_MAX_LINES = 24;
const DESCRIPTION_INDENT = "         ";
const SEPARATOR = " │ ";

function wrap(text: string, width: number): string[] {
  return text
    .split("\n")
    .flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, width)));
}

function tabsLine(state: FormState, theme: Theme): string {
  const tab = (label: string, active: boolean) =>
    active ? theme.fg("accent", theme.bold(label)) : theme.fg("muted", label);
  const parts = state.questions.map((question, index) =>
    tab(
      `${isAnswered(state, index) ? "●" : "○"} ${question.header}`,
      index === state.tab,
    ),
  );
  parts.push(tab("Review", onReviewTab(state)));
  return parts.join(theme.fg("dim", "  │  "));
}

function optionLines(state: FormState, theme: Theme, width: number): string[] {
  const question = state.questions[state.tab];
  const cursor = state.cursors[state.tab];
  const lines: string[] = [];
  for (const [index, option] of question.options.entries()) {
    const active = index === cursor;
    const pointer = active ? theme.fg("accent", "›") : " ";
    const box = state.selected[state.tab][index]
      ? theme.fg("success", "[x]")
      : "[ ]";
    const label = active ? theme.fg("accent", option.label) : option.label;
    const marker = option.recommended
      ? ` ${theme.fg("warning", "(recommended)")}`
      : "";
    lines.push(
      ...wrap(`${pointer} ${box} ${index + 1}. ${label}${marker}`, width),
    );
    if (option.description) {
      const descriptionWidth = Math.max(width - DESCRIPTION_INDENT.length, 10);
      for (const line of wrap(option.description, descriptionWidth)) {
        lines.push(DESCRIPTION_INDENT + theme.fg("muted", line));
      }
    }
  }
  return lines;
}

function previewLines(state: FormState, theme: Theme, width: number): string[] {
  // On the comment row, the preview stays on the last option.
  const { options } = state.questions[state.tab];
  const option =
    options[Math.min(state.cursors[state.tab], options.length - 1)];
  const lines = [theme.fg("dim", `Preview: ${option.label}`)];
  if (!option.preview) return [...lines, theme.fg("muted", "No preview")];
  const body = wrap(option.preview, width);
  lines.push(...body.slice(0, PREVIEW_MAX_LINES));
  if (body.length > PREVIEW_MAX_LINES) {
    lines.push(
      theme.fg("dim", `… ${body.length - PREVIEW_MAX_LINES} more lines`),
    );
  }
  return lines;
}

function sideBySide(
  left: string[],
  right: string[],
  leftWidth: number,
  theme: Theme,
): string[] {
  const lines: string[] = [];
  for (let row = 0; row < Math.max(left.length, right.length); row++) {
    lines.push(
      truncateToWidth(left[row] ?? "", leftWidth, "", true) +
        theme.fg("dim", SEPARATOR) +
        (right[row] ?? ""),
    );
  }
  return lines;
}

function questionLines(
  state: FormState,
  theme: Theme,
  width: number,
  renderEditor: (width: number) => string[],
): string[] {
  const question = state.questions[state.tab];
  const lines = [...wrap(theme.bold(question.question), width), ""];

  if (question.options.some((option) => option.preview)) {
    if (width >= SIDE_BY_SIDE_WIDTH) {
      const leftWidth = Math.floor(width * 0.45);
      const rightWidth = width - leftWidth - SEPARATOR.length;
      lines.push(
        ...sideBySide(
          optionLines(state, theme, leftWidth),
          previewLines(state, theme, rightWidth),
          leftWidth,
          theme,
        ),
      );
    } else {
      lines.push(
        ...optionLines(state, theme, width),
        "",
        ...previewLines(state, theme, width),
      );
    }
  } else {
    lines.push(...optionLines(state, theme, width));
  }

  const editing = onCommentRow(state);
  lines.push(
    "",
    (editing ? theme.fg("accent", "› Comment") : "  Comment") +
      theme.fg("dim", " (optional, @ for files)"),
    ...renderEditor(width),
  );
  return lines;
}

function reviewLines(state: FormState, theme: Theme, width: number): string[] {
  const lines = [theme.bold("Review"), ""];
  for (const answer of answers(state)) {
    lines.push(...wrap(`${answer.header}: ${answer.question}`, width));
    if (answer.selected.length > 0) {
      lines.push(...wrap(`  Selected: ${answer.selected.join(", ")}`, width));
    }
    if (answer.comment) {
      lines.push(...wrap(`  Comment: ${answer.comment}`, width));
    }
    if (answer.selected.length === 0 && !answer.comment) {
      lines.push(theme.fg("muted", "  No answer"));
    }
  }
  lines.push("");
  for (const [index, action] of ["Submit", "Cancel"].entries()) {
    lines.push(
      index === state.reviewCursor
        ? theme.fg("accent", `› ${action}`)
        : `  ${action}`,
    );
  }
  return lines;
}

function hintLine(state: FormState, theme: Theme): string {
  if (state.cancelArmed) {
    return theme.fg(
      "warning",
      "Press Esc or Ctrl+C again to cancel the form. Your answers will be lost.",
    );
  }
  if (onReviewTab(state)) {
    return theme.fg("dim", "↑↓ move · enter confirm · tab switch · esc cancel");
  }
  if (onCommentRow(state)) {
    return theme.fg(
      "dim",
      "type a comment · ↑ back to options · enter next · esc cancel",
    );
  }
  const count = state.questions[state.tab].options.length;
  return theme.fg(
    "dim",
    `↑↓ move · space or 1-${count} select · enter next · tab switch · esc cancel`,
  );
}

/** Renders the form. `renderEditor` draws the comment field of the current question. */
export function renderForm(
  state: FormState,
  theme: Theme,
  width: number,
  renderEditor: (width: number) => string[],
): string[] {
  const body = onReviewTab(state)
    ? reviewLines(state, theme, width)
    : questionLines(state, theme, width, renderEditor);
  const lines = [
    tabsLine(state, theme),
    theme.fg("dim", "─".repeat(width)),
    ...body,
    "",
    hintLine(state, theme),
  ];
  return lines.map((line) => truncateToWidth(line, width));
}
