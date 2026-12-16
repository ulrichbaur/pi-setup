/**
 * Replaces Pi's TUI footer with compact session details: location, branch,
 * and session name; context use, token counts, cache-hit rate, cost, and
 * the cost of subagents when the subagents extension reports one;
 * provider, model, and thinking level; and the active provider's Codex or
 * OpenCode Go quota windows.
 *
 * Example (the model details are right-aligned):
 * ~/repo (main) • session-name
 * 25.0%/200k · ↑120k ↓8.4k · CH75.0% · $0.123 · sub $0.045   (openai-codex) gpt-5 • high
 * 5h: 25% ↺ 2h15m | 7d: 80% ↺ 3d4h
 *
 * Use `/statusline` to open an interactive editor for the underlying config.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  isSubagentCostEvent,
  SUBAGENT_COST_CHANNEL,
} from "../../lib/subagent-cost.ts";
import {
  CONFIG_PATH,
  loadConfig,
  type StatuslineConfig,
  saveConfig,
} from "./config.ts";
import { type MenuState, showStatuslineMenu } from "./menu.ts";
import { withQuotaCache } from "./quota/cache.ts";
import { createCodexQuotaAdapter } from "./quota/codex.ts";
import { createOpenCodeGoQuotaAdapter } from "./quota/opencode-go.ts";
import type { QuotaAdapter } from "./quota/types.ts";
import { createStatuslineRuntime } from "./statusline.ts";

type Loaded<T> = { value?: T; error?: string };

export default async function (pi: ExtensionAPI) {
  // A broken config must not take the footer down.
  const config = await settle(loadConfig());
  const loadError =
    config.error && `Statusline config failed, quotas are off: ${config.error}`;
  const adapters = createQuotaAdapters(config.value);

  const statusline = createStatuslineRuntime(pi, adapters);
  // Event handlers intentionally share one refresh path so all footer state stays aligned.
  const update = (ctx: ExtensionContext) => void statusline.update(ctx);

  pi.on("session_start", async (_event, ctx) => {
    if (loadError) ctx.ui.notify(loadError, "error");
    update(ctx);
  });
  pi.events.on(SUBAGENT_COST_CHANNEL, (data) => {
    if (isSubagentCostEvent(data)) statusline.setSubagentCost(data.cost);
  });
  pi.on("model_select", async (_event, ctx) => update(ctx));
  pi.on("thinking_level_select", async (_event, ctx) => update(ctx));
  pi.on("message_end", async (_event, ctx) => update(ctx));
  pi.on("turn_end", async (_event, ctx) => update(ctx));
  pi.on("session_shutdown", async (_event, ctx) => statusline.dispose(ctx));

  pi.registerCommand("statusline", {
    description: "Edit statusline configuration",
    handler: async (_args, ctx) => {
      // Re-read so the menu reflects any external edits made since startup.
      const liveConfig = await settle(loadConfig());
      // Saving from a broken file would overwrite what the user wrote; fix it by hand first.
      if (liveConfig.error || !liveConfig.value) {
        ctx.ui.notify(
          `Statusline menu unavailable: ${liveConfig.error}`,
          "error",
        );
        return;
      }
      const initial: MenuState = {
        config: liveConfig.value,
        configPath: CONFIG_PATH,
      };
      const final = await showStatuslineMenu(initial, ctx);
      if (!final) return;

      try {
        await saveConfig(final.config, CONFIG_PATH);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Statusline save error: ${message}`, "error");
        return;
      }
      ctx.ui.notify(`Saved statusline configuration to ${CONFIG_PATH}`, "info");
      await ctx.reload();
    },
  });
}

/** Builds the enabled quota adapters; a missing config means no quotas. */
export function createQuotaAdapters(
  config: StatuslineConfig | undefined,
): QuotaAdapter[] {
  const adapters: QuotaAdapter[] = [];
  if (!config) return adapters;
  if (config.quotas.codex)
    adapters.push(withQuotaCache(createCodexQuotaAdapter()));
  if (config.quotas.opencodeGo)
    adapters.push(withQuotaCache(createOpenCodeGoQuotaAdapter()));
  return adapters;
}

async function settle<T>(promise: Promise<T>): Promise<Loaded<T>> {
  try {
    return { value: await promise };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
