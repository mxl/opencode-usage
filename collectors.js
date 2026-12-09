import { stripVTControlCharacters } from "node:util";
import { readCredential } from "./config.js";

// Provider-controlled display fields must not inject terminal controls or rows.
export function displayText(value) {
  return stripVTControlCharacters(String(value ?? ""))
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .slice(0, 256).trim();
}
import { percentLeft } from "./model.js";
import {
  claudeQuotaRequest, consumeResetRequest, parseClaudeUsageResponse, parseConsumeResetResponse,
  parseResetCreditsResponse, parseUsageResponse, quotaRequest, resetCreditsRequest,
} from "./quota.js";

// Errors from fetch, response bodies, JSON parsing and file reads may contain
// secrets. Only locally generated, bounded error categories leave collectors.
function safeError(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "request timed out";
  return "request failed";
}

async function mapAccounts(files, collect) {
  const results = new Array(files.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    while (index < files.length) {
      const current = index++;
      results[current] = await collect(files[current]);
    }
  }));
  return results;
}

export function createCollectors(config, dependencies = {}) {
  const fetcher = dependencies.fetch ?? globalThis.fetch;
  const credential = (key, file) => readCredential(key, file, dependencies);
  const redeemRequestID = dependencies.uuid ?? (() => globalThis.crypto.randomUUID());
  async function getJSON(url, headers, options = {}) {
    const response = await fetcher(url, { ...options, headers, redirect: "error", signal: AbortSignal.timeout(config.timeoutMs) });
    if (!response.ok) return { error: `HTTP ${Number.isInteger(response.status) ? response.status : "error"}` };
    return { body: await response.json() };
  }
  // Management access is needed by both a source read and a deliberate reset,
  // so it is resolved per call rather than captured at startup.
  function management() {
    if (!config.cliproxyapi.enabled) return undefined;
    const password = credential("CLIPROXY_MANAGEMENT_PASSWORD", config.cliproxyapi.managementPasswordFile);
    return password ? { password, base: config.cliproxyapi.baseUrl } : undefined;
  }
  async function apiCall(access, request) {
    const response = await getJSON(`${access.base}/v8/management/requests/api-call`, {
      authorization: `Bearer ${access.password}`, "Content-Type": "application/json",
    }, { method: "POST", body: JSON.stringify(request) });
    if (response.error) throw new Error(response.error);
    return response.body;
  }
  async function fetchGo() {
    if (!config.opencodeGo.enabled) return { enabled: false };
    const key = credential("OPENCODE_GO_API_KEY", config.opencodeGo.apiKeyFile);
    if (!key) return { ok: false, error: "missing API key" };
    try {
      const result = await getJSON("https://opencode.ai/zen/go/v1/usage", { authorization: `Bearer ${key}` });
      if (result.error) return { ok: false, error: result.error };
      const usage = result.body?.usage;
      if (!usage || typeof usage !== "object") return { ok: false, error: "no usage" };
      const window = (name) => {
        const entry = usage[name];
        return entry ? { left: percentLeft(entry.percent), limited: entry.status === "rate-limited", resetsAt: entry.resetsAt } : undefined;
      };
      return { ok: true, rolling: window("rolling"), weekly: window("weekly"), monthly: window("monthly") };
    } catch (error) { return { ok: false, error: safeError(error) }; }
  }
  async function fetchClipProxy() {
    if (!config.cliproxyapi.enabled) return { enabled: false };
    const access = management();
    if (!access) return { ok: false, error: "missing management password" };
    const { base } = access;
    try {
      const result = await getJSON(`${base}/v8/management/credentials`, { authorization: `Bearer ${access.password}` });
      if (result.error) return { ok: false, error: result.error };
      if (!Array.isArray(result.body?.files)) return { ok: false, error: "no account data" };
      // Disabled credentials keep their limits worth watching: the dashboard
      // lists every enabled provider's account, and CLIProxyAPI still answers
      // quota reads addressed to a specific auth index. The bar filters
      // disabled accounts out later.
      const wanted = Object.entries(config.cliproxyapi.providers ?? { codex: true, claude: false })
        .filter(([, enabled]) => enabled).map(([provider]) => provider);
      const files = result.body.files.filter((file) => file && wanted.includes(file.provider ?? file.type));
      const accounts = await mapAccounts(files, async (file) => {
        const provider = file.provider ?? file.type;
        const account = {
          account: displayText(file.account ?? file.email ?? file.name ?? "?") || "?", provider,
          // Kept so a later reset can address this credential again; never shown.
          authIndex: file.auth_index ?? file.authIndex,
          status: displayText(file.status),
          disabled: Boolean(file.disabled), blocked: Boolean(file.quota_blocked),
          cooldowns: Array.isArray(file.cooldowns) ? file.cooldowns.length : 0,
          cooldownReasons: Array.isArray(file.cooldowns) ? file.cooldowns.map((item) => item?.reason ?? item?.code).filter((reason) => typeof reason === "string").map(displayText) : [],
          signals: Object.fromEntries(Object.entries(file.quota?.signals ?? {}).map(([key, value]) => [key, displayText(value)])),
          source: "captured", observedAt: file.quota?.observed_at,
        };
        try {
          const usage = provider === "claude"
            ? parseClaudeUsageResponse(await apiCall(access, claudeQuotaRequest(file)))
            : parseUsageResponse(await apiCall(access, quotaRequest(file)));
          return { ...account, ...usage, plan: displayText(usage.plan), source: "live", observedAt: new Date().toISOString() };
        } catch (error) { return { ...account, quotaError: safeError(error) }; }
      });
      accounts.sort((a, b) => a.account.localeCompare(b.account));
      return { ok: true, accounts };
    } catch (error) { return { ok: false, error: safeError(error) }; }
  }
  // Reset credits are spent deliberately, so they are listed only when the
  // dashboard opens them and the selection is remembered for the click that
  // follows. A read never spends anything.
  let creditsPending;
  function loadResetCredits(credentialFiles) {
    if (creditsPending) return creditsPending;
    creditsPending = (async () => {
      const access = management();
      if (!access) return { ok: false, error: "missing management password" };
      const entries = await Promise.all(credentialFiles.map(async (file) => {
        const where = { authIndex: file.auth_index ?? file.authIndex, label: displayText(file.account ?? file.email ?? "?") || "?" };
        try { return { ...where, ...parseResetCreditsResponse(await apiCall(access, resetCreditsRequest(file))) }; }
        catch (error) { return { ...where, error: safeError(error), credits: [] }; }
      }));
      return { ok: true, entries };
    })().finally(() => { creditsPending = undefined; });
    return creditsPending;
  }
  async function fetchResetCredits() {
    if (!config.cliproxyapi.enabled) return { enabled: false };
    const access = management();
    if (!access) return { ok: false, error: "missing management password" };
    try {
      const result = await getJSON(`${access.base}/v8/management/credentials`, { authorization: `Bearer ${access.password}` });
      if (result.error) return { ok: false, error: result.error };
      const files = Array.isArray(result.body?.files) ? result.body.files.filter((file) => file && (file.provider ?? file.type) === "codex") : [];
      return await loadResetCredits(files);
    } catch (error) { return { ok: false, error: safeError(error) }; }
  }
  // Only an explicitly requested redemption reaches the provider. The caller
  // supplies the credit id it displayed, so a stale list cannot pick another
  // credit, and the idempotency key keeps a repeated click free.
  async function redeemReset(authIndex, creditID) {
    if (!config.cliproxyapi.enabled) return { ok: false, error: "CLIProxyAPI is disabled" };
    const access = management();
    if (!access) return { ok: false, error: "missing management password" };
    try {
      return parseConsumeResetResponse(await apiCall(access, consumeResetRequest({ auth_index: authIndex }, creditID, redeemRequestID())));
    } catch (error) { return { ok: false, error: safeError(error) }; }
  }
  let costPending;
  let lastCost;
  function fetchProjectCosts() {
    if (!config.openaiProjectCosts.enabled) return Promise.resolve({ enabled: false });
    if (costPending) return costPending;
    costPending = (async () => {
      let error;
      const token = credential("OPENAI_PROJECT_COSTS_TOKEN", config.openaiProjectCosts.tokenFile);
      if (!token) error = "missing broker token";
      else try {
        const result = await getJSON(config.openaiProjectCosts.endpoint, { authorization: `Bearer ${token}` }, { method: "GET" });
        if (result.error) error = result.error;
        else {
          const { amount, currency, periodStart, periodEnd, observedAt } = result.body ?? {};
          const utc = (value) => {
            if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return false;
            const time = Date.parse(value);
            if (!Number.isFinite(time)) return false;
            const normalized = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = "") => `.${fraction.padEnd(3, "0")}Z`);
            return new Date(time).toISOString() === normalized;
          };
          const now = (dependencies.now ?? Date.now)();
          const start = new Date(now); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
          // Allow modest broker/client clock skew without accepting an arbitrary future cutoff.
          if (typeof amount !== "number" || !Number.isFinite(amount) || currency !== "USD" ||
              !utc(periodStart) || !utc(periodEnd) || !utc(observedAt) || Date.parse(periodStart) !== start.getTime() ||
              Date.parse(periodEnd) <= start.getTime() || Date.parse(periodEnd) > now + 300_000 ||
              Date.parse(observedAt) < Date.parse(periodEnd)) error = "invalid cost response";
          else return lastCost = { ok: true, amount, currency, periodStart, periodEnd, observedAt };
        }
      } catch (caught) { error = safeError(caught); }
      const now = (dependencies.now ?? Date.now)();
      const start = new Date(now); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
      if (lastCost && Date.parse(lastCost.periodStart) === start.getTime()) return { ...lastCost, stale: true, error };
      lastCost = undefined;
      return { ok: false, error };
    })().finally(() => { costPending = undefined; });
    return costPending;
  }
  return { fetchGo, fetchClipProxy, fetchProjectCosts, fetchResetCredits, redeemReset };
}
