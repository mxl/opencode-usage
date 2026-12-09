import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountLabels, adaptiveGroups, claudeWindows, codexWindows, compactLine, countdown, CREDIT_LABEL, dashboardLines,
  footerAvailableWidth, percentLeft, resetActions, resetNoticeText, resetPanelRows,
} from "./model.js";

const signals = {
  "X-Codex-Primary-Window-Minutes": "300",
  "X-Codex-Primary-Used-Percent": "82",
  "X-Codex-Primary-Reset-At": "1893456000",
  "X-Codex-Secondary-Window-Minutes": "10080",
  "X-Codex-Secondary-Used-Percent": "13",
};
const go = { ok: true, rolling: { left: 14 }, weekly: { left: 59 }, monthly: { left: 36 } };
const cpa = { ok: true, accounts: [
  { account: "adam@example.org", signals },
  { account: "chatgpt@one.org", disabled: true },
  { account: "chatgpt@two.org", signals: {} },
] };

test("remaining percentages never invent 100% for missing or malformed data", () => {
  for (const value of [undefined, null, "", "bad", Infinity]) assert.equal(percentLeft(value), undefined);
  assert.equal(percentLeft("82"), 18);
  assert.equal(percentLeft(120), 0);
  assert.equal(percentLeft(-10), 100);
});

test("only real windows appear, with remaining instead of used", () => {
  const windows = codexWindows(signals);
  assert.deepEqual(windows.map(({label, left}) => ({ label, left })), [{ label: "5h", left: 18 }, { label: "W", left: 87 }]);
  assert.equal(windows[0].resetsAt, "2030-01-01T00:00:00.000Z");
  assert.equal(codexWindows({ "X-Codex-Primary-Window-Minutes": "0" }).length, 0);
  assert.equal(codexWindows({ "X-Codex-Primary-Window-Minutes": "300" })[0].left, undefined);
});

test("captured Anthropic windows use the shared 5h and weekly buckets", () => {
  const signals = {
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
    "Anthropic-Ratelimit-Unified-5h-Reset": "1893456000",
    "Anthropic-Ratelimit-Unified-5h-Status": "allowed",
    "Anthropic-Ratelimit-Unified-7d-Utilization": "0.40",
    "Anthropic-Ratelimit-Unified-7d-Status": "rejected",
  };
  const windows = claudeWindows(signals);
  assert.deepEqual(windows.map(({label, left, limited}) => ({label, left, limited})), [{label:"5h", left:75, limited:false}, {label:"W", left:60, limited:true}]);
  assert.equal(windows[0].resetsAt, "2030-01-01T00:00:00.000Z");
  assert.equal(claudeWindows({}).length, 0);
  assert.equal(claudeWindows({ "Anthropic-Ratelimit-Unified-5h-Utilization": "0" })[0].left, 100);
});

test("labels use the first two local characters without deduplication or reserving GO", () => {
  const labels = accountLabels([...cpa.accounts, { account: "chatgpt@two.com" }, { account: "go@example.org" },
    { account: "g@example.org" }, { account: "@example.org" }, { account: "" }]);
  assert.deepEqual(labels, ["AD", "CH", "CH", "CH", "GO", "G", "?", "?"]);
});

test("bar uses fixed 5h:W:M triplets and dashes for absent windows", () => {
  assert.equal(compactLine(go, cpa), "GO 14:59:36  AD 18:87:-  CH -:-:-");
  assert.equal(compactLine({ ok: true, rolling: { limited: true, left: 0 } }, { ok: true, accounts: [] }), "GO 0:-:-  CPA empty");
  assert.equal(compactLine({ ok: true, weekly: { left: 59 } }, { ok: true, accounts: [] }), "GO -:59:-  CPA empty");
  assert.equal(compactLine({ ok: true }, { ok: true, accounts: [{ account: "failed@example.org", quotaError: "usage HTTP 403" }] }), "GO -:-:-  FA ?:?:?");
  assert.equal(compactLine({ ok: false }, { ok: false }), "GO ?:?:?  CPA ?");
});

test("GO account labels coexist with OpenCode Go in the bar and dashboard", () => {
  const accounts = { ok: true, accounts: [{ account: "go@example.org", windows: [{ label: "5h", left: 42 }] }] };
  assert.equal(compactLine(go, accounts), "GO 14:59:36  GO 42:-:-");
  assert.equal(adaptiveGroups(go, accounts, 1).join("  "), "GO 14  GO 42");
  assert.ok(dashboardLines(go, accounts).some((line) => line.includes("GO  go@example.org")));
});

