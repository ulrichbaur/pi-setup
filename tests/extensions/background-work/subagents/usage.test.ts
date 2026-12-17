import assert from "node:assert/strict";
import { test } from "node:test";

import {
  branchUsage,
  USAGE_ENTRY_TYPE,
} from "../../../../extensions/background-work/subagents/usage.ts";

const usage = (cost: number, turns: number) => ({
  input: 10 * turns,
  output: 5 * turns,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
  turns,
});

const entry = (data: unknown, customType = USAGE_ENTRY_TYPE) => ({
  type: "custom",
  customType,
  data,
});

test("a branch gives each run's newest recorded usage", () => {
  const usages = branchUsage([
    entry({ id: "run-a", usage: usage(0.01, 1) }),
    { type: "message", message: { role: "user", content: "go" } },
    entry({ id: "run-b", usage: usage(0.5, 1) }),
    entry({ id: "run-a", usage: usage(0.03, 2) }),
  ]);
  assert.deepEqual(Object.fromEntries(usages), {
    "run-a": usage(0.03, 2),
    "run-b": usage(0.5, 1),
  });
});

test("entries of other types or shapes are skipped", () => {
  const usages = branchUsage([
    entry({ id: "a", usage: usage(0.01, 1) }, "other-extension"),
    entry({ id: 1, usage: usage(0.01, 1) }),
    entry({ id: "b", usage: { ...usage(0.01, 1), cost: "free" } }),
    entry({ id: "c", usage: { ...usage(0.01, 1), cost: Number.NaN } }),
    entry(undefined),
    "not an entry",
  ]);
  assert.equal(usages.size, 0);
});
