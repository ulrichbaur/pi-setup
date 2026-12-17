import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import type { JobRegistry } from "./registry.ts";

const KEY = "background-tasks";

export function watchTaskFooter(
  ui: Pick<ExtensionUIContext, "setStatus">,
  registry: JobRegistry,
): () => void {
  let previous: string | undefined;
  const refresh = () => {
    // No status while no job runs.
    const running = registry.active().length;
    const text = running ? `Tasks: ${running} running` : undefined;
    if (text === previous) {
      return;
    }
    previous = text;
    ui.setStatus(KEY, text);
  };
  const unsubscribe = registry.subscribe(refresh);
  refresh();
  return () => {
    unsubscribe();
    if (previous !== undefined) {
      ui.setStatus(KEY, undefined);
    }
  };
}