test("adaptive bar switches all accounts at the exact full-line width", () => {
  const full = compactLine(go, cpa);
  assert.equal(adaptiveGroups(go, cpa, full.length).join("  "), full);
  assert.equal(adaptiveGroups(go, cpa, full.length + 1).join("  "), full);
  assert.equal(adaptiveGroups(go, cpa, full.length - 1).join("  "), "GO 14  AD 18  CH ?");
  assert.equal(adaptiveGroups(go, cpa, 1).length, 3);
});

test("a spent window shows its reset countdown instead of a zero", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const goSpent = { ok: true, rolling: { left: 14 }, weekly: { left: 59 }, monthly: { left: 0, resetsAt: "2030-01-03T07:00:00Z" } };
  const accounts = { ok: true, accounts: [
    { account: "spent@example.org", windows: [
      { label: "5h", left: 0, resetsAt: "2030-01-01T02:15:00Z" },
      { label: "W", left: 42, resetsAt: "2030-01-05T00:00:00Z" },
    ] },
    { account: "captured@example.org", source: "captured", windows: [{ label: "M", left: 0, resetsAt: "2030-01-03T00:00:00Z" }] },
  ] };
  assert.equal(compactLine(goSpent, accounts, now), "GO M:2d7h  SP 2h15m:42:-  CA -:-:2d~");
  // Narrow bar keeps the same rule: the blocking interval, not a smaller one.
  assert.equal(adaptiveGroups(goSpent, accounts, 1, undefined, now).join("  "), "GO 2d7h  SP 2h15m  CA 2d~");
  // Due or unreported resets keep the observed zero rather than inventing a wait.
  const noReset = { ok: true, accounts: [{ account: "stale@example.org", windows: [{ label: "5h", left: 0 }] }] };
  assert.equal(compactLine({ enabled: false }, noReset, now), "ST 0:-:-");
  const due = { ok: true, accounts: [{ account: "due@example.org", windows: [{ label: "5h", left: 0, resetsAt: "2029-12-31T23:59:00Z" }] }] };
  assert.equal(compactLine({ enabled: false }, due, now), "DU 0:-:-");
});

test("bar leaves disabled accounts to the dashboard and names an all-disabled set", () => {
  const accounts = { ok: true, accounts: [
    { account: "off@example.org", disabled: true, windows: [{ label: "5h", left: 40 }] },
  ] };
  assert.equal(compactLine({ enabled: false }, accounts), "CPA off");
  assert.equal(compactLine({ enabled: false }, { ok: true, accounts: [] }), "CPA empty");
  assert.equal(compactLine(go, accounts), "GO 14:59:36  CPA off");
  assert.ok(dashboardLines(go, accounts).some((line) => line.includes("5h:40%")));
});

test("with every account disabled the bar shows the nearest quota reset", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const accounts = { ok: true, accounts: [
    { account: "off-one@example.org", disabled: true, windows: [
      { label: "5h", left: 40, resetsAt: "2030-01-01T02:00:00Z" },
      { label: "W", left: 10, resetsAt: "2030-01-04T00:00:00Z" },
    ] },
    { account: "off-two@example.org", disabled: true, windows: [{ label: "M", left: 80, resetsAt: "2030-01-01T01:00:00Z" }] },
  ] };
  assert.equal(compactLine({ enabled: false }, accounts, now), "CPA 1h", "the soonest reset across every window wins");
  // Captured headers carry resets too, so the bar works before a live read.
  const captured = { ok: true, accounts: [
    { account: "off@example.org", disabled: true, source: "captured", signals: {
      "X-Codex-Primary-Window-Minutes": "300", "X-Codex-Primary-Used-Percent": "50",
      "X-Codex-Primary-Reset-At": String(Date.parse("2030-01-01T03:30:00Z") / 1000),
    } },
  ] };
  assert.equal(compactLine({ enabled: false }, captured, now), "CPA 3h30m");
  // Passive or unknown resets do not invent a countdown.
  const stale = { ok: true, accounts: [
    { account: "off@example.org", disabled: true, windows: [{ label: "5h", left: 40, resetsAt: "2029-12-31T00:00:00Z" }] },
    { account: "gone@example.org", disabled: true, windows: [{ label: "5h", left: 40 }] },
  ] };
  assert.equal(compactLine({ enabled: false }, stale, now), "CPA off");
  // A routable account keeps the per-account listing.
  const mixed = { ok: true, accounts: [
    { account: "on@example.org", windows: [{ label: "5h", left: 44 }] },
    { account: "off@example.org", disabled: true, windows: [{ label: "5h", left: 40, resetsAt: "2030-01-01T02:00:00Z" }] },
  ] };
  assert.equal(compactLine({ enabled: false }, mixed, now), "ON 44:-:-");
});

