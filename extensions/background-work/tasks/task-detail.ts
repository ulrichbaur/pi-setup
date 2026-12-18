import { basename, dirname, join } from "node:path";

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { formatDuration } from "../duration.ts";
import type { DetailPane, PaneView } from "../pane.ts";
import { findLogMatch } from "./log-search.ts";
import { LogViewport } from "./log-viewport.ts";
import { exitResult } from "./status.ts";
import {
  active,
  type LogAnchor,
  LogLineIndex,
  readLogPage,
  type TaskRow,
  terminalText,
} from "./task-store.ts";

// The layout until the first render.
const INITIAL_LOG_ROWS = 12;
const INITIAL_HEIGHT = 19;
const LINES_BESIDES_COMMAND = 5;
const LINES_BESIDES_LOG = 6;
/** The border and padding on both sides of the pane. */
const FRAME_WIDTH = 4;

export function taskStatusLabel({ state, job }: TaskRow): string {
  const result = exitResult(job);
  switch (state) {
    case "exited": {
      return job.exitCode === 0 ? "Completed (exit 0)" : `Failed${result ? ` (${result})` : ""}`;
    }
    case "failed": {
      return "Failed to start";
    }
    case "stopped": {
      return `Stopped${result ? ` (${result})` : ""}`;
    }
    case "timed_out": {
      return `Timed out${result ? ` (${result})` : ""}`;
    }
    case "interrupted": {
      return "Interrupted when Pi closed";
    }
    default: {
      return state[0].toUpperCase() + state.slice(1);
    }
  }
}

export function elapsed(row: TaskRow): string {
  const start = Date.parse(row.job.startedAt ?? row.job.createdAt);
  const end = row.job.finishedAt ? Date.parse(row.job.finishedAt) : Date.now();
  return formatDuration(end - start);
}

export function canStop(row: TaskRow): boolean {
  return active(row) && row.state !== "stopping";
}

/** Asks for a stop; returns the error to show, if any. */
export function requestStop(row: TaskRow, stop: (id: string) => boolean): string | undefined {
  return stop(row.job.id)
    ? undefined
    : "Stop not accepted. The job has ended or runs in another Pi process.";
}

interface TaskDetailOptions {
  /** Stops a job; false when the stop was not accepted. */
  stop: (id: string) => boolean;
  /** Reloads the rows after a stop. */
  refresh: () => Promise<void>;
  /** The job's shortest unique ID prefix. */
  displayId: (id: string) => string;
}

interface MotionKeys {
  up: boolean;
  down: boolean;
  pageUp: boolean;
  pageDown: boolean;
}

/** A job's status, command, and log, with search and stop. */
export class TaskDetail implements DetailPane {
  private row: TaskRow;
  private commandOffset?: number;
  private commandScroll = 0;
  private logRows = INITIAL_LOG_ROWS;
  private readonly viewport = new LogViewport((text, query) => this.highlight(text, query));
  private searchInput?: Input;
  private searchDirection: 1 | -1 = 1;
  private searchQuery = "";
  private searchLine?: number;
  private searchStatus?: string;
  private searchRequest?: AbortController;
  private readonly logIndex = new LogLineIndex();
  private error?: string;
  private logRequest = 0;
  private logBusy = false;
  private stopBusy = false;
  private closed = false;
  private height = INITIAL_HEIGHT;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: KeybindingsManager;
  private readonly options: TaskDetailOptions;

  constructor(
    tui: TUI,
    theme: Theme,
    keys: KeybindingsManager,
    row: TaskRow,
    options: TaskDetailOptions,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.row = row;
    this.options = options;
    this.viewport.setPage(undefined, true);
    this.viewport.resume();
    void this.loadLog();
  }

  /** Takes the job's latest record and follows new output. */
  async update(row: TaskRow): Promise<void> {
    this.row = row;
    if (this.viewport.following && !this.logBusy && !this.searchInput) {
      await this.loadLog();
    }
  }

  private async loadLog(anchor?: LogAnchor, atBottom = true): Promise<void> {
    const request = ++this.logRequest;
    this.logBusy = true;
    try {
      const page = await readLogPage(this.row.dir, anchor, this.logIndex);
      if (request !== this.logRequest || this.closed) {
        return;
      }
      this.viewport.setPage(page, atBottom);
    } catch (error) {
      if (request === this.logRequest) {
        this.error = String(error);
      }
    } finally {
      if (request === this.logRequest) {
        this.logBusy = false;
      }
      if (!this.closed) {
        this.tui.requestRender();
      }
    }
  }

  private async stop(): Promise<void> {
    if (this.stopBusy || !canStop(this.row)) {
      return;
    }
    this.stopBusy = true;
    try {
      this.error = requestStop(this.row, this.options.stop);
      await this.options.refresh();
    } catch (error) {
      this.error = String(error);
    } finally {
      this.stopBusy = false;
      if (!this.closed) {
        this.tui.requestRender();
      }
    }
  }

