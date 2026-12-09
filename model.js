// Pure presentation helpers. Never receives credential tokens.
export function percentLeft(used) {
  if (used === undefined || used === null || used === "") return undefined;
  const value = Number(used);
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, 100 - value))) : undefined;
}

export function countdown(resetsAt, now = Date.now()) {
  const time = typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(time)) return undefined;
  if (time <= now) return "due";
  const minutes = Math.ceil((time - now) / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return `${days}d${hours ? `${hours}h` : ""}`;
  if (hours) return `${hours}h${rest ? `${rest}m` : ""}`;
  return `${minutes}m`;
}

export function codexWindows(signals = {}) {
  return ["Primary", "Secondary"].flatMap((side) => {
    const prefix = `X-Codex-${side}-`;
    const minutes = Number(signals[`${prefix}Window-Minutes`]);
    if (!Number.isFinite(minutes) || minutes <= 0) return [];
    const label = minutes === 10080 ? "W" : minutes === 43200 ? "M"
      : minutes % 1440 === 0 ? `${minutes / 1440}d`
      : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
    const reset = Number(signals[`${prefix}Reset-At`]);
    return [{ label, durationSeconds: minutes * 60, left: percentLeft(signals[`${prefix}Used-Percent`]),
      resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : undefined }];
  });
}

export function accountLabels(accounts) {
  return accounts.map((account) => account.account.split("@")[0].slice(0, 2).toUpperCase() || "?");
}

// Captured Claude quota lives in Anthropic-Ratelimit-Unified-* headers instead
// of the Codex X-Codex-* ones.
export function claudeWindows(signals = {}) {
  return [["5h", "5h"], ["7d", "W"]].flatMap(([side, label]) => {
    const prefix = `Anthropic-Ratelimit-Unified-${side}-`;
    const utilization = signals[`${prefix}Utilization`];
    if (utilization === undefined || utilization === null || String(utilization).trim() === "") return [];
    const reset = Number(signals[`${prefix}Reset`]);
    return [{ label, durationSeconds: side === "5h" ? 18000 : 604800, left: percentLeft(Number(utilization) * 100),
      limited: String(signals[`${prefix}Status`] ?? "").toLowerCase() === "rejected",
      resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : undefined }];
  });
}

function capturedWindows(account) {
  return account.provider === "claude" ? claudeWindows(account.signals) : codexWindows(account.signals);
}

export function goWindows(go) {
  return [["5h", go?.rolling], ["W", go?.weekly], ["M", go?.monthly]]
    .flatMap(([label, window]) => window ? [{ label, ...window }] : []);
}

// Dashboard labels and percent signs stay even when the bar becomes shorter.
function windowText(window, suffix = "") {
  return `${window.label}:${window.left === undefined ? "?" : `${window.left}${suffix}`}`;
}

// A spent window is better described by when it reopens than by a bare zero:
// the bar shows the reset countdown in place of the depleted value.
function barValue(window, now) {
  if (window.left === undefined) return "?";
  if (window.left !== 0) return String(window.left);
  const reset = countdown(window.resetsAt, now);
  // "due" is not a duration; keep the reported zero when nothing is left to wait for.
  return reset && reset !== "due" ? reset : "0";
}

function compactTriplet(windows, unknown = false, now) {
  const visible = visibleWindows(windows);
  // Omitting a window leaves positions unreadable, so the surviving windows
  // carry their labels instead of dashes for the gaps: `GO M:10d18h`.
  if (visible.length < windows.length) return visible.map((window) => `${window.label}:${barValue(window, now)}`).join(" ");
  const values = { "5h": "-", W: "-", M: "-" };
  for (const window of visible) {
    if (!(window.label in values)) continue;
    values[window.label] = barValue(window, now);
  }
  if (unknown && Object.values(values).every((value) => value === "-")) {
    values["5h"] = values.W = values.M = "?";
  }
  return `${values["5h"]}:${values.W}:${values.M}`;
}

function duration(window) {
  if (Number.isFinite(window.durationSeconds) && window.durationSeconds > 0) return window.durationSeconds;
  if (window.label === "W") return 7 * 86400;
  if (window.label === "M") return 30 * 86400;
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(window.label);
  return match ? Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2]] : Infinity;
}

// A blocked account cannot spend its shorter windows: the longest exhausted
// interval holds the account until it resets, so smaller intervals say nothing
// about what is usable. Their numbers are dropped rather than shown as fresh.
function blockingWindow(windows) {
  let blocking;
  for (const window of windows) {
    if (window.left !== 0) continue;
    if (!blocking || duration(window) > duration(blocking)) blocking = window;
  }
  return blocking;
}

function visibleWindows(windows) {
  const blocking = blockingWindow(windows);
  if (!blocking) return windows;
  const held = duration(blocking);
  return windows.filter((window) => duration(window) >= held);
}