test("Claude accounts share the bar and are named in the dashboard", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const accounts = { ok: true, accounts: [
    { account: "codex@example.org", provider: "codex", windows: [{ label: "5h", left: 80 }, { label: "W", left: 55 }] },
    { account: "mledin89@example.org", provider: "claude", windows: [
      { label: "5h", left: 89, resetsAt: "2030-01-01T02:00:00Z" },
      { label: "W", left: 98, resetsAt: "2030-01-04T00:00:00Z" },
    ] },
  ] };
  assert.equal(compactLine({ enabled: false }, accounts, now), "CO 80:55:-  ML 89:98:-");
  const rows = dashboardLines({ enabled: false }, accounts, undefined, now);
  assert.ok(rows.includes("ML  mledin89@example.org  [active · Claude]"));
  assert.ok(rows.includes("CO  codex@example.org  [active]"));
  // A spent 5h window holds nothing shorter, so every interval still shows.
  const held = { ok: true, accounts: [{ account: "mledin89@example.org", provider: "claude", windows: [
    { label: "5h", left: 0, resetsAt: "2030-01-01T02:00:00Z" }, { label: "W", left: 98, resetsAt: "2030-01-04T00:00:00Z" },
  ] }] };
  assert.equal(compactLine({ enabled: false }, held, now), "ML 2h:98:-");
  assert.ok(dashboardLines({ enabled: false }, held, undefined, now).some((line) => line.includes("W:98%")));
});

test("an all-disabled set reports the nearest Anthropic reset too", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const accounts = { ok: true, accounts: [
    { account: "off@example.org", provider: "claude", disabled: true, source: "captured", signals: {
      "Anthropic-Ratelimit-Unified-5h-Utilization": "0.50",
      "Anthropic-Ratelimit-Unified-5h-Reset": String(Date.parse("2030-01-01T01:30:00Z") / 1000),
    } },
  ] };
  assert.equal(compactLine({ enabled: false }, accounts, now), "CPA 1h30m");
});

test("separate row reserves only its horizontal padding", () => {
  assert.equal(footerAvailableWidth(undefined), undefined);
  assert.equal(footerAvailableWidth(100), 96);
  assert.equal(footerAvailableWidth(30, 1), 28);
  assert.equal(footerAvailableWidth(3), 0);
});

test("a longer exhausted window hides shorter intervals in the bar and dashboard", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const windows = (spent) => [
    { label: "5h", left: 88, resetsAt: "2030-01-01T04:00:00Z" },
    { label: "W", left: 41, resetsAt: "2030-01-04T00:00:00Z" },
    { label: "M", left: 55, resetsAt: "2030-01-11T00:00:00Z" },
  ].map((window) => window.label === spent ? { ...window, left: 0 } : window);
  const account = (name, spent) => ({ ok: true, accounts: [{ account: name, windows: windows(spent) }] });

  // Monthly exhausted: 5h and W cannot be spent, so only the held window shows.
  const monthly = account("monthly@example.org", "M");
  assert.equal(compactLine({ enabled: false }, monthly, now), "MO M:10d");
  const rows = dashboardLines({ enabled: false }, monthly, undefined, now);
  assert.ok(rows.some((line) => line.includes("M:0%") && line.includes("reset 10d")));
  assert.ok(!rows.some((line) => line.includes("5h:88%") || line.includes("W:41%")));
  assert.ok(rows.includes("  Held by the monthly limit — shorter windows omitted until it resets."));

  // Weekly exhausted: only the shorter 5h window drops out.
  const weekly = account("weekly@example.org", "W");
  assert.equal(compactLine({ enabled: false }, weekly, now), "WE W:3d M:55");
  const weeklyRows = dashboardLines({ enabled: false }, weekly, undefined, now);
  assert.ok(!weeklyRows.some((line) => line.includes("5h:88%")));
  assert.ok(weeklyRows.some((line) => line.includes("M:55%")));

  // A spent 5h window holds nothing shorter, so every interval still shows.
  const shortest = account("shortest@example.org", "5h");
  assert.equal(compactLine({ enabled: false }, shortest, now), "SH 4h:41:55");
  assert.ok(!dashboardLines({ enabled: false }, shortest, undefined, now).some((line) => line.includes("Held by")));

  // GO follows the same rule.
  const goMonthly = { ok: true, rolling: { left: 90 }, weekly: { left: 70 }, monthly: { left: 0, resetsAt: "2030-01-11T00:00:00Z" } };
  assert.equal(compactLine(goMonthly, { enabled: false }, now), "GO M:10d");
  const goRows = dashboardLines(goMonthly, { enabled: false }, undefined, now);
  assert.ok(!goRows.some((line) => line.includes("5h:90%") || line.includes("W:70%")));
  assert.ok(goRows.includes("  Held by the monthly limit — shorter windows omitted until it resets."));
});

