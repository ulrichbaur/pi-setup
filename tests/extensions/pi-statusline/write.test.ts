import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileAtomically } from "../../../extensions/pi-statusline/write.ts";
import { withTempDir } from "../../helpers.ts";

test(
  "a symlinked file keeps its link and the file it points to changes",
  { skip: process.platform === "win32" },
  () =>
    withTempDir("pi-statusline-write-", async (directory) => {
      const dotfiles = join(directory, "dotfiles");
      await mkdir(dotfiles);
      const target = join(dotfiles, "statusline.json");
      await writeFile(target, "old\n");
      const link = join(directory, "statusline.json");
      await symlink(target, link);

      await writeFileAtomically(link, "new\n");

      assert.ok((await lstat(link)).isSymbolicLink());
      assert.equal(await readFile(target, "utf8"), "new\n");
      assert.deepEqual(await readdir(dotfiles), ["statusline.json"]);
    }),
);

test("a new file is created with its directory and mode", () =>
  withTempDir("pi-statusline-write-", async (directory) => {
    const path = join(directory, "nested", "auth.json");

    await writeFileAtomically(path, "secret\n", 0o600);

    assert.equal(await readFile(path, "utf8"), "secret\n");
    if (process.platform !== "win32")
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(join(directory, "nested")), ["auth.json"]);
  }));