function windowName(window) {
  return { W: "weekly", M: "monthly" }[window.label] ?? window.label;
}

function shortestValue(windows, now) {
  // A held account reports the blocking interval, not a smaller one that is
  // merely full while the account is still unusable.
  const blocking = blockingWindow(windows);
  if (blocking) return barValue(blocking, now);
  const sorted = windows.map((window) => ({ window, seconds: duration(window) }))
    .filter(({ seconds }) => Number.isFinite(seconds)).sort((a, b) => a.seconds - b.seconds);
  return sorted[0] ? barValue(sorted[0].window, now) : "?";
}

// With every account disabled nothing is routable, so the bar answers the only
// useful question left: when does quota refresh? Report the soonest reset
// across all their windows instead of a dead "off".
function nearestResetValue(accounts, now) {
  let soonest;
  for (const account of accounts) {
    for (const window of account.windows ?? capturedWindows(account)) {
      const time = Date.parse(window.resetsAt);
      if (!Number.isFinite(time) || time <= now) continue;
      if (soonest === undefined || time < soonest) soonest = time;
    }
  }
  return soonest === undefined ? undefined : countdown(new Date(soonest).toISOString(), now);
}

export function compactGroups(go, cpa, short = false, now = Date.now()) {
  const goQuota = go?.ok ? goWindows(go) : [];
  const parts = go?.enabled === false ? [] : [!go ? "GO …" : `GO ${short ? shortestValue(goQuota, now) : compactTriplet(goQuota, !go.ok, now)}`];
  if (cpa?.enabled === false) return parts.length ? parts : ["Limits · /limits setup"];
  if (!cpa) parts.push("CPA …");
  else if (!cpa.ok) parts.push("CPA ?");
  else {
    // The bar tracks accounts CLIProxyAPI can route to; disabled ones are
    // dashboard-only (their limits are still worth reading).
    const active = cpa.accounts.filter((account) => !account.disabled);
    const labels = accountLabels(active);
    active.forEach((account, index) => {
      const windows = account.windows ?? capturedWindows(account);
      const unknown = Boolean(account.quotaError) && windows.length === 0;
      const text = short ? shortestValue(windows, now) : compactTriplet(windows, unknown, now);
      const fallback = account.source === "captured" && windows.length ? "~" : "";
      parts.push(`${labels[index]} ${text}${fallback}`);
    });
    if (!active.length) {
      if (!cpa.accounts.length) parts.push("CPA empty");
      else {
        const reset = nearestResetValue(cpa.accounts, now);
        parts.push(reset ? `CPA ${reset}` : "CPA off");
      }
    }
  }
  return parts;
}

export function compactLine(go, cpa, now = Date.now()) {
  return compactGroups(go, cpa, false, now).join("  ");
}

export function adaptiveGroups(go, cpa, width, measure = (text) => text.length, now = Date.now()) {
  const full = compactGroups(go, cpa, false, now);
  return width === undefined || measure(full.join("  ")) <= width ? full : compactGroups(go, cpa, true, now);
}

// The app slot gets its own row; only the bar's horizontal padding is reserved.
export function footerAvailableWidth(slotWidth, padding = 2) {
  if (slotWidth === undefined || slotWidth === null) return undefined;
  const width = Number(slotWidth);
  if (!Number.isFinite(width) || width <= 0) return undefined;
  return Math.max(0, width - 2 * padding);
}

function cooldownReasonLabel(reason) {
  const labels = {
    credential_quota: "credential quota",
    quota: "quota limit",
    rate_limit: "rate limit",
    rate_limited: "rate limit",
  };
  const key = String(reason ?? "").trim();
  return labels[key] ?? (key.replace(/[_-]+/g, " ").slice(0, 80) || "unspecified");
}

// Manual reset credits are banked, not refreshed: report the count only when
// the account actually has one. Applicability is a separate number, since a
// banked credit may be unusable while no window is spent.
function resetLines(account) {
  const available = account.resets?.available;
  if (!Number.isInteger(available) || available <= 0) return [];
  const applicable = account.resets?.applicable;
  const usable = Number.isInteger(applicable) ? ` · ${applicable} usable now` : "";
  return [`  Resets: ${available} available${usable}`];
}

export const CREDIT_LABEL = "[Use reset…]";

// Only an account with a banked reset can offer the button, and the button is
// text because the dashboard is rendered line by line. The credential index is
// what the click needs; it is never displayed.
export function resetActions(accounts = []) {
  return accounts.flatMap((account) => {
    if (!Number.isInteger(account.resets?.available) || account.resets.available <= 0) return [];
    if (typeof account.authIndex !== "string" || !account.authIndex.trim()) return [];
    return [{ authIndex: account.authIndex, account: account.account, label: CREDIT_LABEL }];
  });
}

