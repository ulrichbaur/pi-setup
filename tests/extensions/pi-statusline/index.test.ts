import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaAdapters } from "../../../extensions/pi-statusline/index.ts";

const allQuotas = { quotas: { codex: true, opencodeGo: true } };

test("a missing config turns all quotas off", () => {
  assert.deepEqual(createQuotaAdapters(undefined), []);
});

test("enabled quotas create adapters in order", () => {
  assert.deepEqual(
    createQuotaAdapters(allQuotas).map(({ provider }) => provider),
    ["codex", "opencode-go"],
  );
});

test("disabled quotas create no adapters", () => {
  assert.deepEqual(
    createQuotaAdapters({ quotas: { codex: false, opencodeGo: false } }),
    [],
  );
});
