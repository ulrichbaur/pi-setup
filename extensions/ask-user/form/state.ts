import type { Answer } from "../result.ts";
import type { Question } from "../schema.ts";

/**
 * The state of an open form. Tab `questions.length` is the review tab.
 * On a question tab, cursor `options.length` is the comment field.
 */
export interface FormState {
  questions: Question[];
  tab: number;
  cursors: number[];
  /** The last option the cursor was on, for the preview pane. */
  previewOptions: number[];
  selected: boolean[][];
  comments: string[];
  /** 0 is Submit, 1 is Cancel. */
  reviewCursor: 0 | 1;
  /** A first cancel press on a dirty form arms the cancel. */
  cancelArmed: boolean;
}

export function createState(questions: Question[]): FormState {
  return {
    questions,
    tab: 0,
    cursors: questions.map(() => 0),
    previewOptions: questions.map(() => 0),
    selected: questions.map((question) => question.options.map(() => false)),
    comments: questions.map(() => ""),
    reviewCursor: 0,
    cancelArmed: false,
  };
}

export function onReviewTab(state: FormState): boolean {
  return state.tab === state.questions.length;
}

export function onCommentRow(state: FormState): boolean {
  if (onReviewTab(state)) return false;
  return state.cursors[state.tab] === state.questions[state.tab].options.length;
}

export function isAnswered(state: FormState, index: number): boolean {
  return (
    state.selected[index].some(Boolean) || state.comments[index].trim() !== ""
  );
}

export function isDirty(state: FormState): boolean {
  return state.questions.some((_, index) => isAnswered(state, index));
}

export function nextTab(state: FormState): void {
  state.tab = Math.min(state.tab + 1, state.questions.length);
}

export function previousTab(state: FormState): void {
  state.tab = Math.max(state.tab - 1, 0);
}

/** Moves the cursor on a question tab, from the first option to the comment field. */
export function moveCursor(state: FormState, delta: number): void {
  if (onReviewTab(state)) {
    state.reviewCursor = delta > 0 ? 1 : 0;
    return;
  }
  const last = state.questions[state.tab].options.length;
  const cursor = Math.min(Math.max(state.cursors[state.tab] + delta, 0), last);
  state.cursors[state.tab] = cursor;
  if (cursor < last) state.previewOptions[state.tab] = cursor;
}

/** Toggles option `index` on the current question tab, if it exists. */
export function toggleOption(state: FormState, index: number): void {
  if (onReviewTab(state)) return;
  const selected = state.selected[state.tab];
  if (index < 0 || index >= selected.length) return;
  selected[index] = !selected[index];
}

export function setComment(
  state: FormState,
  index: number,
  comment: string,
): void {
  state.comments[index] = comment;
}

/** The answers in question order, with labels in option order. */
export function answers(state: FormState): Answer[] {
  return state.questions.map((question, index) => {
    const comment = state.comments[index].trim();
    return {
      header: question.header,
      question: question.question,
      selected: question.options
        .filter((_, option) => state.selected[index][option])
        .map((option) => option.label),
      ...(comment ? { comment } : {}),
    };
  });
}
