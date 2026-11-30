# Ask user

This extension registers the `ask_user` tool.
The tool shows the user a form with a few related questions and returns the answers to the agent.
It replaces the `eko24ive/pi-ask` package.

The goal is intentional use of the form.
Chat is the default way to talk with the user.
The form is for related questions that the user is ready to answer together.
In past sessions with pi-ask, 88% of forms held a single question,
because pi-ask's guidance asked for a form whenever several options existed.

## Layout

- `index.ts` registers the tool, the form limit, and the mode check.
  The tool's exposure is `model-only`, so scripts that call tools cannot open a form.
- `schema.ts` holds the input schema and the checks the schema cannot express.
- `gate.ts` enforces the form limit.
- `result.ts` builds the result text and `details`.
- `render.ts` draws calls and results, including old pi-ask calls.
- `form/` holds the TUI component: state, keys, layout, and the preview pane.

## Tool input

```ts
{
  questions: Array<{            // 1 to 4
    header: string;             // short tab label, unique in the form
    question: string;           // full question text
    options: Array<{            // 2 to 4
      label: string;            // unique in the question
      description?: string;
      preview?: string;
      recommended?: boolean;
    }>;
  }>;
}
```

- The schema enforces the counts.
  A call outside them fails Pi's validation before the tool runs.
- The tool checks that headers and labels are unique.
  A duplicate returns an error result that names the duplicate, and no form opens.
- Every question allows one or more selections.
  There is no `type` field.
- A question needs no `id`, and an option needs no `value`.
  The model reads the result as text, so nothing reads answers by key.
- The minimum is one question.
  A minimum of two would push the agent to add filler questions.
  The guidance asks for two or more instead.

## Agent guidance

The guidance lives in the tool definition, so the model has it before it decides to call the tool.
There is no skill.

`promptSnippet`:

> Ask the user related questions in a form

`description`:

> Show the user a form with 1 to 4 questions, each with 2 to 4 options. The user can select several options and add a comment to each question.

`promptGuidelines`:

1. Talk in chat by default. Use `ask_user` only when you need answers to two or more related questions with concrete options before you can continue.
2. Ask a single question in chat, unless the user asks for a form. When the user asks something or wants to discuss, answer in chat first.
3. Before you call `ask_user`, settle what you can from the code, the docs, or a sensible default. If a default fits, state it and continue.
4. In `ask_user`, make each question understandable without the chat above it. Set `recommended: true` on the options you recommend and give the reason in `description`. Do not add filler questions or options.
5. After `ask_user`, reply in chat and respond to the user's comments there. Do not open another form until the user writes again.

No result text asks the agent for another form.

## Form limit

- The extension allows one form per user message.
  Submitting or cancelling a form does not reset the limit.
- Only input with the source `interactive` or `rpc` resets the limit.
  This includes a message the user types while the agent runs.
  Messages that extensions send do not reset it.
- The tool checks the limit at the start of `execute`.
  When a form already opened since the last user message, it returns an error result and shows no form.
  The text reads: "No form shown. A form already opened since the user's last message. Ask in chat and end your turn."
  The agent keeps running, so it can ask in chat.
- The check and the claim of the form happen before the first `await`.
  So when one batch holds two calls, the first opens a form and the second is blocked.
- A call that fails the uniqueness check shows no form and does not use up the limit.
- The state lives in memory and resets when a session starts.

## Modes

- The form needs `ctx.ui.custom()`, which works only in TUI mode.
- In any other mode, the extension removes `ask_user` from the active tools when the session starts.
  The model then never sees the tool and asks in chat.
- If the tool still runs outside TUI mode, it returns an error result that tells the agent to ask in chat.
- RPC mode gets no form.
  Its dialogs do not support several selections next to free text.

## The form

- Each question has a tab labeled with its `header`.
  A mark on the tab shows whether the question has an answer.
- A review tab comes last, even for one question.
  It lists each question with its selections and comment, followed by **Submit** and **Cancel**.
- Each question tab lists the options, followed by one free-text comment field.
  The comment supports `@` file references through the autocomplete provider from `pi-tui`.
- The comment works as the user's own answer when nothing is selected.
  With selections, it can say how they combine or add a condition.
- When any option in a question has a `preview`, a pane beside the options shows the preview of the highlighted option.
  On a narrow terminal, the pane moves under the options.
