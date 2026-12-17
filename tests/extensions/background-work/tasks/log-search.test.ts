import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { findLogMatch } from "../../../../extensions/background-work/tasks/log-search.ts";
import { readLogPage } from "../../../../extensions/background-work/tasks/task-store.ts";
import { withTempDir } from "../../../helpers.ts";

// Three bytes each in UTF-8, so the line is longer than one 64 KiB log page.
const LONG_LINE_CHARS = 30_000;

test("search finds literal matches beyond the viewport and wraps in either direction", async () => {
  await withTempDir("background-search-", async (dir) => {
    const prefix = "start [x]\n";
    const middle = "界".repeat(LONG_LINE_CHARS);
    const ending = "\n\u001B[31mend [x]\u001B[0m";
    await writeFile(join(dir, "output.log"), prefix + middle + ending);
    const first = { line: 1, offset: 0 };
    const last = { line: 3, offset: Buffer.byteLength(`${prefix}${middle}\n`) };
    assert.deepEqual(await findLogMatch(dir, "[x]", 2, 1), last);
    assert.deepEqual(await findLogMatch(dir, "[x]", last.line + 1, 1), first);
    assert.deepEqual(await findLogMatch(dir, "[x]", 2, -1), first);
    assert.deepEqual(await findLogMatch(dir, "[x]", 0, -1), last);
    assert.equal(await findLogMatch(dir, "missing", 1, 1), undefined);
    const nextPage = await readLogPage(dir, { after: last.offset });
    assert.equal(nextPage.lines[0], "end [x]");
  });
});
