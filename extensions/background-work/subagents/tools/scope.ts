import { isAbsolute, relative, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SCOPE_FLAG = "subagent-scope";
export const EDITING_TOOLS = new Set(["edit", "write"]);

/** Whether `path` is one of the scope's paths or lies below one of them. */
export function inScope(path: string, paths: readonly string[]): boolean {
  return paths.some((root) => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * The first pair of paths, one from each scope, where one path equals or
 * contains the other; undefined when the scopes are separate.
 */
export function scopeOverlap(
  first: readonly string[],
  second: readonly string[],
): [string, string] | undefined {
  for (const left of first) {
    for (const right of second) {
      if (inScope(left, [right]) || inScope(right, [left])) {
        return [left, right];
      }
    }
  }
  return undefined;
}

/** Reads the scope flag: a JSON array of absolute paths, or undefined. */
export function parseScope(value: unknown): string[] | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((path) => typeof path === "string" && isAbsolute(path))
    ) {
      return parsed;
    }
  } catch {
    // An unreadable scope is treated as no scope.
  }
  return undefined;
}

/**
 * Loaded into an implementer's child process. `edit` and `write` may change
 * only paths in the scope the parent passes with `--subagent-scope`.
 * Without a readable scope, every edit is refused.
 */
export default function scope(pi: ExtensionAPI): void {
  pi.registerFlag(SCOPE_FLAG, {
    type: "string",
    description: "JSON array of absolute paths that edit and write may change",
  });
  pi.on("tool_call", (event, ctx) => {
    if (!EDITING_TOOLS.has(event.toolName)) {
      return;
    }
    const allowed = parseScope(pi.getFlag(SCOPE_FLAG));
    if (!allowed) {
      return {
        block: true,
        reason: "This subagent has no readable scope, so it may not change files.",
      };
    }
    const input = event.input as { path?: unknown };
    if (typeof input.path !== "string") {
      return { block: true, reason: "The call names no path to check." };
    }
    const target = resolve(ctx.cwd, input.path);
    if (inScope(target, allowed)) {
      return;
    }
    return {
      block: true,
      reason: `${input.path} is outside your scope (${allowed.join(", ")}). Report the change you need instead of working around the limit.`,
    };
  });
}
