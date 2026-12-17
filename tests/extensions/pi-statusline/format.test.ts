import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatModelStatus,
  formatQuotaLine,
  formatStatusStats,
  type StatuslineStyles,
} from "../../../extensions/pi-statusline/format.ts";
import type { QuotaStatus } from "../../../extensions/pi-statusline/quota/types.ts";
import {
  MS_PER_SECOND,
  SECONDS_PER_DAY,
  SECONDS_PER_HOUR,
  SECONDS_PER_MINUTE,
} from "../../../lib/units.ts";

const same = (text: string) => text;
const plain: StatuslineStyles = {
  dim: same,
  accent: same,
  success: same,
  warning: same,
  error: same,
};

const quota = (overrides: Partial<QuotaStatus> = {}): QuotaStatus => ({
  windows: [{ label: "5h", percentRemaining: 75, precision: 0 }],
  ...overrides,
});

test("formats default-like stats and right-aligned model details", () => {
  const snapshot = {
    provider: "anthropic",
    model: "models/claude-sonnet",
    thinkingLevel: "high",
    inputTokens: 125_000,
    outputTokens: 8200,
    context: { tokens: 25_000, maxTokens: 100_000 },
    sessionCost: 1.2345,
    cacheHitRate: 80,
  };

  assert.equal(formatStatusStats(snapshot, plain), "25.0%/100k · ↑125k ↓8.2k · CH80.0% · $1.234");
  assert.equal(formatModelStatus(snapshot, plain), "(anthropic) claude-sonnet • high");
  assert.equal(formatStatusStats({ context: { tokens: 999 } }, plain), "999");
  assert.equal(formatStatusStats({ sessionCost: 0 }, plain), "");
});

test("subagent cost gets its own segment when it is not zero", () => {
  assert.equal(
    formatStatusStats({ sessionCost: 0.123, subagentCost: 0.0045 }, plain),
    "$0.123 · sub $0.0045",
  );
  assert.equal(formatStatusStats({ sessionCost: 0.123, subagentCost: 0 }, plain), "$0.123");
});

test("formats quota windows, stale data, and errors", () => {
  const line = formatQuotaLine(
    {
      quota: quota({
        stale: true,
        windows: [
          { label: "5h", percentRemaining: 75, precision: 0 },
          { label: "7d", percentRemaining: 12.5, precision: 1 },
        ],
      }),
    },
    plain,
  );
  assert.equal(line, "5h: 25% | 7d: 87.5% (stale)");
  assert.equal(
    formatQuotaLine(
      {
        quota: quota({ windows: [], error: "quota unavailable" }),
      },
      plain,
    ),
    "quota unavailable",
  );
  assert.equal(formatQuotaLine({ quota: quota({ windows: [] }) }, plain), "");
});

/** The quota line of a window that resets after the given time from now. */
const line = ({ days = 0, hours = 0, minutes = 0, seconds = 0 }) =>
  formatQuotaLine(
    {
      quota: quota({
        windows: [
          {
            label: "5h",
            percentRemaining: 50,
            precision: 0,
            resetsAt: new Date(
              (days * SECONDS_PER_DAY +
                hours * SECONDS_PER_HOUR +
                minutes * SECONDS_PER_MINUTE +
                seconds) *
                MS_PER_SECOND,
            ),
          },
        ],
      }),
    },
    plain,
  );

test("reset countdowns show the two largest units, and 0s once passed", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  assert.equal(line({ days: 2, hours: 3, seconds: 59 }), "5h: 50% ↺ 2d3h");
  assert.equal(line({ hours: 4, minutes: 5, seconds: 7 }), "5h: 50% ↺ 4h5m");
  assert.equal(line({ minutes: 6, seconds: 30 }), "5h: 50% ↺ 6m");
  assert.equal(line({ seconds: 42 }), "5h: 50% ↺ 42s");
  assert.equal(line({ seconds: -30 }), "5h: 50% ↺ 0s");
});
