import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