- A recommended option shows a marker.
  The form preselects nothing.
- The terminal bell (`\x07`) sounds when the form opens.

### Keys

The keys are fixed.

On a question tab:

- **Up** and **Down** move the highlight through the options and the comment field.
- **Space** toggles the highlighted option. **1** to **4** toggle the matching option.
- **Enter** moves to the next tab.
- **Tab**, **Right**, **Shift+Tab**, and **Left** switch tabs.
- When the comment field is highlighted, typing goes into it.
  While it holds text, the arrow keys and **Tab** stay in the field.
  The exception is **Up** on the first line, which returns to the options.
  While it is empty, the keys navigate as on the rest of the tab.
  While the `@` completion list is open, every key goes to the list.
  **Enter** in the field moves to the next tab.

On the review tab:

- **Up** and **Down** move between **Submit** and **Cancel**.
- **Enter** activates the highlighted action. **Submit** is highlighted first.

On any tab:

- **Esc** and **Ctrl+C** cancel the form.
- When the user has selected an option or typed a comment, the first press shows a warning and the second press cancels.

## Results

After **Submit**, the result text lists each question in order:

```
1. Storage: Where should the cache live?
   Selected: Disk
   Comment: only for files over 1 MB
2. Scope: Which commands should use it?
   No answer
Respond to the user's comments in chat.
```

- `Selected` lists the chosen labels in option order. It is left out when nothing is selected.
- `Comment` holds the free text. It is left out when the field is empty.
- A question with neither shows `No answer`.
- The last line appears only when at least one comment exists.
- The text does not mark recommended options.
  The model knows its recommendations from the call.

After a cancel, the result text is "User cancelled the form." and the result sets `terminate: true`.
The agent stops after the current batch of tool calls and waits for the user.
The user usually cancels to correct the form or to talk first.

`details` has this shape:

```ts
{
  cancelled: boolean;
  answers: Array<{
    header: string;
    question: string;
    selected: string[];
    comment?: string;
  }>;
}
```

## Old pi-ask calls

Past sessions contain `ask_user` calls in pi-ask's format.
Pi draws them with this extension's renderers when the user resumes a session or exports it to HTML.

- A call is old when a question has an `id` or a `prompt`, or an option has a `value`.
- An old call shows each question's `prompt`.
- An old result shows its stored text content as it is.
  The renderer does not read pi-ask's `details`.
- When the arguments match neither format, the renderer shows the tool name and "unrecognized format".
  While arguments still stream in, such a call shows only the tool name.
- Pi reports calls loaded from a saved session as having incomplete arguments.
  So the renderer shows the questions of any call whose arguments match a format.

## Not included

These pi-ask features are left out:

- Option notes and question notes. The comment field covers them.
- Elaborate. A comment can hold a question, and the guidance sends the reply to chat.
- Switching a question between single and multiple selection.
- The settings overlay, configurable keys, and the config file.
- `/answer`, `/answer:again`, and `/ask:replay`. Past sessions show no use of them.
- Reopening an unanswered form after a restart. Past sessions show no case where it ran.
- Remote events for other extensions.
- The `title` and `required` fields.

## Tests

- Unit tests in `tests/extensions/ask-user/` mirror each module.
  The form state and key handling run without a terminal.
- `tests/tui/ask-user.tui.ts` opens a form with two questions, selects options, types a comment with an `@` file reference, and submits.
  It also checks that a second call in the same turn is blocked.
  A second case resumes a session that holds a pi-ask call and checks how the call and its result appear.
- `tests/extensions/ask-user/pi-ask-call.json` is a pi-ask call and result.
  It has the shape of a real recorded call, with invented content.

## Replacing pi-ask

pi-ask and this extension both register `ask_user`, so they cannot load together.

1. Build and test this extension while pi-ask stays installed.
2. In the agent directory, remove the pi-ask entry from `packages` and from `extensionChangelogVersions` in `settings.json`.
3. Delete pi-ask's config file, `extensions/eko24ive-pi-ask.json` in the agent directory.
4. Delete pi-ask's clone in the agent directory's `git/` folder.

Steps 2 to 4 happen together.

## Review

After a few weeks of use, run `scripts/ask-user-stats.ts` with `--since` set to the day of the switch.
It reports the share of forms with one question.
If they are still common, raise the minimum to two questions.
