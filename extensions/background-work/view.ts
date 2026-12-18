import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { DetailPane, PaneView } from "./pane.ts";
import {
  buildSections,
  type Item,
  itemStatus,
  itemTitle,
  type Sections,
  type Snapshot,
  sectionItems,
} from "./rows.ts";
import { AgentDetail } from "./subagents/agent-detail.ts";
import type { SubagentsHandle } from "./subagents/register.ts";
import { isActive } from "./subagents/runs.ts";
import { sameSession, sessionRows } from "./subagents/session-view.ts";
import type { JobRegistry } from "./tasks/registry.ts";
import { canStop, requestStop, TaskDetail } from "./tasks/task-detail.ts";
import { displayJobId, terminalText } from "./tasks/task-store.ts";

const MIN_HEIGHT = 6;
const PAGE_STEP = 8;
/** The longer of the item kinds, "agent" and "task". */
const KIND_WIDTH = "agent".length;
const MAX_ID_WIDTH = 24;
const MAX_STATUS_WIDTH = 32;
/** The border and padding on both sides of the pane. */
const FRAME_WIDTH = 4;

const HEIGHT_FRACTION = 0.85;
const TICK_MS = 600;

/** The data the view shows. A feature that failed to load is missing. */
export interface ViewSources {
  tasks?: { registry: JobRegistry; load: () => Promise<Snapshot> };
  subagents?: SubagentsHandle;
  /** One message for each feature that failed to load. */
  unavailable: string[];
}

/** What Pi passes to the `ctx.ui.custom` factory that builds the view. */
interface ViewHost {
  tui: TUI;
  theme: Theme;
  keys: KeybindingsManager;
  done: () => void;
}

/** Shell jobs and subagents in one list, with a detail pane for each. */
export class BackgroundView {
  private snapshot?: Snapshot;
  private selected?: string;
  private detail?: { item: Item; pane: DetailPane };
  private error?: string;
  private reloading = false;
  private reloadAgain = false;
  private closed = false;
  private readonly timer: NodeJS.Timeout;
  private readonly unsubscribe: (() => void)[] = [];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: KeybindingsManager;
  private readonly done: () => void;
  private readonly sources: ViewSources;

