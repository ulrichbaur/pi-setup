import type { InputEvent } from "@earendil-works/pi-coding-agent";

export const BLOCKED_TEXT =
  "No form shown. A form already opened since the user's last message. Ask in chat and end your turn.";

/** Allows one form per user message. */
export class FormGate {
  private opened = false;

  /** Whether a form already opened since the last user message. */
  get used(): boolean {
    return this.opened;
  }

  markOpened(): void {
    this.opened = true;
  }

  /** A message the user wrote resets the limit; a message an extension sent does not. */
  onInput(event: Pick<InputEvent, "source">): void {
    if (event.source !== "extension") this.opened = false;
  }

  reset(): void {
    this.opened = false;
  }
}
