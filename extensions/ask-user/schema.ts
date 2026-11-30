import { type Static, Type } from "typebox";

export const OptionSchema = Type.Object({
  label: Type.String({
    minLength: 1,
    description: "Short visible label, unique within the question",
  }),
  description: Type.Optional(
    Type.String({
      description:
        "One line that helps the user choose; give the reason for a recommendation here",
    }),
  ),
  preview: Type.Optional(
    Type.String({
      description:
        "Longer content, such as a code snippet or mockup, shown in a pane beside the options",
    }),
  ),
  recommended: Type.Optional(
    Type.Boolean({
      description:
        "Marks an option you recommend; it is shown with a marker and not preselected",
    }),
  ),
});

export const QuestionSchema = Type.Object({
  header: Type.String({
    minLength: 1,
    description: "Short tab label, unique within the form, for example Scope",
  }),
  question: Type.String({
    minLength: 1,
    description:
      "Full question text that is understandable without the chat above it",
  }),
  options: Type.Array(OptionSchema, {
    minItems: 2,
    maxItems: 4,
    description:
      "2 to 4 distinct options; the user can select several and add a comment",
  }),
});

export const ParamsSchema = Type.Object({
  questions: Type.Array(QuestionSchema, {
    minItems: 1,
    maxItems: 4,
    description: "1 to 4 related questions",
  }),
});

export type Option = Static<typeof OptionSchema>;
export type Question = Static<typeof QuestionSchema>;
export type Params = Static<typeof ParamsSchema>;

/**
 * Checks what the schema cannot express: text that is only whitespace,
 * and duplicate headers or labels. Returns an error message, or undefined.
 */
export function checkParams(params: Params): string | undefined {
  const headers = new Set<string>();
  for (const [index, question] of params.questions.entries()) {
    const header = question.header.trim();
    if (header === "") return `Question ${index + 1} has an empty header.`;
    if (question.question.trim() === "") {
      return `Question "${header}" has empty question text.`;
    }
    if (headers.has(header)) {
      return `Two questions use the header "${header}". Give each question its own header.`;
    }
    headers.add(header);

    const labels = new Set<string>();
    for (const option of question.options) {
      const label = option.label.trim();
      if (label === "")
        return `Question "${header}" has an option with an empty label.`;
      if (labels.has(label)) {
        return `Question "${header}" has two options labeled "${label}". Give each option its own label.`;
      }
      labels.add(label);
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A call in pi-ask's format has `id` or `prompt` on a question, or `value` on an option. */
export function isPiAskCall(args: unknown): boolean {
  if (!isRecord(args) || !Array.isArray(args.questions)) return false;
  return args.questions.some(
    (question) =>
      isRecord(question) &&
      ("id" in question ||
        "prompt" in question ||
        (Array.isArray(question.options) &&
          question.options.some(
            (option) => isRecord(option) && "value" in option,
          ))),
  );
}

/** The questions of a pi-ask call, for display only. */
export function piAskPrompts(args: unknown): string[] {
  if (!isRecord(args) || !Array.isArray(args.questions)) return [];
  return args.questions.flatMap((question) =>
    isRecord(question) && typeof question.prompt === "string"
      ? [question.prompt]
      : [],
  );
}

/** Whether `args` has the shape of a current call, enough to draw it. */
export function isCurrentCall(args: unknown): args is Params {
  if (!isRecord(args) || !Array.isArray(args.questions)) return false;
  return args.questions.every(
    (question) =>
      isRecord(question) &&
      typeof question.header === "string" &&
      typeof question.question === "string" &&
      Array.isArray(question.options),
  );
}
