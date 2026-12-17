import assert from "node:assert/strict";
import { test } from "node:test";

import {
  branchUsage,
  USAGE_ENTRY_TYPE,
} from "../../../../extensions/background-work/subagents/usage.ts";

const INPUT_TOKENS_PER_TURN = 10;
const OUTPUT_TOKENS_PER_TURN = 5;

const usage = (cost: number, turns: number) => ({
  input: INPUT_TOKENS_PER_TURN * turns,
  output: OUTPUT_TOKENS_PER_TURN * turns,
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
  const runAEarlierCost = 0.01;
  const runANewerCost = 0.03;
  const runBCost = 0.5;
  const usages = branchUsage([
    entry({ id: "run-a", usage: usage(runAEarlierCost, 1) }),
    { type: "message", message: { role: "user", content: "go" } },
    entry({ id: "run-b", usage: usage(runBCost, 1) }),
    entry({ id: "run-a", usage: usage(runANewerCost, 2) }),
  ]);
  assert.deepEqual(Object.fromEntries(usages), {
    "run-a": usage(runANewerCost, 2),
    "run-b": usage(runBCost, 1),
  });
});

test("entries of other types or shapes are skipped", () => {
  const validCost = 0.01;
  const usages = branchUsage([
    entry({ id: "a", usage: usage(validCost, 1) }, "other-extension"),
    entry({ id: 1, usage: usage(validCost, 1) }),
    entry({ id: "b", usage: { ...usage(validCost, 1), cost: "free" } }),
    entry({ id: "c", usage: { ...usage(validCost, 1), cost: Number.NaN } }),
    entry(undefined),
    "not an entry",
  ]);
  assert.equal(usages.size, 0);
});
