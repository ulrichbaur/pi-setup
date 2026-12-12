import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";

/** Returns the thinking level for a model, or undefined to leave it to Pi. */
export type ThinkingLevelFor = (
  model: string,
  cwd: string,
) => string | undefined;

/**
 * The thinking level the user's Pi settings give a `provider/id` model:
 * its entry in `modelThinkingLevels`, else `defaultThinkingLevel`.
 * Settings are read on each call, from the directory the subagent runs in,
 * so project settings and later changes apply as they do in Pi.
 */
export function settingsThinkingLevel(
  model: string,
  cwd: string,
): string | undefined {
  const slash = model.indexOf("/");
  const settings = SettingsManager.create(cwd, getAgentDir());
  return (
    settings.getModelThinkingLevel(
      model.slice(0, slash),
      model.slice(slash + 1),
    ) ?? settings.getDefaultThinkingLevel()
  );
}
