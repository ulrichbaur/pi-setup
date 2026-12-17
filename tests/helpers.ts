import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 25;

export async function withTempDir<T>(
  prefix: string,
  fn: (directory: string) => T | Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Places an empty Pi package where `pi install npm:<name>` puts it
 * below the agent directory, and returns its directory.
 */
export function installFakePiPackage(agentDir: string, name: string): string {
  const directory = join(agentDir, "npm", "node_modules", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ name, pi: { extensions: ["./index.js"] } }),
  );
  writeFileSync(join(directory, "index.js"), "export default () => {};\n");
  return directory;
}

/**
 * Calls `check` every `intervalMs` until it returns a truthy value, and returns
 * that value. Throws once `timeoutMs` passes, naming what it waited for.
 */
export async function waitUntil<T>(
  check: () => T | false | null | undefined,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
    describe = () => "a condition",
  }: { timeoutMs?: number; intervalMs?: number; describe?: () => string } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${describe()}`);
    }
    // oxlint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await delay(intervalMs);
  }
}