const CONSUME_TEXT = {
  nothingToReset: "this account has no spent window to reset right now",
  noCredit: "that reset is no longer available",
  alreadyRedeemed: "that reset was already used",
};

// The reset panel is its own view: it can fail to load without hiding the
// limits it was opened from, and a failed spend leaves the list intact so the
// person can pick another reset. Rows that can be clicked carry their action.
export function resetPanelRows(resets, notice, now = Date.now()) {
  const rows = (text, action) => ({ text, action });
  const lines = [
    rows(""), rows("Manual resets"),
    rows("All percentages are remaining; a reset reopens one spent window on a Codex account."),
  ];
  if (notice?.kind === "info") lines.push(rows(`✓ ${notice.text}`));
  if (notice?.kind === "error") lines.push(rows(`! ${notice.text}`));
  if (!resets) lines.push(rows(""), rows("Loading available resets…"));
  else if (!resets.ok) lines.push(rows(""), rows(`Unavailable: ${resets.error ?? "request failed"}`));
  else if (!resets.entries.length) lines.push(rows(""), rows("No Codex accounts reported"));
  else {
    for (const entry of resets.entries) {
      lines.push(rows(""));
      const count = entry.credits.length;
      lines.push(rows(entry.error
        ? `  ${entry.label} — reset list unavailable: ${entry.error}`
        : `  ${entry.label} — ${count ? `${count} reset${count === 1 ? "" : "s"} available` : "no resets available"}`));
      for (const credit of entry.credits) {
        // An expiry in the past is a credit the server still lists, so say so
        // instead of inventing a wait for it.
        const wait = countdown(credit.expiresAt, now);
        const expires = wait === undefined ? "" : ` · ${wait === "due" ? "expired" : `expires in ${wait}`}`;
        const title = credit.title || "Full reset";
        lines.push(rows(`    ${CREDIT_LABEL} ${title}${expires}  ${entry.label}`, {
          type: "redeem", authIndex: entry.authIndex, creditID: credit.id, account: entry.label, title,
        }));
      }
    }
  }
  lines.push(rows(""), rows("[R] Refresh list   [Esc] Back"),
    rows("Spending a reset is permanent and cannot be undone."));
  return lines;
}

export function resetNoticeText(result, account) {
  if (!result?.ok) {
    if (result?.code) return CONSUME_TEXT[result.code] ?? `reset refused (${result.code})`;
    return result?.error ? `reset failed: ${result.error}` : "reset refused (unknown)";
  }
  return `reset applied${result.windows ? ` to ${result.windows} window${result.windows === 1 ? "" : "s"}` : ""}${account ? ` on ${account}` : ""} · refreshing quota`;
}

