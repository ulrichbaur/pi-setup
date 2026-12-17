import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { PickerFile } from "./picker.ts";
import { formatDisplayPath, parseGitStatusOutput } from "./utils.ts";

/** Git exits with this code on fatal errors, such as a directory outside a repository. */
const GIT_FATAL_EXIT = 128;

/** Includes file symlinks by their own path, without traversing directory links. */
async function isFile(file: string, deleted = false): Promise<boolean> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) {
      try {
        const target = await stat(file);
        return target.isFile();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return true;
        }
        throw error;
      }
    }
    return info.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return deleted;
    }
    throw error;
  }
}

async function localFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? localFiles(file) : [file];
    }),
  );
  return nested.flat();
}

/** Uses Git membership when available, otherwise walks the working directory. */
type ExecResult = Awaited<ReturnType<ExtensionAPI["exec"]>>;

/** The tracked and untracked files below `gitRoot`, and the Git status of the changed ones. */
async function gitFiles(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  gitRoot: string,
): Promise<{ candidates: string[]; statuses: Map<string, string> }> {
  if (!gitRoot) {
    throw new Error(`Git returned no repository root for ${cwd}`);
  }
  const listed = await pi.exec(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: gitRoot },
  );
  if (listed.code !== 0) {
    throw new Error(
      `Git file listing failed in ${gitRoot}: ${listed.stderr.trim() || `exit ${listed.code}`}`,
    );
  }
  const status = await pi.exec("git", ["status", "--porcelain=1", "-z", "--untracked-files=all"], {
    cwd: gitRoot,
  });
  if (status.code !== 0) {
    throw new Error(
      `Git status failed in ${gitRoot}: ${status.stderr.trim() || `exit ${status.code}`}`,
    );
  }
  const statuses = new Map<string, string>();
  for (const record of parseGitStatusOutput(status.stdout)) {
    statuses.set(path.resolve(gitRoot, record.path), record.status.replaceAll(/\s/gu, ""));
  }
  const candidates = [
    ...new Set([
      ...listed.stdout
        .split("\0")
        .filter(Boolean)
        .map((file) => path.resolve(gitRoot, file)),
      ...statuses.keys(),
    ]),
  ];
  return { candidates, statuses };
}

/** The files below `cwd` when it is outside a Git repository; any other Git failure throws. */
async function nonGitFiles(cwd: string, root: ExecResult): Promise<string[]> {
  if (root.code !== GIT_FATAL_EXIT || !/not a git repository/iu.test(root.stderr)) {
    throw new Error(`Git discovery failed in ${cwd}: ${root.stderr.trim() || `exit ${root.code}`}`);
  }
  return localFiles(cwd);
}

export async function discoverFiles(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
): Promise<PickerFile[]> {
  const root = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  const { candidates, statuses } =
    root.code === 0
      ? await gitFiles(pi, cwd, root.stdout.trim())
      : { candidates: await nonGitFiles(cwd, root), statuses: new Map<string, string>() };
  const present = await Promise.all(
    candidates.map((file) => isFile(file, statuses.get(file)?.includes("D"))),
  );
  const files: PickerFile[] = candidates
    .filter((_file, index) => present[index])
    .map((file) => {
      const status = statuses.get(file);
      return {
        canonicalPath: file,
        displayPath: formatDisplayPath(file, cwd),
        ...(status ? { status } : {}),
      };
    });
  return files.toSorted(
    (left, right) =>
      Number(Boolean(right.status)) - Number(Boolean(left.status)) ||
      left.displayPath.localeCompare(right.displayPath),
  );
}
