import assert from "node:assert/strict";
import { test } from "node:test";

import askParent, {
  ASKED,
} from "../../../../../extensions/background-work/subagents/tools/ask-parent.ts";
import { fakePi } from "../../../../helpers.ts";

test("ask_parent ends the run with the question", async () => {
  const pi = fakePi();
  askParent(pi.api);
  const result = await pi.executeTool("ask_parent", { question: "Which port?" }, {});
  assert.deepEqual(result, {
    content: [{ type: "text", text: ASKED }],
    details: { question: "Which port?" },
    terminate: true,
  });
});
