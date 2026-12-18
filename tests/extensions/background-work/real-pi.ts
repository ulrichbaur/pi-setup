import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { type Script, startFakeModel } from "../../tui/fake-model.ts";

// Shared setup for tests that run a real Pi process with the extension
// against a scripted fake model.

const repo = resolve(import.meta.dirname, "../../..");
export const piCli = join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const extension = join(repo, "extensions/background-work/index.ts");

export type PiDirs = { agentDir: string; sessions: string; cwd: string };

export async function createPiDirs(root: string): Promise<PiDirs> {
  const agentDir = join(root, "agent");
  const sessions = join(root, "sessions");
  const cwd = join(root, "project");
  await Promise.all([mkdir(agentDir), mkdir(sessions), mkdir(cwd)]);
  return { agentDir, sessions, cwd };
}

/** Runs `run` while the fake model serves `script`, then closes the model. */
export async function withFakeModel(
  script: Script,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const { server, port } = await startFakeModel(script);
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** Points Pi's "fake" provider at the fake model on `port`. */
export async function writeFakeModels(agentDir: string, port: number): Promise<void> {
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "fake",
          models: [{ id: "fake-model", contextWindow: 100_000 }],
        },
      },
    }),
  );
}

/** Pi arguments that load only this extension and use the fake model. */
export function piFlags(sessions: string): string[] {
  return [
    "--provider",
    "fake",
    "--model",
    "fake-model",
    "--no-skills",
    "--no-extensions",
    "--extension",
    extension,
    "--session-dir",
    sessions,
  ];
}

// Pi loads the extension through its own TypeScript loader. Coverage from
// that process would corrupt the merged coverage report.
export function piEnv(agentDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    NODE_V8_COVERAGE: undefined,
  };
}
