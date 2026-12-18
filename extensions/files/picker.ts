import {
  DynamicBorder,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  type Focusable,
  fuzzyFilter,
  getSelectPageIndex,
  Input,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";

export type PickerFile = {
  canonicalPath: string;
  displayPath: string;
  status?: string;
};

type PickerItem = { value: string; label: string };

const PAGE_SIZE = 12;

class FilePicker implements Component, Focusable {
  private readonly selected = new Set<string>();
  private readonly container = new Container();
  private readonly header = new Text("", 0, 0);
  private readonly search = new Input();
  private readonly listContainer = new Container();
  private readonly instructions = new Text("", 0, 0);
  private readonly items: PickerItem[];
  private filtered: PickerItem[];
  private highlighted = 0;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly files: readonly PickerFile[];
  private readonly done: (result: PickerFile[] | null) => void;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    files: readonly PickerFile[],
    done: (result: PickerFile[] | null) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.files = files;
    this.done = done;
    const { container } = this;
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
    container.addChild(this.header);
    container.addChild(this.search);
    container.addChild(new Spacer(1));
    container.addChild(this.listContainer);
    container.addChild(this.instructions);
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

    this.items = files.map((file) => ({
      value: file.canonicalPath,
      label: `${file.displayPath}${file.status ? ` [${file.status}]` : ""}`,
    }));
    this.filtered = this.items;
    this.update();
  }

  get focused(): boolean {
    return this.search.focused;
  }

  set focused(value: boolean) {
    this.search.focused = value;
  }

  render(width: number): readonly string[] {
    return this.container.render(width);
  }

  invalidate(): void {
    this.update();
    this.container.invalidate();
  }

  handleInput(data: string): void {
    const { keybindings } = this;
    if (keybindings.matches(data, "tui.select.cancel")) {
      this.done(null);
      return;
    }
    if (keybindings.matches(data, "tui.select.confirm")) {
      this.confirm();
      return;
    }
    this.handleListKey(data);
    this.update();
    this.container.invalidate();
    this.tui.requestRender();
  }

  private update(): void {
    const { theme } = this;
    this.header.setText(
      theme.fg("accent", theme.bold(` Select files (${this.selected.size} selected)`)),
    );
    this.instructions.setText(
      theme.fg(
        "dim",
        "Type (including Space) to filter • Tab toggles • Enter adds selected, or highlighted if none • Esc cancels",
      ),
    );
    this.listContainer.clear();
    if (this.filtered.length === 0) {
      this.listContainer.addChild(new Text(theme.fg("warning", "  No matching files"), 0, 0));
      return;
    }
    this.listContainer.addChild(this.createList());
  }

  private createList(): SelectList {
    const { theme } = this;
    const list = new SelectList(
      this.filtered.map((item) => ({
        ...item,
        label: `[${this.selected.has(item.value) ? "x" : " "}] ${item.label}`,
      })),
      PAGE_SIZE,
      {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
    );
    list.setSelectedIndex(this.highlighted);
    return list;
  }

  private confirm(): void {
    const { files, selected } = this;
    if (selected.size > 0) {
      this.done(files.filter((file) => selected.has(file.canonicalPath)));
      return;
    }
    const current = this.filtered[this.highlighted];
    if (current) {
      this.done(files.filter((file) => file.canonicalPath === current.value));
    }
  }

  private handleListKey(data: string): void {
    const { keybindings, filtered, highlighted } = this;
    const page = getSelectPageIndex(keybindings, data, highlighted, filtered.length, PAGE_SIZE);
    if (keybindings.matches(data, "tui.input.tab")) {
      this.toggleHighlighted();
    } else if (keybindings.matches(data, "tui.select.up")) {
      this.highlighted =
        filtered.length > 0 ? (highlighted + filtered.length - 1) % filtered.length : 0;
    } else if (keybindings.matches(data, "tui.select.down")) {
      this.highlighted = filtered.length > 0 ? (highlighted + 1) % filtered.length : 0;
    } else if (page === undefined) {
      this.editSearch(data);
    } else {
      this.highlighted = page;
    }
  }

  private toggleHighlighted(): void {
    const current = this.filtered[this.highlighted];
    if (!current) {
      return;
    }
    if (this.selected.has(current.value)) {
      this.selected.delete(current.value);
    } else {
      this.selected.add(current.value);
    }
  }

  private editSearch(data: string): void {
    const previous = this.search.getValue();
    this.search.handleInput(data);
    const query = this.search.getValue();
    if (query !== previous) {
      this.filtered = query
        ? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.value}`)
        : this.items;
      this.highlighted = 0;
    }
  }
}

/** Selection belongs to this opening and never reads or changes the editor. */
export async function showFilePicker(
  ctx: ExtensionContext,
  files: readonly PickerFile[],
): Promise<PickerFile[] | null> {
  return ctx.ui.custom<PickerFile[] | null>(
    (tui, theme, keybindings, done) => new FilePicker(tui, theme, keybindings, files, done),
  );
}
