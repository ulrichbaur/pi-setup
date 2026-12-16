import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { AskForm, type FormResult } from "./form/component.ts";
import { renderCall, renderResult } from "./render.ts";
import { CANCELLED_TEXT, type Details, submittedText } from "./result.ts";
import { checkParams, ParamsSchema } from "./schema.ts";

export const TOOL_NAME = "ask_user";

export const BLOCKED_TEXT =
  "No form shown. A form already opened since the user's last message. Ask in chat and end your turn.";

export const NO_TUI_TEXT =
  "No form shown. ask_user needs the interactive terminal. Ask in chat.";

export const PROMPT_SNIPPET = "Ask the user related questions in a form";

export const DESCRIPTION =
  "Show the user a form with 1 to 4 questions, each with 2 to 4 options. The user can select several options and add a comment to each question.";

export const PROMPT_GUIDELINES = [
  "Talk in chat by default. Use `ask_user` only when you need answers to two or more related questions with concrete options before you can continue.",
  "Ask a single question in chat, unless the user asks for a form. When the user asks something or wants to discuss, answer in chat first.",
  "Before you call `ask_user`, settle what you can from the code, the docs, or a sensible default. If a default fits, state it and continue.",
  "In `ask_user`, make each question understandable without the chat above it. Set `recommended: true` on the options you recommend and give the reason in `description`. Do not add filler questions or options.",
  "After `ask_user`, reply in chat and respond to the user's comments there. Do not open another form until the user writes again.",
];

/** The terminal bell, so a user who looks elsewhere notices the form. */
const BELL = "\x07";

function errorResult(text: string): AgentToolResult<Details | undefined> {
  return {
    content: [{ type: "text", text }],
    details: undefined,
    isError: true,
  };
}

export function formResult(
  result: FormResult | undefined,
): AgentToolResult<Details | undefined> {
  if (!result || result.kind === "cancel") {
    return {
      content: [{ type: "text", text: CANCELLED_TEXT }],
      details: { cancelled: true, answers: [] },
      terminate: true,
    };
  }
  return {
    content: [{ type: "text", text: submittedText(result.answers) }],
    details: { cancelled: false, answers: result.answers },
  };
}

export default function askUser(pi: ExtensionAPI): void {
  // One form per message the user wrote.
  let formOpened = false;

  pi.registerTool({
    name: TOOL_NAME,
    label: "Ask user",
    description: DESCRIPTION,
    promptSnippet: PROMPT_SNIPPET,
    promptGuidelines: PROMPT_GUIDELINES,
    parameters: ParamsSchema,
    exposure: "model-only",

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (ctx.mode !== "tui") return errorResult(NO_TUI_TEXT);
      if (formOpened) return errorResult(BLOCKED_TEXT);
      const problem = checkParams(params);
      if (problem) return errorResult(`No form shown. ${problem}`);

      formOpened = true;
      process.stdout.write(BELL);
      const result = await ctx.ui.custom<FormResult>(
        (tui, theme, _keybindings, done) => {
          signal?.addEventListener("abort", () => done({ kind: "cancel" }), {
            once: true,
          });
          return new AskForm(tui, theme, params.questions, ctx.cwd, done);
        },
      );
      return formResult(result);
    },

    renderCall: (args, theme, context) => renderCall(args, theme, context),
    renderResult: (result, _options, theme, context) =>
      renderResult(result, theme, context),
  });

  // A message an extension sent does not reset the limit.
  pi.on("input", (event) => {
    if (event.source !== "extension") formOpened = false;
  });

  pi.on("session_start", (_event, ctx) => {
    formOpened = false;
    if (ctx.mode !== "tui") {
      pi.setActiveTools(
        pi.getActiveTools().filter((name) => name !== TOOL_NAME),
      );
    }
  });
}
