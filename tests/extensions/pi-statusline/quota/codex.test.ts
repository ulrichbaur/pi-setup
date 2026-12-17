import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createCodexQuotaAdapter,
  normalizeCodexUsage,
} from "../../../../extensions/pi-statusline/quota/codex.ts";

test("Codex normalization maps windows, clamps usage, and accepts reset formats", () => {
  const before = Date.now();
  const result = normalizeCodexUsage({
    rate_limit: {
      primary_window: { used_percent: -5, reset_after_seconds: 60 },
      secondary_window: {
        used_percent: 120,
        reset_at: Math.floor((before + 120_000) / 1000),
      },
    },
  });
  assert.deepEqual(
    result?.windows.map(({ label, percentRemaining }) => ({
      label,
      percentRemaining,
    })),
    [
      { label: "5h", percentRemaining: 100 },
      { label: "7d", percentRemaining: 0 },
    ],
  );
  assert.ok((result?.windows[0].resetsAt?.getTime() ?? 0) >= before + 59_000);
  assert.ok((result?.windows[1].resetsAt?.getTime() ?? 0) >= before + 118_000);
  assert.equal(
    normalizeCodexUsage({
      rate_limit: { primary_window: { used_percent: null } },
    }),
    undefined,
  );
});

// The adapter reads the account ID from the token, as Pi's own Codex client does.
function jwt(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `header.${payload}.signature`;
}

const TOKEN = jwt({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
});

function contextWithToken(token: string | undefined) {
  return { modelRegistry: { getApiKeyForProvider: async () => token } };
}

test("Codex adapter reports an unusable login without fetching", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  globalThis.fetch = async () => assert.fail("fetch must not run");

  const adapter = createCodexQuotaAdapter();
  const results = await Promise.all(
    [
      {},
      contextWithToken(undefined),
      contextWithToken("  "),
      contextWithToken(jwt({ sub: "no account claim" })),
    ].map((ctx) => adapter.getQuota(ctx)),
  );
  for (const result of results) {
    assert.equal(result?.error, "codex: no usable login, re-run pi login");
  }
});

test("Codex adapter sends the registry token and its account ID", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  const adapter = createCodexQuotaAdapter();

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
    assert.equal(headers.get("chatgpt-account-id"), "acct");
    return Response.json({
      rate_limit: { primary_window: { used_percent: 25 } },
    });
  }) as typeof fetch;
  const status = await adapter.getQuota({
    modelRegistry: {
      getApiKeyForProvider: async (provider) => {
        assert.equal(provider, "openai-codex");
        return TOKEN;
      },
    },
  });
  assert.equal(status?.windows[0].percentRemaining, 75);
});

/** Replaces fetch for one test and restores it afterwards. */
function stubFetch(t: { after: (fn: () => void) => void }, reply: () => Promise<Response>): void {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = reply;
}

test("Codex returns an error status for failures a retry cannot fix", async (t) => {
  const adapter = createCodexQuotaAdapter();
  const ctx = contextWithToken(TOKEN);

  stubFetch(t, async () => ({ ok: true, json: async () => ({ unexpected: true }) }) as Response);
  const unparsed = await adapter.getQuota(ctx);
  assert.equal(unparsed?.error, "codex: no usage parsed, response shape may have changed");

  // A retired URL answers 404, so one 401 means the login was rejected.
  let calls = 0;
  globalThis.fetch = async () => ({ ok: false, status: calls++ === 0 ? 404 : 401 }) as Response;
  const rejected = await adapter.getQuota(ctx);
  assert.equal(rejected?.error, "codex: login rejected, re-run pi login");
});

test("Codex throws for failures that may pass, so the cache retries", async (t) => {
  const adapter = createCodexQuotaAdapter();
  const ctx = contextWithToken(TOKEN);

  stubFetch(t, async () => new Response('{"rate_limit": <html>'));
  await assert.rejects(adapter.getQuota(ctx), {
    message: "Codex returned invalid JSON",
  });

  globalThis.fetch = async () => ({ ok: false, status: 404 }) as Response;
  await assert.rejects(adapter.getQuota(ctx), /request failed \(404\)/u);
});

test("Codex labels model-specific windows by their actual duration", () => {
  const result = normalizeCodexUsage({
    rate_limit: {
      primary_window: {
        used_percent: 0,
        limit_window_seconds: 7 * 24 * 60 * 60,
      },
    },
  });
  assert.equal(result?.windows[0].label, "7d");
});

const resetsAt = (reset_at: number) =>
  normalizeCodexUsage({
    rate_limit: { primary_window: { used_percent: 10, reset_at } },
  })?.windows[0].resetsAt?.toISOString();

test("Codex reset times count the same in epoch seconds or milliseconds", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const expected = new Date(1_700_000_600_000).toISOString();
  assert.equal(resetsAt(1_700_000_600), expected);
  assert.equal(resetsAt(1_700_000_600_000), expected);
});