function accountRestrictionLines(account, windows) {
  const lines = [];
  const hasZero = windows.some((window) => window.left === 0);
  const hasInlineLimit = windows.some((window) => window.limited && window.left !== 0);
  const cooldownCount = Number(account.cooldowns) || 0;
  const reasons = (account.cooldownReasons ?? []).map((item) => typeof item === "string" ? item : item?.reason ?? item?.code);
  const quotaOnly = reasons.length === cooldownCount && reasons.every((reason) => reason === "credential_quota" || reason === "quota");
  if (cooldownCount > 0 && !(hasZero && quotaOnly)) {
    const counts = new Map();
    for (const reason of reasons) {
      const label = cooldownReasonLabel(reason);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const reported = [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (reported < cooldownCount) counts.set("other cooldown", (counts.get("other cooldown") ?? 0) + cooldownCount - reported);
    const summary = [...counts].map(([reason, count]) => `${reason}${count > 1 ? ` ×${count}` : ""}`).join(", ");
    lines.push(`  Cause: ${cooldownCount} active cooldown${cooldownCount === 1 ? "" : "s"}${summary ? ` — ${summary}` : ""}.`);
  }

  // Codex accounts report through OpenAI, Claude accounts only when Anthropic
  // says so; keep the wording tied to the source that answered.
  if (account.usageLimited && !hasZero && !hasInlineLimit) lines.push(`  ${account.provider === "claude" ? "Anthropic" : "OpenAI"} reports a limit.`);
  return lines;
}

export function dashboardLines(go, cpa, updatedAt, now = Date.now(), { refreshMs = 60_000, configError, costs = { enabled: false } } = {}) {
  const lines = ["All percentages are remaining.  W = weekly · M = monthly", ""];
  if (configError) lines.push(configError, "");
  if (go?.enabled === false && cpa?.enabled === false && costs?.enabled === false) {
    return [...lines, "Set up opencode-usage", "All sources are disabled. No network requests are made.",
      "Create $XDG_CONFIG_HOME/opencode-usage/config.json (default ~/.config/opencode-usage/config.json).",
      "Enable opencodeGo, cliproxyapi or openaiProjectCosts and supply its credential via environment or an explicit secret file.",
      "See README for configuration examples. Reload the plugin after configuration changes."];
  }
  if (costs?.enabled !== false) {
    lines.push("OpenAI project spend (USD)");
    const month = new Date(now); month.setUTCDate(1); month.setUTCHours(0, 0, 0, 0);
    if (!costs?.ok || Date.parse(costs.periodStart) !== month.getTime()) lines.push(`  Unavailable: ${costs?.ok ? "no current-month value" : costs?.error ?? "loading"}`);
    else {
      const amount = Math.abs(costs.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 20 });
      lines.push(`  ${costs.amount < 0 ? "-" : ""}$${amount}${costs.stale ? " · stale" : ""}`,
        `  Period: ${new Date(costs.periodStart).toLocaleString(undefined, { timeZone: "UTC" })} to ${new Date(costs.periodEnd).toLocaleString(undefined, { timeZone: "UTC" })} (exclusive, UTC)`,
        `  Fetched: ${new Date(costs.observedAt).toLocaleString()}${costs.stale ? ` · refresh failed: ${costs.error}` : ""}`);
    }
    lines.push("");
  }
  const detail = (window) => {
    const reset = countdown(window.resetsAt, now);
    const limited = window.limited && window.left !== 0 ? " · rate-limited" : "";
    return `  ${windowText(window, "%")}${limited}    reset ${reset ?? "unknown"}${reset === "due" ? " (awaiting fresh quota)" : ""}`;
  };
  // Shorter intervals are omitted while a longer exhausted one holds the
  // account; the note keeps the omission visible instead of silent.
  const windowLines = (windows, line) => visibleWindows(windows).map(line);
  const heldLines = (windows) => {
    const blocking = blockingWindow(windows);
    if (!blocking || visibleWindows(windows).length === windows.length) return [];
    return [`  Held by the ${windowName(blocking)} limit — shorter windows omitted until it resets.`];
  };
  if (go?.enabled !== false) {
    lines.push("GO  OpenCode Go");
    if (!go?.ok) lines.push(`  Unavailable: ${go?.error ?? "loading"}`);
    else {
      const windows = goWindows(go);
      lines.push(...windowLines(windows, detail), ...heldLines(windows));
      if (!windows.length) lines.push("  No usage windows reported");
    }
  }
  if (cpa?.enabled !== false) {
    lines.push("", "CLIProxyAPI");
    if (!cpa?.ok) lines.push(`  Unavailable: ${cpa?.error ?? "loading"}`);
    else {
      const disabledCount = cpa.accounts.filter((account) => account.disabled).length;
      if (disabledCount) lines.push(`  ${disabledCount} of ${cpa.accounts.length} accounts disabled in CLIProxyAPI — excluded from routing; limits are still queried.`);
      const labels = accountLabels(cpa.accounts);
      cpa.accounts.forEach((account, index) => {
        const plan = account.plan ?? account.signals?.["X-Codex-Plan-Type"];
        const state = account.disabled ? "disabled" : account.blocked ? "quota-blocked" : account.cooldowns || account.usageLimited ? "throttled" : account.status || "active";
        // Claude and Codex accounts share one list; name the provider so the
        // different plan-like tags cannot be mistaken for one source.
        const tags = [state, plan, account.provider === "claude" ? "Claude" : undefined].filter(Boolean);
        lines.push("", `${labels[index]}  ${account.account}  [${tags.join(" · ")}]`);
        const windows = account.windows ?? capturedWindows(account);
        lines.push(...(windows.length ? [...windowLines(windows, detail), ...heldLines(windows)] : ["  Remaining quota unavailable — no usage windows returned"]));
        lines.push(...resetLines(account));
        lines.push(...accountRestrictionLines(account, windows));
        if (account.source === "captured") {
          const observed = account.observedAt ? ` · observed ${new Date(account.observedAt).toLocaleString()}` : "";
          lines.push(`  Source: captured headers (may be stale)${observed}`);
        }
        if (account.quotaError) lines.push(`  Live quota unavailable: ${account.quotaError}`);
      });
      if (!cpa.accounts.length) lines.push("  No accounts reported");
    }
    if (cpa?.ok && cpa.accounts.some((account) => account.source === "captured" && (account.windows ?? capturedWindows(account)).length)) {
      lines.push("", "~ marks a captured fallback that may be stale.");
    }
  }
  lines.push(updatedAt ? `Last fetched ${new Date(updatedAt).toLocaleTimeString()} · auto-refresh ${refreshMs / 1000}s` : "Fetching limits…");
  return lines;
}
