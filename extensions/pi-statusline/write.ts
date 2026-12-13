/** Writes the statusline's files through a temporary file and a rename. */

import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * An interrupted write never leaves half a file. A symlinked file keeps its
 * link, such as one into a dotfiles repository: the write replaces the file
 * the link points to.
 */
export async function writeFileAtomically(
  path: string,
  text: string,
  mode?: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return path;
    throw error;
  });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text, mode === undefined ? {} : { mode });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
