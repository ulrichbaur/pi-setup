export interface Answer {
  header: string;
  question: string;
  selected: string[];
  comment?: string;
}

export interface Details {
  cancelled: boolean;
  answers: Answer[];
}

export const CANCELLED_TEXT = "User cancelled the form.";
export const COMMENT_HINT = "Respond to the user's comments in chat.";

/** The result text the model reads after a submit. */
export function submittedText(answers: readonly Answer[]): string {
  const lines: string[] = [];
  for (const [index, answer] of answers.entries()) {
    lines.push(`${index + 1}. ${answer.header}: ${answer.question}`);
    if (answer.selected.length > 0) {
      lines.push(`   Selected: ${answer.selected.join(", ")}`);
    }
    if (answer.comment) {
      lines.push(...indentComment(answer.comment));
    }
    if (answer.selected.length === 0 && !answer.comment) {
      lines.push("   No answer");
    }
  }
  if (answers.some((answer) => answer.comment)) lines.push(COMMENT_HINT);
  return lines.join("\n");
}

function indentComment(comment: string): string[] {
  const [first, ...rest] = comment.split("\n");
  return [`   Comment: ${first}`, ...rest.map((line) => `   ${line}`)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `details` has the current shape, so the renderer can draw it. */
export function isDetails(details: unknown): details is Details {
  return (
    isRecord(details) &&
    typeof details.cancelled === "boolean" &&
    Array.isArray(details.answers) &&
    details.answers.every(
      (answer) =>
        isRecord(answer) &&
        typeof answer.header === "string" &&
        Array.isArray(answer.selected),
    )
  );
}
