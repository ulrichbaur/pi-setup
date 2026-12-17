import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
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

      const linkInfo = await lstat(link);
      assert.ok(linkInfo.isSymbolicLink());
      assert.equal(await readFile(target, "utf8"), "new\n");
      assert.deepEqual(await readdir(dotfiles), ["statusline.json"]);
    }),
);

test("a new file is created with its directory", () =>
  withTempDir("pi-statusline-write-", async (directory) => {
    const path = join(directory, "nested", "statusline.json");

    await writeFileAtomically(path, "{}\n");

    assert.equal(await readFile(path, "utf8"), "{}\n");
    assert.deepEqual(await readdir(join(directory, "nested")), ["statusline.json"]);
  }));
