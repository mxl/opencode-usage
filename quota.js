import { Buffer } from "node:buffer";
import { percentLeft } from "./model.js";

function authIndexOf(file) {
  const authIndex = file.auth_index ?? file.authIndex;
  if (authIndex === undefined || authIndex === null || String(authIndex).trim() === "") throw new Error("missing auth index");
  return String(authIndex);
}

// Usage bodies report absolute resets as ISO strings, Unix seconds or
// milliseconds; CLIProxyAPI relays either form.
function resetTime(rawReset) {
  const numeric = rawReset === null || rawReset === "" ? NaN : Number(rawReset);
  if (Number.isFinite(numeric) && numeric > 0) {
    return new Date(numeric * (numeric < 1e11 ? 1000 : 1)).toISOString();
  }
  if (typeof rawReset !== "string") return undefined;
  const time = Date.parse(rawReset);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

// Mirrors the management UI's account selection without exporting OAuth tokens.
export function chatgptAccountId(file) {
  const objects = [file, file.metadata, file.attributes].filter((value) => value && typeof value === "object");
  for (const object of objects) {
    const id = object.chatgpt_account_id ?? object.chatgptAccountId;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  for (const object of objects) {
    let token = object.id_token;
    if (typeof token === "string") {
      try { token = JSON.parse(token); }
      catch {
        try { token = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); }
        catch { continue; }
      }
    }
    const id = token?.chatgpt_account_id ?? token?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
}

// Reset credits are a count, not a quota window. Accept only reported
// non-negative integers so a missing or malformed field stays absent.
function resetCount(value) {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? Math.trunc(count) : undefined;
}

export function parseUsageResponse(response, now = Date.now()) {
  const code = Number(response?.status_code);
  if (code < 200 || code >= 300 || !Number.isFinite(code)) throw new Error(`usage HTTP ${code || "unknown"}`);
  const body = typeof response.body === "string" ? JSON.parse(response.body) : response.body;
  const rate = body?.rate_limit ?? body?.rateLimit;
  if (!rate || typeof rate !== "object") throw new Error("usage windows unavailable");
  const windows = [rate.primary_window ?? rate.primaryWindow, rate.secondary_window ?? rate.secondaryWindow]
    .filter(Boolean).flatMap((entry) => {
      const seconds = Number(entry.limit_window_seconds ?? entry.limitWindowSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) return [];
      const label = seconds === 604800 ? "W" : seconds >= 2419200 && seconds <= 2678400 ? "M"
        : seconds % 86400 === 0 ? `${seconds / 86400}d`
        : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds / 60}m`;
      let resetsAt = resetTime(entry.reset_at ?? entry.resetAt);
      const relative = entry.reset_after_seconds ?? entry.resetAfterSeconds;
      if (resetsAt === undefined && relative !== undefined && relative !== null && Number.isFinite(Number(relative))) {
        resetsAt = new Date(now + Math.max(0, Number(relative)) * 1000).toISOString();
      }
      return [{ label, durationSeconds: seconds, left: percentLeft(entry.used_percent ?? entry.usedPercent), resetsAt }];
    });
  const usageLimitReasons = [];
  if (rate.limit_reached === true) usageLimitReasons.push("limit_reached=true");
  if (rate.allowed === false) usageLimitReasons.push("allowed=false");
  // Manual reset credits: available_count is what the account has banked,
  // applicable_available_count what can be spent right now. Both are counts;
  // the latter is not a subset guarantee, so keep each on its own.
  const credits = body?.rate_limit_reset_credits ?? body?.rateLimitResetCredits;
  return { windows, plan: body.plan_type ?? body.planType, usageLimited: usageLimitReasons.length > 0, usageLimitReasons,
    resets: {
      available: resetCount(credits?.available_count ?? credits?.availableCount),
      applicable: resetCount(credits?.applicable_available_count ?? credits?.applicableAvailableCount),
    } };
}

export function quotaRequest(file) {
  const authIndex = authIndexOf(file);
  const id = chatgptAccountId(file);
  return {
    authIndex, method: "GET", url: "https://chatgpt.com/backend-api/wham/usage",
    header: {
      Authorization: "Bearer $TOKEN$", "Content-Type": "application/json",
      "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)",
      ...(id ? { "Chatgpt-Account-Id": id } : {}),
    },
  };
}

// Anthropic's OAuth usage endpoint reports used percentages per shared window;
// the OAuth APIs need their beta marker, not the Codex user agent.
export function claudeQuotaRequest(file) {
  return {
    authIndex: authIndexOf(file), method: "GET", url: "https://api.anthropic.com/api/oauth/usage",
    header: {
      Authorization: "Bearer $TOKEN$", "Content-Type": "application/json",
      "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-cli/2.1.258 (external, cli)",
    },
  };
}

const CLAUDE_WINDOWS = [
  ["five_hour", "5h", 18000],
  ["seven_day", "W", 604800],
];

// The response carries one object per shared window; an absent or null entry
// means the account has no such limit, so it is not a zero.
export function parseClaudeUsageResponse(response) {
  const code = Number(response?.status_code);
  if (code < 200 || code >= 300 || !Number.isFinite(code)) throw new Error(`usage HTTP ${code || "unknown"}`);
  const body = typeof response.body === "string" ? JSON.parse(response.body) : response.body;
  if (!body || typeof body !== "object") throw new Error("usage windows unavailable");
  const windows = CLAUDE_WINDOWS.flatMap(([key, label, durationSeconds]) => {
    const entry = body[key];
    if (!entry || typeof entry !== "object") return [];
    return [{ label, durationSeconds, left: percentLeft(entry.utilization),
      limited: Boolean(entry.locked_reason ?? entry.lockedReason), resetsAt: resetTime(entry.resets_at ?? entry.resetsAt) }];
  });
  // Some responses only populate the generic limits list; its unscoped session
  // and weekly entries are the same shared windows.
  if (!windows.length && Array.isArray(body.limits)) {
    for (const entry of body.limits) {
      if (!entry || typeof entry !== "object" || entry.scope) continue;
      const session = entry.group === "session" || entry.kind === "session";
      const weekly = entry.group === "weekly" && (entry.kind === "weekly_all" || entry.kind === undefined);
      if (!session && !weekly) continue;
      windows.push({ label: session ? "5h" : "W", durationSeconds: session ? 18000 : 604800,
        left: percentLeft(entry.percent), limited: String(entry.severity ?? "").toLowerCase() === "exceeded",
        resetsAt: resetTime(entry.resets_at ?? entry.resetsAt) });
    }
  }
  if (!windows.length) throw new Error("usage windows unavailable");
  const usageLimitReasons = windows.some((window) => window.limited) ? ["locked"] : [];
  return { windows, plan: body.plan_type ?? body.planType, usageLimited: usageLimitReasons.length > 0, usageLimitReasons,
    resets: { available: undefined, applicable: undefined } };
}
