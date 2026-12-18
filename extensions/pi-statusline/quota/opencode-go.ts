/** Fetches OpenCode Go usage from the inference API and normalizes meter windows. */

import { isRecord } from "../../../lib/is-record.ts";
import type { QuotaAdapter, QuotaAdapterContext, QuotaStatus, QuotaWindow } from "./types.ts";

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const ERROR_BODY_CHARS = 200;

const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const USAGE_ORIGIN = new URL(USAGE_URL).origin;

/** A failure whose message is already fit for the footer. */
class OpenCodeGoError extends Error {
  override name = "OpenCodeGoError";
}

function parseMeter(meter: unknown, label: "5h" | "7d" | "30d"): QuotaWindow | undefined {
  if (!isRecord(meter)) {
    return undefined;
  }
  const used = meter.percent;
  if (typeof used !== "number" || !Number.isFinite(used)) {
    return undefined;
  }

  const percentRemaining = 100 - Math.min(100, Math.max(0, used));
  // An empty or malformed timestamp gives an invalid date, shown as none.
  const resetsAt = typeof meter.resetsAt === "string" ? new Date(meter.resetsAt) : undefined;

  return {
    label,
    percentRemaining,
    precision: 0,
    resetsAt: resetsAt && !Number.isNaN(resetsAt.getTime()) ? resetsAt : undefined,
  };
}

export function parseOpenCodeGoUsage(data: unknown): QuotaWindow[] {
  if (!isRecord(data) || !isRecord(data.usage)) {
    return [];
  }
  const { usage } = data;
  return [
    parseMeter(usage.rolling, "5h"),
    parseMeter(usage.weekly, "7d"),
    parseMeter(usage.monthly, "30d"),
  ].filter((window): window is QuotaWindow => window !== undefined);
}

export function createOpenCodeGoQuotaAdapter(): QuotaAdapter {
  return {
    provider: "opencode-go",
    async getQuota(ctx: QuotaAdapterContext): Promise<QuotaStatus | undefined> {
      // A models.json override can point the provider, and its key, at another host.
      if (URL.parse(ctx.baseUrl ?? "")?.origin !== USAGE_ORIGIN) {
        return {
          windows: [],
          error: "opencode-go: usage needs the opencode.ai endpoint",
        };
      }
      // Pi resolves the stored login, a models.json key, and OPENCODE_API_KEY.
      const apiKey = await ctx.modelRegistry?.getApiKeyForProvider("opencode-go");
      const key = apiKey?.trim();
      if (!key) {
        return {
          windows: [],
          error: "opencode-go: no API key, connect OpenCode Go in Pi",
        };
      }

      try {
        return await fetchUsage(key, ctx.signal);
      } catch (error) {
        throw fetchFailure(error);
      }
    },
  };
}

async function fetchUsage(key: string, signal: AbortSignal | undefined): Promise<QuotaStatus> {
  const response = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    },
    signal,
  });
  if (!response.ok) {
    return refusedUsage(response);
  }
  return readUsage(response);
}

/** Turns a refusal into a footer status, or throws when a retry may pass. */
async function refusedUsage(response: Response): Promise<QuotaStatus> {
  if (response.status === HTTP_UNAUTHORIZED) {
    return {
      windows: [],
      error: "opencode-go: API key rejected or expired",
    };
  }
  const type = await errorType(response);
  // A typed 403 is OpenCode's own refusal; a retry will not change it.
  // An untyped one may come from a proxy and pass.
  if (response.status === HTTP_FORBIDDEN && type) {
    return {
      windows: [],
      error:
        type === "EntitlementError"
          ? "opencode-go: OpenCode Go subscription required"
          : `opencode-go: access denied (${type})`,
    };
  }
  throw new OpenCodeGoError(
    `OpenCode Go usage error ${response.status}${type ? ` (${type})` : ""}`,
  );
}

async function readUsage(response: Response): Promise<QuotaStatus> {
  // A login page or proxy can answer with HTML; do not parse it as JSON.
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new OpenCodeGoError(
      `OpenCode Go returned an unexpected response (${contentType || "no content type"})`,
    );
  }

  // A parse error quotes the body, so replace it with a fixed message.
  const data: unknown = await response.json().catch((error) => {
    if (error instanceof SyntaxError) {
      throw new OpenCodeGoError("OpenCode Go returned invalid JSON");
    }
    throw error;
  });
  const windows = parseOpenCodeGoUsage(data);
  if (windows.length === 0) {
    return {
      windows: [],
      error: "opencode-go: no usage meters (no active plan, or the API changed)",
    };
  }
  return { windows };
}

/** Keeps footer-ready errors and prefixes others with a bounded message. */
function fetchFailure(error: unknown): Error {
  if (error instanceof OpenCodeGoError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`OpenCode Go quota fetch failed: ${message.slice(0, ERROR_BODY_CHARS)}`, {
    cause: error,
  });
}

// Error bodies look like `{"type":"error","error":{"type":"EntitlementError"}}`.
async function errorType(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = JSON.parse(await response.text());
    if (!isRecord(body)) {
      return undefined;
    }
    const error = isRecord(body.error) ? body.error : undefined;
    const type = error?.type;
    return typeof type === "string" && /^\w{1,64}$/u.test(type) ? type : undefined;
  } catch {
    return undefined;
  }
}
