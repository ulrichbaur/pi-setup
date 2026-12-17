import { MS_PER_SECOND, SECONDS_PER_MINUTE } from "../../lib/units.ts";

/** A duration as "Xm Ys", or "Ys" under a minute. */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / MS_PER_SECOND));
  return seconds >= SECONDS_PER_MINUTE
    ? `${Math.floor(seconds / SECONDS_PER_MINUTE)}m ${seconds % SECONDS_PER_MINUTE}s`
    : `${seconds}s`;
}