test("short bar shows the blocking interval instead of a smaller usable one", () => {
  const accounts = { ok: true, accounts: [
    { account: "weekly@example.org", windows: [{ label: "M", left: 0 }, { label: "W", left: 63 }] },
    { account: "monthly@example.org", windows: [{ label: "M", left: 100 }], source: "captured" },
    { account: "other@example.org", windows: [{ label: "W", left: 0 }, { label: "90m", left: 88 }] },
    { account: "unknown@example.org", windows: [{ label: "5h" }, { label: "W", left: 50 }] },
  ] };
  assert.equal(adaptiveGroups({ ok: true, weekly: { left: 72 }, monthly: { left: 0 } }, accounts, 1).join("  "),
    "GO 0  WE 0  MO 100~  OT 0  UN ?");
  assert.equal(adaptiveGroups({ enabled: false }, { enabled: false }, 1).join(""), "Limits · /limits setup");
});

test("zero remaining explains quota restrictions without redundant causes", () => {
  const goLimited = { ok: true, rolling: { left: 0, limited: true } };
  const account = {
    account: "blocked@example.org",
    blocked: true,
    plan: "plus",
    cooldowns: 3,
    cooldownReasons: ["credential_quota", "credential_quota", "quota"],
    usageLimited: true,
    usageLimitReasons: ["allowed=false", "limit_reached=true"],
    windows: [{ label: "5h", left: 0 }],
  };
  const cpaLimited = { ok: true, accounts: [account] };
  const compact = compactLine(goLimited, cpaLimited);
  assert.equal(compact, "GO 0:-:-  BL 0:-:-");
  assert.ok(!compact.includes("!"));
  const dashboard = dashboardLines(goLimited, cpaLimited).join("\n");
  assert.ok(!dashboard.includes("!"));
  assert.ok(dashboard.includes("[quota-blocked · plus]"));
  assert.ok(!dashboard.includes("rate-limited"));
  assert.ok(!dashboard.includes("Cause:"));
  assert.ok(!dashboard.includes("OpenAI reports a limit"));
  assert.ok(!dashboard.includes("limit_reached=true"));
  assert.ok(!dashboard.includes("allowed=false"));
});

test("window rate limits appear inline only when remaining is nonzero or unknown", () => {
  const goLimited = { ok: true, rolling: { left: 0, limited: true }, weekly: { left: 42, limited: true }, monthly: { limited: true } };
  const accounts = { ok: true, accounts: [{ account: "limited@example.org", usageLimited: true, windows: [
    { label: "5h", left: 0, limited: true }, { label: "W", left: 12, limited: true }, { label: "M", limited: true },
  ] }] };
  const rows = dashboardLines(goLimited, accounts);
  assert.equal(rows.filter((line) => line.includes("rate-limited")).length, 4);
  assert.equal(rows.filter((line) => line.includes("5h:0%")).length, 2);
  assert.ok(rows.filter((line) => line.includes("5h:0%")).every((line) => !line.includes("rate-limited")));
  for (const value of ["W:42%", "W:12%", "M:?"]) assert.ok(rows.some((line) => line.includes(`${value} · rate-limited`)));
  assert.ok(!rows.some((line) => line.includes("Cause:") || line.includes("OpenAI reports a limit")));
});

