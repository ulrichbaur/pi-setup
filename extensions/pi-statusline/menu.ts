/**
 * Interactive menu for editing the statusline config.
 *
 * The menu keeps a working copy of the config in memory and reports back the
 * user's verdict ("save" or "discard"). The caller decides when to persist the
 * working state so the menu never touches disk on its own.
 */

import {
  DynamicBorder,
  type ExtensionContext,
  getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type SelectItem,
  SelectList,
  type SettingItem,
  SettingsList,
  Text,
} from "@earendil-works/pi-tui";

import type { StatuslineConfig } from "./config.ts";

const MAX_VISIBLE_ITEMS = 10;

type TopAction = { kind: "edit-quotas" } | { kind: "save" } | { kind: "discard" };

// Resolves with the edited config on "save", or null on "discard".
export async function showStatuslineMenu(
  initial: StatuslineConfig,
  ctx: ExtensionContext,
): Promise<StatuslineConfig | null> {
  let current = initial;
  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Each menu opens after the previous one closes.
    const action = await showTopMenu(current, ctx);
    if (action.kind === "edit-quotas") {
      // oxlint-disable-next-line no-await-in-loop -- Each menu opens after the previous one closes.
      current = await showQuotasMenu(current, ctx);
    } else if (action.kind === "save") {
      return current;
    } else if (action.kind === "discard") {
      return null;
    }
  }
}

// -- Top menu -----------------------------------------------------------

async function showTopMenu(config: StatuslineConfig, ctx: ExtensionContext): Promise<TopAction> {
  return ctx.ui.custom((tui, theme, _kb, done) => {
    const items: SelectItem[] = [
      {
        value: "edit-quotas",
        label: "Quotas",
        description: quotaSummary(config.quotas),
      },
      {
        value: "save",
        label: "Save & reload",
        description: "persist config changes",
      },
      {
        value: "discard",
        label: "Discard & exit",
        description: "close menu without saving",
      },
    ];

    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold("Statusline settings")), 1, 0));
    container.addChild(
      new Text(theme.fg("dim", "↑↓ navigate • enter select • esc discards"), 1, 0),
    );

    const list = new SelectList(items, Math.min(items.length, MAX_VISIBLE_ITEMS), {
      selectedPrefix: (t) => theme.fg("accent", t),
      selectedText: (t) => theme.fg("accent", t),
      description: (t) => theme.fg("muted", t),
      scrollInfo: (t) => theme.fg("dim", t),
      noMatch: (t) => theme.fg("warning", t),
    });
    list.onSelect = (item) => done(actionFor(item.value));
    list.onCancel = () => done({ kind: "discard" });
    container.addChild(list);
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

    return {
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data) => {
        list.handleInput(data);
        tui.requestRender();
      },
    };
  });
}

function actionFor(value: string): TopAction {
  switch (value) {
    case "edit-quotas": {
      return { kind: "edit-quotas" };
    }
    case "save": {
      return { kind: "save" };
    }
    case "discard": {
      return { kind: "discard" };
    }
    default: {
      return { kind: "discard" };
    }
  }
}

function quotaSummary(quotas: StatuslineConfig["quotas"]): string {
  const on: string[] = [];
  if (quotas.codex) {
    on.push("codex");
  }
  if (quotas.opencodeGo) {
    on.push("opencode-go");
  }
  return on.length > 0 ? on.join(" · ") : "all disabled";
}

// -- Quotas submenu -----------------------------------------------------

async function showQuotasMenu(
  config: StatuslineConfig,
  ctx: ExtensionContext,
): Promise<StatuslineConfig> {
  return ctx.ui.custom((tui, theme, _kb, done) => {
    let current = config;
    const items: SettingItem[] = [
      {
        id: "codex",
        label: "Codex quota",
        currentValue: config.quotas.codex ? "enabled" : "disabled",
        values: ["enabled", "disabled"],
      },
      {
        id: "opencodeGo",
        label: "OpenCode Go quota",
        currentValue: config.quotas.opencodeGo ? "enabled" : "disabled",
        values: ["enabled", "disabled"],
      },
    ];

    const container = new Container();
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
    container.addChild(new Text(theme.fg("accent", theme.bold("Quotas")), 1, 0));

    const list = new SettingsList(
      items,
      Math.min(items.length, MAX_VISIBLE_ITEMS),
      getSettingsListTheme(),
      (id, newValue) => {
        const enabled = newValue === "enabled";
        if (id === "codex") {
          current = {
            ...current,
            quotas: { ...current.quotas, codex: enabled },
          };
        } else if (id === "opencodeGo") {
          current = {
            ...current,
            quotas: { ...current.quotas, opencodeGo: enabled },
          };
        }
      },
      () => done(current),
      { enableSearch: false },
    );
    container.addChild(list);
    container.addChild(new Text(theme.fg("dim", "←/→/space toggle • esc done"), 1, 0));
    container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

    return {
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data) => {
        list.handleInput?.(data);
        tui.requestRender();
      },
    };
  });
}
