// Solid and OpenTUI are provided by the OpenCode host, not bundled here.
import { jsx } from "@opentui/solid/jsx-runtime";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, Show } from "solid-js";
import { adaptiveGroups, dashboardLines, footerAvailableWidth, resetActions, resetNoticeText, resetPanelRows } from "./model.js";
import { compactPercentageParts, percentageParts } from "./colors.js";
import { cachePath, claimRefresh, readSnapshot, waitForSnapshot, writeSnapshot } from "./cache.js";
import { configPath, loadConfig } from "./config.js";
import { createCollectors } from "./collectors.js";

const ROUTE = "opencode-usage.limits.dashboard";

export default {
  id: "opencode-usage",
  setup(ctx, dependencies = {}) {
    const { config, error: configError } = loadConfig();
    const cacheFile = cachePath(configPath());
    const { fetchGo, fetchClipProxy, fetchProjectCosts, fetchResetCredits, redeemReset } = createCollectors(config);
    const muted = ctx.theme.text.muted ?? ctx.theme.text.base;
    const colored = (text, compact = false) => (compact ? compactPercentageParts(text) : percentageParts(text)).map((part) =>
      jsx("span", { ...(part.color ? { style: { fg: part.color } } : {}), children: part.text }));
    const [state, setState] = createSignal({
      go: config.opencodeGo.enabled ? undefined : { enabled: false },
      cpa: config.cliproxyapi.enabled ? undefined : { enabled: false },
      costs: config.openaiProjectCosts.enabled ? { ok: false, error: "loading" } : { enabled: false },
      view: "dashboard",
    });
    let disposed = false;
    let pending;
    let resetsPending;
    let redeemPending;
    let previousRoute;
    const close = () => ctx.ui.router.navigate(previousRoute ?? { type: "home" });
    const open = () => {
      const current = ctx.ui.router.current();
      if (current.type !== "plugin" || current.name !== ROUTE) previousRoute = { ...current };
      ctx.ui.router.navigate({ type: "plugin", name: ROUTE });
      setState({ ...state(), view: "dashboard" });
      void refreshCosts();
    };
    const click = (action) => (event) => {
      if (event.button !== 0 || event.isDragging) return;
      event.stopPropagation?.();
      action();
    };
    const render = () => {
      const dimensions = useTerminalDimensions();
      const [width, setWidth] = createSignal();
      const padding = () => dimensions().width < 44 && ctx.ui.router.current().type === "session" ? 1 : 2;
      const measure = typeof Bun !== "undefined" && Bun.stringWidth ? Bun.stringWidth : (text) => text.length;
      // The full-width app slot is below the route, unlike prompt.footer,
      // which is inside the host's horizontal status row. Measure the slot's
      // allocated width (not its content) so tab rails do not skew the fit.
      return jsx(Show, {
        get when() { return ["home", "session"].includes(ctx.ui.router.current().type); },
        get children() {
          return jsx("box", {
            width: "100%", flexShrink: 0, flexDirection: "row", flexWrap: "wrap", onMouseDown: click(open),
            get paddingLeft() { return padding(); },
            get paddingRight() { return padding(); },
            onSizeChange() {
              const allocated = this.width;
              queueMicrotask(() => setWidth(allocated));
            },
            get children() {
              const { go, cpa } = state();
              return adaptiveGroups(go, cpa, footerAvailableWidth(width(), padding()), measure).map((part, index) =>
                jsx("text", {
                  fg: muted, wrapMode: "none", selectable: false, flexShrink: 0,
                  children: colored(`${index ? "  " : ""}${part}`, true),
                }));
            },
          });
        },
      });
    };
    const enabled = () => ({ go: config.opencodeGo.enabled, cpa: config.cliproxyapi.enabled });
    // Sharing off (cacheMs 0) means every process reads on its own, including
    // skipped writes, so nothing is left next to the configuration.
    const shared = () => Number.isInteger(config.cacheMs) && config.cacheMs > 0;
    const doRefresh = async (cached) => {
      const sources = enabled();
      const [go, cpa] = await Promise.all([
        cached?.go !== undefined ? cached.go : fetchGo(),
        cached?.cpa !== undefined ? cached.cpa : fetchClipProxy(),
      ]);
      const fresh = {};
      if (sources.go && cached?.go === undefined) fresh.go = go;
      if (sources.cpa && cached?.cpa === undefined) fresh.cpa = cpa;
      if (shared() && (fresh.go !== undefined || fresh.cpa !== undefined)) writeSnapshot(cacheFile, Date.now(), fresh);
      if (disposed) return;
      setState({ ...state(), go, cpa, updatedAt: cached?.fetchedAt ?? Date.now() });
    };
    const refresh = () => {
      if (pending) return pending;
      pending = (async () => {
        if (!shared()) return doRefresh(undefined);
        // Reuse the shared snapshot when another OpenCode process already read
        // it recently; only a missing or expired source costs a request.
        let cached = readSnapshot(cacheFile, Date.now(), config.cacheMs, enabled());
        if (!cached && config.opencodeGo.enabled && config.cliproxyapi.enabled) {
          // Nobody has a usable snapshot: let one process refresh while the
          // rest wait briefly for its result instead of all reading upstream.
          const release = claimRefresh(cacheFile, Date.now());
          if (release) { try { await doRefresh(cached); } finally { release(); } return; }
          cached = await waitForSnapshot(cacheFile, Date.now(), config.cacheMs, enabled()) ?? cached;
        }
        await doRefresh(cached);
      })().finally(() => { pending = undefined; });
      return pending;
    };
    const refreshCosts = () => fetchProjectCosts().then((costs) => {
      if (!disposed) setState({ ...state(), costs });
    });
    const refreshDashboard = () => { void refresh(); void refreshCosts(); };
    // The reset list is read only when the person opens it: it is a second
    // request per account and most sessions never spend a reset.
    const refreshResets = () => {
      if (resetsPending) return resetsPending;
      resetsPending = fetchResetCredits().then((resets) => {
        if (!disposed) setState({ ...state(), resets });
      }).finally(() => { resetsPending = undefined; });
      return resetsPending;
    };
    const redeemCredit = (action) => {
      if (redeemPending) return;
      // Spending cannot be undone, so a click asks first. A dialog that cannot
      // be shown (no host dialog) proceeds, because the click already said yes.
      const confirmed = Promise.resolve(ctx.ui.dialog?.confirm({
        title: "Use this reset?",
        message: `Spend one "${action.title ?? "Full reset"}" on ${action.account}. ` +
          "It reopens a spent window immediately and cannot be undone.",
        label: "Use reset",
      })).then((answer) => answer !== false, () => true);
      redeemPending = confirmed.then(async (ok) => {
        if (!ok || disposed) return;
        const result = await redeemReset(action.authIndex, action.creditID);
        if (disposed) return;
        setState({ ...state(), resetNotice: { kind: result?.ok ? "info" : "error", text: resetNoticeText(result, action.account) } });
        if (!result?.ok) return;
        // The shared snapshot still holds the spent windows, so this one read
        // is forced and its result replaces what every window shows.
        await doRefresh(undefined);
        await refreshResets();
      }).finally(() => { redeemPending = undefined; });
    };
    const openResets = () => {
      setState({ ...state(), view: "resets", resetNotice: undefined });
      void refreshResets();
    };
    const showDashboard = () => setState({ ...state(), view: "dashboard" });
    const back = () => (state().view === "resets" ? showDashboard() : close());
    const unregisterRoute = ctx.ui.router.register({
      name: ROUTE,
      render: () => {
        // One layer for both views: the handlers read the view when the key is
        // pressed, so switching does not need a second registration.
        ctx.keymap.layer(() => ({ commands: [
          { bind: "escape", run: back },
          { bind: "r", run: () => (state().view === "resets" ? void refreshResets() : refreshDashboard()) },
        ] }));
        const rows = () => {
          const value = state();
          if (value.view === "resets") return resetPanelRows(value.resets, value.resetNotice);
          return dashboardLines(value.go, value.cpa, value.updatedAt, Date.now(), {
            refreshMs: config.refreshMs, configError, costs: value.costs,
          }).map((text) => ({ text }));
        };
        const actions = () => {
          const value = state();
          const items = [{ label: "[Esc] Back", run: back }];
          if (value.view === "resets") items.push({ label: "[R] Refresh list", run: () => void refreshResets() });
          else {
            items.push({ label: "[R] Refresh", run: refreshDashboard });
            const resets = resetActions(value.cpa?.accounts);
            if (resets.length) items.push({ label: resets.length === 1 ? "Resets…" : `Resets (${resets.length})…`, run: openResets });
          }
          return items;
        };
        return jsx("box", {
          flexDirection: "column", width: "100%", height: "100%", padding: 1,
          children: [
            jsx("text", { fg: ctx.theme.text.base, children: config.openaiProjectCosts.enabled ? "Limits — quota and project spend" : "Limits — remaining quota" }),
            jsx("box", {
              flexDirection: "row", gap: 3, marginBottom: 1,
              children: jsx(For, {
                get each() { return actions(); },
                children: (action) => jsx("text", { fg: muted, onMouseDown: click(action.run), children: action.label }),
              }),
            }),
            jsx("scrollbox", { flexGrow: 1, children: jsx(For, {
              get each() { return rows(); },
              children: (row) => jsx("text", {
                fg: ctx.theme.text.base, wrapMode: "word", selectable: !row.action,
                ...(row.action ? { onMouseDown: click(() => redeemCredit(row.action)) } : {}),
                children: colored(row.text || " "),
              }),
            }) }),
          ],
        });
      },
    });
    ctx.keymap.layer(() => ({ mode: "global", commands: [{
      id: "opencode-usage.limits.open", title: "Show account limits", palette: true,
      slash: { name: "limits" }, run: open,
    }] }));
    const unmount = ctx.ui.slot({ append: "app", render });
    // Every OpenCode process starts at about the same time, so fixed intervals
    // would wake together and collide on refreshes. A per-process delay spreads
    // the first reads and keeps the phases apart afterwards.
    const jitter = () => Math.floor(((dependencies.random ?? Math.random)()) * config.refreshMs);
    let timer;
    const start = () => {
      timer = setInterval(() => void refresh(), config.refreshMs);
      timer.unref?.();
    };
    if (config.cacheMs > 0) setTimeout(() => { if (!disposed) { void refresh(); start(); } }, jitter()).unref?.();
    else { void refresh(); start(); }
    return () => {
      disposed = true;
      clearInterval(timer);
      unmount();
      unregisterRoute();
    };
  },
};