test("account status and live limit warning reflect visible explanations", () => {
  const accounts = { ok: true, accounts: [
    { account: "disabled@example.org", disabled: true, blocked: true, plan: "plus", usageLimited: true, windows: [{ label: "5h", left: 0 }] },
    { account: "blocked@example.org", blocked: true, plan: "plus", windows: [] },
    { account: "limited@example.org", usageLimited: true, usageLimitReasons: ["allowed=false", "limit_reached=true"], windows: [{ label: "5h", left: 40 }] },
    { account: "unknown@example.org", usageLimited: true, windows: [{ label: "W" }] },
    { account: "empty@example.org", usageLimited: true, windows: [] },
    { account: "inline@example.org", usageLimited: true, windows: [{ label: "W", left: 20, limited: true }] },
    { account: "zero@example.org", usageLimited: true, windows: [{ label: "5h", left: 30 }, { label: "W", left: 0 }] },
  ] };
  const rows = dashboardLines({ enabled: false }, accounts);
  assert.ok(rows.includes("DI  disabled@example.org  [disabled · plus]"));
  assert.ok(rows.includes("BL  blocked@example.org  [quota-blocked · plus]"));
  assert.ok(rows.includes("LI  limited@example.org  [throttled]"));
  assert.equal(rows.filter((line) => line === "  OpenAI reports a limit.").length, 3);
  assert.ok(!rows.some((line) => /allowed=false|limit_reached=true|CLIProxyAPI marks/.test(line)));
});

test("only completely known quota-only cooldowns are hidden by a visible zero", () => {
  const make = (cooldowns, cooldownReasons, windows) => dashboardLines({ enabled: false }, { ok: true, accounts: [
    { account: "test@example.org", cooldowns, cooldownReasons, windows },
  ] }).join("\n");
  const zero = [{ label: "5h", left: 0 }];
  const nonzero = [{ label: "5h", left: 25 }];
  assert.ok(!make(3, ["credential_quota", "quota", "quota"], zero).includes("active cooldown"));
  assert.ok(make(3, ["credential_quota", "quota", "quota"], nonzero).includes("3 active cooldowns — credential quota, quota limit ×2"));
  assert.ok(make(2, ["quota", "rate_limit"], zero).includes("2 active cooldowns — quota limit, rate limit"));
  assert.ok(make(2, ["quota"], zero).includes("2 active cooldowns — quota limit, other cooldown"));
  assert.ok(make(1, [], zero).includes("1 active cooldown — other cooldown"));
  assert.ok(make(1, ["custom_reason"], zero).includes("1 active cooldown — custom reason"));
  assert.ok(make(1, ["quota"], [{ label: "5h" }]).includes("1 active cooldown — quota limit"));
  assert.ok(make(1, ["quota"], []).includes("1 active cooldown — quota limit"));
});

test("countdowns carry correctly and do not claim replenishment", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(countdown("2030-01-01T02:15:00Z", now), "2h15m");
  assert.equal(countdown("2030-01-01T23:59:59Z", now), "1d");
  assert.equal(countdown("2029-12-31T23:59:59Z", now), "due");
  assert.equal(countdown("bad", now), undefined);
});

test("dashboard includes every identity, status and reset without unnecessary source caveats", () => {
  const text = dashboardLines(go, cpa, Date.now()).join("\n");
  for (const account of cpa.accounts) assert.ok(text.includes(account.account));
  assert.ok(text.indexOf("CH  chatgpt@one.org") < text.indexOf("CH  chatgpt@two.org"));
  assert.ok(text.includes("[disabled]"));
  assert.ok(text.includes("Remaining quota unavailable"));
  assert.ok(!text.includes("may be stale"));
  assert.ok(text.includes("5h:18%"));
});

test("reset due warning stays inline and fetching status is retained", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const rows = dashboardLines({ ok: true, rolling: { left: 0, resetsAt: "2029-12-31T23:59:00Z" } }, { enabled: false }, undefined, now);
  assert.ok(rows.some((line) => line.includes("reset due (awaiting fresh quota)")));
  assert.ok(!rows.some((line) => line.startsWith("Reset due does not")));
  assert.equal(rows.at(-1), "Fetching limits…");
  assert.ok(dashboardLines(go, { enabled: false }, now, now, { refreshMs: 30_000 }).at(-1).includes("auto-refresh 30s"));
});