  private scrollLog(delta: number): void {
    if (!this.viewport.page) {
      return;
    }
    if (delta < 0 && this.logBusy) {
      // A late tail read must not move the viewport after the user scrolls.
      this.logRequest++;
      this.logBusy = false;
    }
    const next = this.viewport.scroll(delta);
    if (next && (!this.logBusy || !next.anchor)) {
      void this.loadLog(next.anchor, next.atBottom);
    }
  }

  private async search(query: string, start: number, direction: 1 | -1): Promise<void> {
    if (!query) {
      return;
    }
    this.viewport.pause();
    this.logRequest++;
    this.logBusy = false;
    this.searchRequest?.abort();
    const request = new AbortController();
    this.searchRequest = request;
    this.searchStatus = "Searching…";
    try {
      const match = await findLogMatch(this.row.dir, query, start, direction, request.signal);
      if (request.signal.aborted) {
        return;
      }
      this.searchLine = match?.line;
      this.searchStatus = match ? `Match on line ${match.line}` : "No matches";
      if (match) {
        await this.loadLog({ after: match.offset }, false);
      }
    } catch (error) {
      if (!request.signal.aborted) {
        this.searchStatus = terminalText(String(error));
      }
    } finally {
      if (this.searchRequest === request) {
        this.searchRequest = undefined;
      }
      if (!this.closed) {
        this.tui.requestRender();
      }
    }
  }

  private logQuery(): string {
    return this.searchInput ? terminalText(this.searchInput.getValue()) : this.searchQuery;
  }

  private highlight(line: string, query: string): string {
    if (!query || !line.includes(query)) {
      return line;
    }
    return line.split(query).join(this.theme.inverse(query));
  }

  private searchPrompt(): string {
    return this.searchDirection === 1 ? "Search: " : "Search backward: ";
  }

  private commandHeight(): number {
    return Math.max(1, this.height - LINES_BESIDES_COMMAND);
  }

  handleInput(data: string): "back" | "handled" {
    if (this.searchInput) {
      this.editSearch(this.searchInput, data);
      return "handled";
    }
    if (this.keys.matches(data, "tui.select.cancel")) {
      return "back";
    }
    const motion = this.motionKeys(data);
    if (matchesKey(data, "c")) {
      this.commandOffset = this.commandOffset === undefined ? 0 : undefined;
    } else if (matchesKey(data, "x")) {
      void this.stop();
    } else if (this.commandOffset !== undefined && this.logRows === 0) {
      this.commandOffset = Math.max(
        0,
        Math.min(this.commandScroll, this.commandOffset + this.commandStep(motion)),
      );
    } else {
      this.handleLogKey(data, motion);
    }
    return "handled";
  }

  private editSearch(input: Input, data: string): void {
    if (this.keys.matches(data, "tui.select.cancel")) {
      this.searchInput = undefined;
    } else if (this.keys.matches(data, "tui.select.confirm")) {
      this.searchQuery = terminalText(input.getValue());
      this.searchInput = undefined;
      this.searchLine = undefined;
      this.searchStatus = undefined;
      if (this.searchQuery) {
        void this.search(this.searchQuery, this.viewport.firstVisibleLine(), this.searchDirection);
      }
    } else {
      input.handleInput(data);
    }
  }

  private motionKeys(data: string): MotionKeys {
    return {
      up: this.keys.matches(data, "tui.select.up"),
      down: this.keys.matches(data, "tui.select.down"),
      // Pi can reserve PageUp and PageDown for transcript scrolling.
      pageUp: this.keys.matches(data, "tui.select.pageUp") || matchesKey(data, "u"),
      pageDown: this.keys.matches(data, "tui.select.pageDown") || matchesKey(data, "d"),
    };
  }

  private commandStep({ up, down, pageUp, pageDown }: MotionKeys): number {
    if (pageUp) {
      return -this.commandHeight();
    }
    if (pageDown) {
      return this.commandHeight();
    }
    if (up) {
      return -1;
    }
    if (down) {
      return 1;
    }
    return 0;
  }

  private handleLogKey(data: string, { up, down, pageUp, pageDown }: MotionKeys): void {
    if (matchesKey(data, "w")) {
      this.viewport.toggleWrap();
    } else if (matchesKey(data, "/") || matchesKey(data, "?") || matchesKey(data, "shift+/")) {
      this.openSearch(matchesKey(data, "/") ? 1 : -1);
    } else if (this.searchQuery && (matchesKey(data, "n") || matchesKey(data, "shift+n"))) {
      this.nextMatch(this.searchQuery, matchesKey(data, "shift+n") ? -1 : 1);
    } else if (up || pageUp) {
      this.scrollLog(pageUp ? -this.viewport.scrollHeight : -1);
    } else if (down || pageDown) {
      this.scrollLog(pageDown ? this.viewport.scrollHeight : 1);
    } else if (matchesKey(data, "end")) {
      this.follow();
    }
  }

