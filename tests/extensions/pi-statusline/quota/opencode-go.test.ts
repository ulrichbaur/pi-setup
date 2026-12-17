import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createOpenCodeGoQuotaAdapter,
  parseOpenCodeGoUsage,
} from "../../../../extensions/pi-statusline/quota/opencode-go.ts";

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

const SAMPLE_USAGE = {
  usage: {
    rolling: {
      status: "ok",
      percent: 30,
      resetsAt: "2026-11-21T15:00:00.000Z",
    },
    weekly: {
      status: "rate-limited",
      percent: 100,
      resetsAt: "2026-11-23T00:00:00.000Z",
    },
    monthly: {
      status: "ok",
      percent: 50,
      resetsAt: "2026-12-01T00:00:00.000Z",
    },
  },
};

function json(body: unknown, status = HTTP_OK): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

const BASE_URL = "https://opencode.ai/inference/go/openai/v1";

function contextWithKey(key: string | undefined) {
  return {
    baseUrl: BASE_URL,
    modelRegistry: { getApiKeyForProvider: async () => key },
  };
}

test("OpenCode Go parses official usage meters as whole percent", () => {
  const windows = parseOpenCodeGoUsage(SAMPLE_USAGE);
  assert.deepEqual(
    windows.map(({ label, precision, percentRemaining, resetsAt }) => ({
      label,
      precision,
      percentRemaining,
      reset: resetsAt?.toISOString(),
    })),
    [
      {
        label: "5h",
        precision: 0,
        percentRemaining: 70,
        reset: "2026-11-21T15:00:00.000Z",
      },
      {
        label: "7d",
        precision: 0,
        percentRemaining: 0,
        reset: "2026-11-23T00:00:00.000Z",
      },
      {
        label: "30d",
        precision: 0,
        percentRemaining: 50,
        reset: "2026-12-01T00:00:00.000Z",
      },
    ],
  );
});

test("OpenCode Go tolerates partial meter data and rejects odd values", () => {
  const windows = parseOpenCodeGoUsage({
    usage: {
      rolling: { percent: 120 },
      weekly: { percent: "50" },
      monthly: null,
    },
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].label, "5h");
  assert.equal(windows[0].percentRemaining, 0);
  assert.equal(windows[0].resetsAt, undefined);

  assert.deepEqual(
    parseOpenCodeGoUsage({
      usage: {
        rolling: { percent: true },
        weekly: { resetsAt: "2026-11-23T00:00:00.000Z" },
      },
    }),
    [],
  );
  assert.deepEqual(parseOpenCodeGoUsage({}), []);
});

test("OpenCode Go adapter reports a missing key without fetching", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  globalThis.fetch = async () => assert.fail("fetch must not run");

  const adapter = createOpenCodeGoQuotaAdapter();
  const results = await Promise.all(
    [{ baseUrl: BASE_URL }, contextWithKey(undefined), contextWithKey("  ")].map((ctx) =>
      adapter.getQuota(ctx),
    ),
  );
  for (const result of results) {
    assert.equal(result?.error, "opencode-go: no API key, connect OpenCode Go in Pi");
  }
});

test("OpenCode Go adapter keeps the key away from other hosts", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  globalThis.fetch = async () => assert.fail("fetch must not run");

  const adapter = createOpenCodeGoQuotaAdapter();
  const results = await Promise.all(
    [undefined, "not a url", "https://gateway.example.com/opencode/v1"].map((baseUrl) =>
      adapter.getQuota({ ...contextWithKey("secret"), baseUrl }),
    ),
  );
  for (const result of results) {
    assert.equal(result?.error, "opencode-go: usage needs the opencode.ai endpoint");
  }
});

test("OpenCode Go adapter sends only the registry key as a Bearer token", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  const adapter = createOpenCodeGoQuotaAdapter();

  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer registry-key");
    assert.equal(headers.get("x-org-id"), null);
    assert.equal(headers.get("cookie"), null);
    return json(SAMPLE_USAGE);
  }) as typeof fetch;
  const status = await adapter.getQuota({
    baseUrl: BASE_URL,
    modelRegistry: {
      getApiKeyForProvider: async (provider) => {
        assert.equal(provider, "opencode-go");
        return " registry-key ";
      },
    },
  });
  assert.equal(status?.error, undefined);
  assert.deepEqual(
    status?.windows.map(({ label }) => label),
    ["5h", "7d", "30d"],
  );
});

test("OpenCode Go adapter reports each failure clearly", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  const adapter = createOpenCodeGoQuotaAdapter();
  const ctx = contextWithKey("secret");

  globalThis.fetch = async () => json({ type: "error" }, HTTP_UNAUTHORIZED);
  const rejected = await adapter.getQuota(ctx);
  assert.equal(rejected?.error, "opencode-go: API key rejected or expired");

  globalThis.fetch = async () =>
    json(
      {
        type: "error",
        error: {
          type: "EntitlementError",
          message: "OpenCode Go subscription required.",
        },
      },
      HTTP_FORBIDDEN,
    );
  const required = await adapter.getQuota(ctx);
  assert.equal(required?.error, "opencode-go: OpenCode Go subscription required");

  globalThis.fetch = async () =>
    json({ type: "error", error: { type: "SomethingNew" } }, HTTP_FORBIDDEN);
  const denied = await adapter.getQuota(ctx);
  assert.equal(denied?.error, "opencode-go: access denied (SomethingNew)");

  globalThis.fetch = async () =>
    new Response("<html>blocked</html>", {
      status: HTTP_FORBIDDEN,
      headers: { "content-type": "text/html" },
    });
  await assert.rejects(adapter.getQuota(ctx), {
    message: "OpenCode Go usage error 403",
  });

  globalThis.fetch = async () => new Response("", { status: HTTP_NOT_FOUND });
  await assert.rejects(adapter.getQuota(ctx), {
    message: "OpenCode Go usage error 404",
  });

  globalThis.fetch = async () =>
    new Response("<html>login</html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  await assert.rejects(adapter.getQuota(ctx), {
    message: "OpenCode Go returned an unexpected response (text/html; charset=utf-8)",
  });

  globalThis.fetch = async () =>
    new Response('{"usage": <html>', {
      headers: { "content-type": "application/json" },
    });
  await assert.rejects(adapter.getQuota(ctx), {
    message: "OpenCode Go returned invalid JSON",
  });

  globalThis.fetch = async () => json({ usage: {} });
  const empty = await adapter.getQuota(ctx);
  assert.equal(empty?.error, "opencode-go: no usage meters (no active plan, or the API changed)");

  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(adapter.getQuota(ctx), {
    message: "OpenCode Go quota fetch failed: fetch failed",
  });
});