test("the percent sign is dashboard-only", () => {
  assert.ok(!compactLine(go, cpa).includes("%"));
  assert.ok(dashboardLines(go, cpa).some((line) => line.includes("5h:18%")));
  assert.ok(dashboardLines(go, cpa).some((line) => line.includes("GO")) && dashboardLines(go, cpa).some((line) => line.includes("5h:14%")));
});

test("only an account with a banked reset offers a reset button", () => {
  const accounts = [
    { account: 'rich@example.org', authIndex: 'rich', resets: { available: 2, applicable: 0 } },
    { account: 'pending@example.org', authIndex: 'pending', resets: { available: 1 } },
    { account: 'none@example.org', authIndex: 'none', resets: { available: 0, applicable: 0 } },
    { account: 'unknown@example.org', authIndex: 'unknown' },
    { account: 'noindex@example.org', resets: { available: 1 } },
  ];
  assert.deepEqual(resetActions(accounts).map(({ authIndex, label }) => ({ authIndex, label })), [
    { authIndex: 'rich', label: CREDIT_LABEL },
    { authIndex: 'pending', label: CREDIT_LABEL },
  ]);
  assert.deepEqual(resetActions(undefined), []);
});

test("the reset panel lists each credit with its own clickable row", () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  const rows = resetPanelRows({ ok: true, entries: [
    { label: 'rich@example.org', authIndex: 'rich', credits: [
      { id: 'credit-1', title: 'Full reset', expiresAt: '2030-01-20T00:00:00Z' },
      { id: 'credit-2', title: 'Full reset', expiresAt: '2029-12-31T00:00:00Z' },
    ] },
    { label: 'broken@example.org', authIndex: 'broken', error: 'request failed', credits: [] },
    { label: 'empty@example.org', authIndex: 'empty', credits: [] },
  ] }, undefined, now);
  const text = rows.map((row) => row.text);
  assert.ok(text.includes('  rich@example.org — 2 resets available'));
  assert.ok(text.includes('  broken@example.org — reset list unavailable: request failed'));
  assert.ok(text.includes('  empty@example.org — no resets available'));
  assert.ok(text.includes(`    ${CREDIT_LABEL} Full reset · expires in 19d  rich@example.org`));
  assert.ok(text.includes(`    ${CREDIT_LABEL} Full reset · expired  rich@example.org`), 'an expired credit is named, not given a fake wait');
  assert.deepEqual(rows.filter((row) => row.action).map((row) => row.action), [
    { type: 'redeem', authIndex: 'rich', creditID: 'credit-1', account: 'rich@example.org', title: 'Full reset' },
    { type: 'redeem', authIndex: 'rich', creditID: 'credit-2', account: 'rich@example.org', title: 'Full reset' },
  ], 'the click carries the exact credit id and its credential');
  assert.ok(text.some((line) => line.includes('Loading available resets…')) === false);
  assert.ok(resetPanelRows(undefined).some((row) => row.text === 'Loading available resets…'));
  assert.ok(resetPanelRows({ ok: false, error: 'request failed' }).some((row) => row.text === 'Unavailable: request failed'));
  assert.ok(resetPanelRows({ ok: true, entries: [] }).some((row) => row.text === 'No Codex accounts reported'));
  assert.ok(text.some((line) => line.includes('permanent')));
});

test("reset notices and refusals are worded without inventing a success", () => {
  assert.ok(resetPanelRows({ ok: true, entries: [] }, { kind: 'info', text: 'reset applied to 1 window on rich@example.org' })
    .some((row) => row.text.startsWith('✓ reset applied to 1 window')));
  assert.ok(resetPanelRows({ ok: true, entries: [] }, { kind: 'error', text: 'x' }).some((row) => row.text.startsWith('! ')));
  assert.equal(resetNoticeText({ ok: true, windows: 2 }, 'rich@example.org'), 'reset applied to 2 windows on rich@example.org · refreshing quota');
  assert.equal(resetNoticeText({ ok: true }), 'reset applied · refreshing quota');
  assert.equal(resetNoticeText({ ok: false, code: 'noCredit' }, 'rich@example.org'), 'that reset is no longer available');
  assert.equal(resetNoticeText({ ok: false, code: 'alreadyRedeemed' }), 'that reset was already used');
  assert.equal(resetNoticeText({ ok: false, code: 'somethingNew' }), 'reset refused (somethingNew)');
  assert.equal(resetNoticeText({ ok: false, error: 'request failed' }), 'reset failed: request failed');
  assert.equal(resetNoticeText(undefined), 'reset refused (unknown)');
});