  private openSearch(direction: 1 | -1): void {
    this.searchDirection = direction;
    this.searchRequest?.abort();
    this.logRequest++;
    this.logBusy = false;
    this.searchInput = new Input();
    this.searchInput.focused = true;
  }

  private nextMatch(query: string, direction: 1 | -1): void {
    const start =
      this.searchLine === undefined
        ? this.viewport.firstVisibleLine()
        : this.searchLine + direction;
    void this.search(query, start, direction);
  }

  private follow(): void {
    this.searchRequest?.abort();
    this.searchStatus = undefined;
    this.viewport.resume();
    void this.loadLog();
  }

  render(width: number, height: number): PaneView {
    this.height = height;
    const { row } = this;
    const { job } = row;
    const error = this.error ?? job.error;
    const view = (lines: string[], hint: string): PaneView => ({
      lines,
      hint,
      ...(error && { notice: { text: terminalText(error), error: true } }),
    });
    const lines = [
      this.theme.fg("accent", terminalText(job.label || job.command)),
      `${taskStatusLabel(row)} · ${elapsed(row)} · Task ${this.options.displayId(job.id)}`,
    ];
    const expanded = this.commandOffset !== undefined;
    const command = this.commandLines(width, expanded);
    lines.push(
      ...command.visible,
      `Log: …/${terminalText(join(basename(dirname(row.dir)), job.id, "output.log"))}`,
    );
    this.logRows = Math.max(0, height - LINES_BESIDES_LOG - command.lineCount);
    this.viewport.layout(width - FRAME_WIDTH, this.logRows, this.logQuery());
    const stop = canStop(row) ? " · x stop" : "";
    if (expanded && this.logRows === 0) {
      const scroll = this.commandScroll ? " · ↑↓ scroll command · u/d page" : "";
      return view(lines, this.theme.fg("dim", `c collapse command${scroll}${stop} · Esc back`));
    }
    lines.push(...this.logLines());
    return view(lines, this.hint(width, expanded, stop));
  }

  /** The command, wrapped when expanded, and the part of it in view; clamps its scroll. */
  private commandLines(width: number, expanded: boolean): { visible: string[]; lineCount: number } {
    const { job } = this.row;
    const command = expanded
      ? wrapTextWithAnsi(
          `Command: ${job.command
            .split("\n")
            .map((line) => terminalText(line))
            .join("\n")}`,
          Math.max(1, width - FRAME_WIDTH),
        )
      : [`Command: ${terminalText(job.command)}`];
    const commandHeight = this.commandHeight();
    this.commandScroll = Math.max(0, command.length - commandHeight);
    const commandOffset = Math.min(this.commandOffset ?? 0, this.commandScroll);
    if (expanded) {
      this.commandOffset = commandOffset;
    }
    return {
      visible: command.slice(commandOffset, commandOffset + commandHeight),
      lineCount: command.length,
    };
  }

  /** The output header and rows, or why there are none, and the search status. */
  private logLines(): string[] {
    const { page } = this.viewport;
    const position = this.viewport.following ? "following" : "paused";
    const searchStatus = this.searchStatus && !this.searchInput ? ` · ${this.searchStatus}` : "";
    const lines: string[] = [];
    if (!page) {
      lines.push("Loading log…");
    } else if (page.lines.length === 0) {
      lines.push("No output yet.");
    } else {
      const visible = this.viewport.visibleRows();
      const first = visible[0].line;
      const last = visible.at(-1)?.line ?? first;
      const digits = String(page.totalLines).length;
      lines.push(
        this.theme.fg(
          "muted",
          `Output (${position}) · lines ${first}–${last} of ${page.totalLines}${searchStatus}`,
        ),
        ...visible.map(
          ({ line, text, continuation }) =>
            `${this.theme.fg("muted", (continuation ? "" : String(line)).padStart(digits))}  ${text}`,
        ),
      );
    }
    if (searchStatus && !page?.lines.length) {
      lines.push(this.theme.fg("muted", this.searchStatus ?? ""));
    }
    return lines;
  }

  private hint(width: number, expanded: boolean, stop: string): string {
    return this.searchInput
      ? `${this.searchPrompt()}${this.searchInput.render(Math.max(1, width - FRAME_WIDTH - this.searchPrompt().length))[0] ?? ""}`
      : this.theme.fg(
          "dim",
          `${expanded ? "c collapse command" : "c full command"} · ${this.viewport.wrapping ? "w unwrap" : "w wrap"} · /? search${this.searchQuery ? " · n/N match" : ""} · ↑↓ scroll · End follow${stop} · Esc back`,
        );
  }

  dispose(): void {
    this.closed = true;
    this.searchRequest?.abort();
  }
}