  constructor(
    { tui, theme, keys, done }: ViewHost,
    sources: ViewSources,
    snapshot: Snapshot | undefined,
    openKey?: string,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.done = done;
    this.sources = sources;
    this.snapshot = snapshot;
    this.selected = this.items()[0]?.key;
    if (openKey) {
      this.open(openKey);
    }
    if (sources.tasks) {
      this.unsubscribe.push(sources.tasks.registry.subscribe(() => void this.reload()));
    }
    if (sources.subagents) {
      this.unsubscribe.push(sources.subagents.registry.subscribe(() => this.tui.requestRender()));
    }
    // Elapsed times move, and an open log follows new output.
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  private sections(): Sections {
    const runs = this.sources.subagents
      ? sessionRows(this.sources.subagents.registry.list())
      : undefined;
    return buildSections(this.snapshot, runs);
  }

  private items(): Item[] {
    return sectionItems(this.sections());
  }

  private item(key = this.selected): Item | undefined {
    return this.items().find((item) => item.key === key);
  }

  private tick(): void {
    if (this.closed) {
      return;
    }
    const { detail } = this;
    if (detail?.pane instanceof TaskDetail) {
      const item = this.item(detail.item.key);
      if (item?.kind === "task") {
        void detail.pane.update(item.row);
      }
    }
    this.tui.requestRender();
  }

  private async reload(): Promise<void> {
    if (!this.sources.tasks || this.closed) {
      return;
    }
    // A change during a read needs one more read after it.
    if (this.reloading) {
      this.reloadAgain = true;
      return;
    }
    this.reloading = true;
    try {
      this.snapshot = await this.sources.tasks.load();
      if (this.closed) {
        return;
      }
      const { detail } = this;
      if (detail?.item.kind === "task") {
        const item = this.item(detail.item.key);
        if (item?.kind === "task" && detail.pane instanceof TaskDetail) {
          await detail.pane.update(item.row);
        } else {
          this.back();
          this.error = "The job is no longer available.";
        }
      }
    } catch (error) {
      this.error = String(error);
    } finally {
      this.reloading = false;
      if (this.reloadAgain && !this.closed) {
        this.reloadAgain = false;
        void this.reload();
      }
      if (!this.closed) {
        this.tui.requestRender();
      }
    }
  }

  private open(key: string): void {
    const item = this.item(key);
    if (!item) {
      return;
    }
    this.selected = key;
    this.error = undefined;
    const { tasks, subagents } = this.sources;
    if (item.kind === "task" && tasks) {
      const pane = new TaskDetail(this.tui, this.theme, this.keys, item.row, {
        stop: (id) => tasks.registry.stop(id),
        refresh: () => this.reload(),
        displayId: (id) => (this.snapshot ? displayJobId(id, this.snapshot) : id),
      });
      this.detail = { item, pane };
    } else if (item.kind === "agent" && subagents) {
      const latest = () =>
        sessionRows(subagents.registry.list()).find((run) => sameSession(run, item.run));
      const pane = new AgentDetail(this.tui, this.theme, subagents.registry, latest, subagents);
      this.detail = { item, pane };
    }
  }

  private back(): void {
    this.detail?.pane.dispose();
    this.detail = undefined;
  }

  private stop(item: Item): void {
    const { tasks, subagents } = this.sources;
    if (item.kind === "task" && tasks) {
      if (!canStop(item.row)) {
        return;
      }
      this.error = requestStop(item.row, (id) => tasks.registry.stop(id));
      void this.reload();
    } else if (item.kind === "agent" && subagents && isActive(item.run)) {
      subagents.registry.stop(item.run);
    }
  }

  private height(): number {
    return Math.max(MIN_HEIGHT, Math.floor(this.tui.terminal.rows * HEIGHT_FRACTION));
  }

  handleInput(data: string): void {
    if (this.detail) {
      if (this.detail.pane.handleInput(data) === "back") {
        this.back();
      }
      this.tui.requestRender();
      return;
    }
    if (this.keys.matches(data, "tui.select.cancel")) {
      this.dispose();
      this.done();
      return;
    }
    this.handleListKey(data);
    this.tui.requestRender();
  }

  private handleListKey(data: string): void {
    const items = this.items();
    const index = items.findIndex((item) => item.key === this.selected);
    const step = this.selectionStep(data);
    if (matchesKey(data, "x")) {
      const item = items[index];
      if (item) {
        this.stop(item);
      }
    } else if (step !== 0) {
      this.selected = items[Math.max(0, Math.min(items.length - 1, index + step))]?.key;
    } else if (this.selected && this.keys.matches(data, "tui.select.confirm")) {
      this.open(this.selected);
    }
  }

  /** How far the key moves the selection; 0 for a key that does not move it. */
  private selectionStep(data: string): number {
    // Pi can reserve PageUp and PageDown for transcript scrolling.
    if (this.keys.matches(data, "tui.select.pageUp") || matchesKey(data, "u")) {
      return -PAGE_STEP;
    }
    if (this.keys.matches(data, "tui.select.pageDown") || matchesKey(data, "d")) {
      return PAGE_STEP;
    }
    if (this.keys.matches(data, "tui.select.up")) {
      return -1;
    }
    if (this.keys.matches(data, "tui.select.down")) {
      return 1;
    }
    return 0;
  }

  private rowLine(item: Item, widths: { id: number; status: number }, selected: boolean): string {
    const status = itemStatus(item);
    const accent = (text: string) => (selected ? this.theme.fg("accent", text) : text);
    const statusText = status.text.padEnd(widths.status);
    return [
      accent(`${selected ? ">" : " "} ${item.kind.padEnd(KIND_WIDTH)}`),
      accent(item.shortId.padEnd(widths.id)),
      this.theme.fg(status.tone, statusText),
      accent(itemTitle(item)),
    ].join("  ");
  }

  private list(height: number): { lines: string[]; hint: string } {
    const sections = this.sections();
    const items = sectionItems(sections);
    if (!items.some((item) => item.key === this.selected)) {
      this.selected = items[0]?.key;
    }
    const widths = {
      id: Math.min(MAX_ID_WIDTH, Math.max(0, ...items.map((item) => item.shortId.length))),
      status: Math.min(
        MAX_STATUS_WIDTH,
        Math.max(0, ...items.map((item) => itemStatus(item).text.length)),
      ),
    };
    const body: string[] = [];
    let selectedLine = 0;
    const section = (title: string, entries: Item[]) => {
      if (entries.length === 0) {
        return;
      }
      body.push(this.theme.fg("muted", title));
      for (const item of entries) {
        const selected = item.key === this.selected;
        if (selected) {
          selectedLine = body.length;
        }
        body.push(this.rowLine(item, widths, selected));
      }
    };
    section("Active", sections.active);
    section("Shell history", sections.shellHistory);
    section("Subagent history", sections.subagentHistory);

    const head = [
      this.theme.fg("accent", "Background work"),
      ...this.sources.unavailable.map((message) => this.theme.fg("error", terminalText(message))),
    ];
    if (items.length === 0) {
      head.push("No background work in this session.");
    }
    // The title, the hints, and an error line take a row each.
    const room = Math.max(1, height - head.length - 2);
    const start = Math.max(0, Math.min(selectedLine - Math.floor(room / 2), body.length - room));
    return {
      lines: [...head, ...body.slice(start, start + room)],
      hint: this.theme.fg("dim", "↑↓ select · Enter details · x stop · Esc close"),
    };
  }

  render(width: number): string[] {
    const height = this.height();
    const pane: PaneView = this.detail
      ? this.detail.pane.render(width, height - 2)
      : this.list(height - 2);
    const { lines, hint } = pane;
    let { notice } = pane;
    // A view error comes before the pane's notice, an unreadable record after.
    const unreadable = this.snapshot?.errors[0];
    if (this.error) {
      notice = { text: this.error, error: true };
    } else if (!notice && unreadable) {
      notice = { text: unreadable, error: true };
    }
    if (width <= FRAME_WIDTH) {
      return [...lines, hint].slice(0, height).map((line) => truncateToWidth(line, width));
    }
    const footer = notice
      ? [this.theme.fg(notice.error ? "error" : "dim", terminalText(notice.text)), hint]
      : [hint];
    const bodyHeight = height - 2 - footer.length;
    const content = lines.slice(0, bodyHeight);
    while (content.length < bodyHeight) {
      content.push("");
    }
    const innerWidth = width - FRAME_WIDTH;
    const border = (text: string) => this.theme.fg("borderMuted", text);
    const horizontal = "─".repeat(width - 2);
    return [
      border(`╭${horizontal}╮`),
      ...[...content, ...footer].map((line) => {
        const text = truncateToWidth(line, innerWidth);
        const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(text)));
        return `${border("│")} ${text}${padding} ${border("│")}`;
      }),
      border(`╰${horizontal}╯`),
    ];
  }

  invalidate(): void {}

  dispose(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.back();
    clearInterval(this.timer);
    for (const unsubscribe of this.unsubscribe) {
      unsubscribe();
    }
  }
}
