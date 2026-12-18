import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

import { getAgentDir, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  CombinedAutocompleteProvider,
  type Component,
  decodeKittyPrintable,
  Editor,
  type Focusable,
  matchesKey,
  type TUI,
} from "@earendil-works/pi-tui";

import type { Answer } from "../result.ts";
import type { Question } from "../schema.ts";
import {
  answers,
  createState,
  type FormState,
  isDirty,
  moveCursor,
  nextTab,
  onCommentRow,
  onReviewTab,
  previousTab,
  setComment,
  toggleOption,
} from "./state.ts";
import { renderForm } from "./view.ts";

export type FormResult = { kind: "submit"; answers: Answer[] } | { kind: "cancel" };

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds `fd` for `@` file completion: Pi's own copy first, then the PATH.
 * Pi's lookup is not exported, so this repeats it.
 */
export function findFd(): string | null {
  const own = join(getAgentDir(), "bin", "fd");
  if (isExecutable(own)) {
    return own;
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    for (const name of ["fd", "fdfind"]) {
      const path = join(directory, name);
      if (directory && isExecutable(path)) {
        return path;
      }
    }
  }
  return null;
}

/** The digit 1 to 9 that `data` types, or undefined. */
function digit(data: string): number | undefined {
  const text = decodeKittyPrintable(data) ?? data;
  return /^[1-9]$/u.test(text) ? Number(text) : undefined;
}

const isCancel = (data: string) => matchesKey(data, "escape") || matchesKey(data, "ctrl+c");
const isNext = (data: string) => matchesKey(data, "tab") || matchesKey(data, "right");
const isPrevious = (data: string) => matchesKey(data, "shift+tab") || matchesKey(data, "left");

export class AskForm implements Component, Focusable {
  readonly state: FormState;
  private readonly editors: Editor[];
  private readonly theme: Theme;
  private readonly tui: TUI;
  private readonly done: (result: FormResult) => void;
  private isFocused = false;

  constructor(
    tui: TUI,
    theme: Theme,
    questions: Question[],
    cwd: string,
    done: (result: FormResult) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.state = createState(questions);
    const fd = findFd();
    this.editors = questions.map((_, index) => {
      const editor = new Editor(tui, {
        borderColor: (text) => theme.fg("dim", text),
        selectList: getSelectListTheme(),
      });
      editor.disableSubmit = true;
      editor.setAutocompleteProvider(
        Object.assign(new CombinedAutocompleteProvider([], cwd, fd), {
          triggerCharacters: ["@"],
        }),
      );
      editor.onChange = (text) => setComment(this.state, index, text);
      return editor;
    });
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.syncEditorFocus();
  }

  private syncEditorFocus(): void {
    for (const [index, editor] of this.editors.entries()) {
      const active = this.isFocused && index === this.state.tab && onCommentRow(this.state);
      editor.focused = active;
      editor.borderColor = (text) => this.theme.fg(active ? "accent" : "dim", text);
    }
  }

  handleInput(data: string): void {
    this.handleKey(data);
    this.syncEditorFocus();
    this.invalidate();
    this.tui.requestRender();
  }

  private handleKey(data: string): void {
    const { state } = this;
    const editor = this.editors[state.tab];
    const editing = onCommentRow(state);

    if (editing && editor?.isShowingAutocomplete()) {
      editor.handleInput(data);
      return;
    }

    if (isCancel(data)) {
      this.handleCancel();
      return;
    }
    state.cancelArmed = false;

    if (onReviewTab(state)) {
      this.handleReviewKey(data);
    } else if (editing) {
      this.handleCommentKey(data, editor);
    } else {
      this.handleOptionKey(data);
    }
  }

  /** The first cancel of a dirty form only arms it; the second closes. */
  private handleCancel(): void {
    const { state } = this;
    if (isDirty(state) && !state.cancelArmed) {
      state.cancelArmed = true;
      return;
    }
    this.done({ kind: "cancel" });
  }

  private handleReviewKey(data: string): void {
    const { state } = this;
    if (matchesKey(data, "up")) {
      moveCursor(state, -1);
    } else if (matchesKey(data, "down")) {
      moveCursor(state, 1);
    } else if (isPrevious(data)) {
      previousTab(state);
    } else if (matchesKey(data, "enter")) {
      this.done(
        state.reviewCursor === 0 ? { kind: "submit", answers: answers(state) } : { kind: "cancel" },
      );
    }
  }

  private handleCommentKey(data: string, editor: Editor): void {
    const { state } = this;
    if (matchesKey(data, "enter")) {
      nextTab(state);
    } else if (editor.getText() === "") {
      this.handleEmptyCommentKey(data, editor);
    } else if (matchesKey(data, "up") && editor.getCursor().line === 0) {
      moveCursor(state, -1);
    } else {
      editor.handleInput(data);
    }
  }

  private handleEmptyCommentKey(data: string, editor: Editor): void {
    const { state } = this;
    if (matchesKey(data, "up")) {
      moveCursor(state, -1);
    } else if (isNext(data)) {
      nextTab(state);
    } else if (isPrevious(data)) {
      previousTab(state);
    } else if (!matchesKey(data, "down")) {
      editor.handleInput(data);
    }
  }

  private handleOptionKey(data: string): void {
    const { state } = this;
    const number = digit(data);
    if (matchesKey(data, "up")) {
      moveCursor(state, -1);
    } else if (matchesKey(data, "down")) {
      moveCursor(state, 1);
    } else if (matchesKey(data, "space")) {
      toggleOption(state, state.cursors[state.tab]);
    } else if (number !== undefined) {
      toggleOption(state, number - 1);
    } else if (matchesKey(data, "enter") || isNext(data)) {
      nextTab(state);
    } else if (isPrevious(data)) {
      previousTab(state);
    }
  }

  render(width: number): string[] {
    return renderForm(this.state, this.theme, width, (editorWidth) =>
      this.editors[this.state.tab].render(editorWidth),
    );
  }

  invalidate(): void {
    for (const editor of this.editors) {
      editor.invalidate();
    }
  }
}
