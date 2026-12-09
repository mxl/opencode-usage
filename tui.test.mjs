import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import * as model from "./model.js";
import { compactPercentageParts, percentageParts } from "./colors.js";
import { createCollectors } from "./collectors.js";
import { cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot } from "./cache.js";
import { configPath, validateConfig } from "./config.js";

test("click and command open dashboard; back preserves session; refresh and cleanup work", async () => {
  const slots = [];
  const layers = [];
  let terminalWidth = 200;
  let route = { type: "session", sessionID: "test-session" };
  let registered;
  let routeRemoved = false;
  let requests = 0;
  let goUsed = 20;
  const context = vm.createContext({
    ...model, compactPercentageParts, percentageParts, Date, Promise, AbortSignal, queueMicrotask,
    cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot, configPath,
    loadConfig: () => ({ config: validateConfig({ cacheMs: 0, opencodeGo: { enabled: true }, cliproxyapi: { enabled: true } }) }),
    createCollectors: (config) => createCollectors(config, { env: { OPENCODE_GO_API_KEY: 'fake-test-key', CLIPROXY_MANAGEMENT_PASSWORD: 'fake-test-key' }, fetch: (...args) => context.fetch(...args) }),
    jsx: (type, props) => ({ type, props }), For: 'For', Show: 'Show',
    useTerminalDimensions: () => () => ({ width: terminalWidth, height: 30 }),
    createSignal: (initial) => { let value = initial; return [() => value, (next) => { value = next; }]; },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    // A shared cache never delays the first read when the fixture opts out;
    // keep the scheduler available for setups that do share.
    setTimeout: (callback) => { callback(); return { unref() {} }; }, clearTimeout() {},
    fetch: async (url, options) => {
      // Never reach the real local broker from a fixture.
      if (url === 'http://127.0.0.1:4097/v1/openai/project-costs') throw new Error('network disabled for fixture');
      requests++;
      if (url.includes('/requests/api-call')) {
        const request = JSON.parse(options.body);
        assert.equal(request.method, 'GET');
        assert.ok(['test-index', 'other-index'].includes(request.authIndex));
        assert.equal(request.header.Authorization, 'Bearer $TOKEN$');
        return { ok: true, json: async () => ({ status_code: 200, body: JSON.stringify({rate_limit:{primary_window:{used_percent:request.authIndex === 'test-index' ? 95 : 12,limit_window_seconds:18000}}}) }) };
      }
      return { ok: true, json: async () => url.includes('/credentials')
        ? { files: [{ account: 'test@example.org', provider: 'codex', auth_index: 'test-index', disabled: false, quota: { signals: {} } }, { account: 'other@example.org', provider: 'codex', auth_index: 'other-index', disabled: false, quota: { signals: {} } }] }
        : { usage: { rolling: { percent: goUsed, resetsAt: '2030-01-01T00:00:00Z' } } } };
    },
  });
  const source = readFileSync(new URL('./tui.js', import.meta.url), 'utf8')
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '').replace('export default {', 'globalThis.plugin = {');
  vm.runInContext(source, context);
  const ctx = {
    theme: { text: { base: 'white', muted: 'gray' } },
    keymap: { layer: (factory) => layers.push(factory()) },
    ui: {
      slot: (claim) => { const slot = { claim, removed: false }; slots.push(slot); return () => { slot.removed = true; }; },
      router: {
        register: (definition) => { registered = definition; return () => { routeRemoved = true; }; },
        current: () => route,
        navigate: (next) => { route = next; },
      },
    },
  };
  const dispose = context.plugin.setup(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slots.length, 1);
  assert.equal(slots[0].claim.append, 'app', 'app slot is below the route, outside the prompt status row');
  const visibility = slots[0].claim.render({});
  assert.equal(visibility.props.when, true, 'session route displays the bar');
  const bar = visibility.props.children;
  assert.equal(bar.props.width, '100%', 'bar measures the allocated app-slot width, not its content');
  assert.equal(bar.props.paddingLeft, 2);
  assert.equal(bar.props.paddingRight, 2);
  const setSlotWidth = async (width) => {
    bar.props.onSizeChange.call({ width });
    await new Promise((resolve) => queueMicrotask(resolve));
  };
  await setSlotWidth(200);
  assert.ok(bar.props.children.flatMap((child) => child.props.children.map((span) => span.props.children)).join('').includes('GO 80:-:-'));
  assert.equal(bar.props.children.length, 3, 'each account remains a separate wrapping group');
  const lastAccount = bar.props.children[2].props.children;
  assert.equal(lastAccount.map((span) => span.props.children).join(''), '  TE 5:-:-');
  assert.equal(lastAccount.find((span) => span.props.children === '5').props.style.fg, '#ff6b6b');
  assert.equal(bar.props.flexWrap, 'wrap');
  const slotCount = slots.length;
  const text = () => bar.props.children.flatMap((child) => child.props.children.map((span) => span.props.children)).join('');
  const full = text();
  // The app slot can be narrower than the terminal (e.g. a vertical tab rail).
  // Only its two columns of padding on each side are reserved.
  await setSlotWidth(full.length - 1 + 4);
  assert.equal(text(), 'GO 80  OT 88  TE 5');
  assert.equal(bar.props.children[2].props.children.find((span) => span.props.children === '5').props.style.fg, '#ff6b6b');
  await setSlotWidth(full.length + 4);
  assert.equal(text(), full, 'full layout returns once the terminal widens again');
  terminalWidth = 20;
  assert.equal(bar.props.paddingLeft, 1, 'narrow session padding matches the host');
  assert.equal(bar.props.paddingRight, 1);
  await setSlotWidth(20);
  assert.equal(bar.props.children.length, 3, 'narrow layout retains whole account groups');
  assert.equal(slots.length, slotCount, 'resizing does not remount slots');
  terminalWidth = 200;
  await setSlotWidth(200);
  route = { type: 'home' };
  assert.equal(visibility.props.when, true, 'home route displays the bar');
  terminalWidth = 20;
  assert.equal(bar.props.paddingLeft, 2, 'home footer uses two-column padding');
  terminalWidth = 200;
  route = { type: 'session', sessionID: 'test-session' };
  const click = bar.props.onMouseDown;
  click({ button: 2 });
  assert.equal(route.type, 'session');
  click({ button: 0, isDragging: true });
  assert.equal(route.type, 'session');
  click({ button: 0 });
  assert.equal(route.name, 'opencode-usage.limits.dashboard');
  assert.equal(visibility.props.when, false, 'bar is hidden on plugin routes');
  const page = registered.render();
  assert.equal(page.props.children[0].props.children, 'Limits — remaining quota');
  const commands = layers.at(-1).commands;
  commands.find(({bind}) => bind === 'escape').run();
  assert.equal(route.sessionID, 'test-session');
  layers[0].commands[0].run();
  assert.equal(route.type, 'plugin');
  goUsed = 91;
  commands.find(({bind}) => bind === 'r').run();
  commands.find(({bind}) => bind === 'r').run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 8, 'concurrent refreshes should coalesce');
  assert.equal(slots.length, slotCount, 'refreshing does not remount slots');
  assert.equal(text(), 'GO 9:-:-  OT 88:-:-  TE 5:-:-', 'mounted bar reflects fresh quota; wide terminal stays full');
  assert.equal(bar.props.children[0].props.children.find((span) => span.props.children === '9').props.style.fg, '#ff6b6b');
  const rows = page.props.children[2].props.children.props.each.map((row) => row.text);
  assert.ok(rows.some((row) => row.includes('test@example.org')));
  assert.ok(rows.some((row) => row.includes('5h:5%')));
  assert.ok(!rows.some((row) => row.includes('Source: live usage endpoint')));
  dispose();
  assert.ok(slots.every(({removed}) => removed));
  assert.ok(routeRemoved);
});

test('project spend fetches only on open and manual refresh, never startup or timer', async () => {
  let timer, routeDefinition, globalCommands, dashboardCommands;
  let costCalls = 0;
  let release;
  const context = vm.createContext({
    ...model, compactPercentageParts, percentageParts, Date, Promise,
    cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot, configPath,
    loadConfig: () => ({config:validateConfig({openaiProjectCosts:{enabled:true,endpoint:'https://example.org/v1/openai/project-costs'}})}),
    createCollectors: () => ({fetchGo:async () => ({enabled:false}),fetchClipProxy:async () => ({enabled:false}),fetchProjectCosts:() => {
      costCalls++;
      return new Promise(resolve => { release = resolve; });
    }}),
    jsx:(type,props) => ({type,props}), For:'For', useTerminalDimensions:() => () => ({width:100}),
    createSignal:(initial) => {let value=initial; return [() => value, next => {value=next;}];},
    setInterval:(callback) => {timer=callback; return {unref(){}};}, clearInterval(){},
    setTimeout:(callback) => {callback(); return {unref(){}};}, clearTimeout(){},
  });
  const source = readFileSync(new URL('./tui.js', import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?;\s*$/gm,'').replace('export default {','globalThis.plugin = {');
  vm.runInContext(source,context);
  const dispose = context.plugin.setup({theme:{text:{base:'white'}}, keymap:{layer:factory => {
    const layer = factory(); if (layer.mode === 'global') globalCommands = layer.commands; else dashboardCommands = layer.commands;
  }}, ui:{slot:() => () => {},router:{current:() => ({type:'home'}),navigate(){},register:definition => {routeDefinition=definition; return () => {};}}}});
  await new Promise(resolve => setImmediate(resolve));
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(costCalls,0);
  globalCommands[0].run();
  assert.equal(costCalls,1);
  assert.equal(routeDefinition.render().props.children[0].props.children, 'Limits — quota and project spend');
  release({ok:false,error:'request failed'});
  await new Promise(resolve => setImmediate(resolve));
  dashboardCommands.find(command => command.bind === 'r').run();
  assert.equal(costCalls,2);
  release({ok:false,error:'request failed'});
  dispose();
});

test('processes loading the plugin together share one quota read', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-usage-tui-'));
  const configFile = join(directory, 'opencode-usage', 'config.json');
  mkdirSync(join(directory, 'opencode-usage'));
  let reads = 0;
  let delay = 0;
  const context = vm.createContext({
    ...model, compactPercentageParts, percentageParts, Date, Promise, AbortSignal, queueMicrotask,
    cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot, configPath,
    // The snapshot path is injected; validation stays the real one.
    loadConfig: () => ({ config: validateConfig({ cacheMs: 5000, opencodeGo: { enabled: true }, cliproxyapi: { enabled: true } }) }),
    createCollectors: () => ({
      fetchGo: async () => { reads++; await new Promise((resolve) => setTimeout(resolve, delay)); return { ok: true, rolling: { left: 80 } }; },
      fetchClipProxy: async () => { reads++; await new Promise((resolve) => setTimeout(resolve, delay)); return { ok: true, accounts: [{ account: 'test@example.org', windows: [{ label: '5h', left: 40 }] }] }; },
      fetchProjectCosts: async () => ({ enabled: false }),
    }),
    jsx: (type, props) => ({ type, props }), For: 'For', Show: 'Show',
    useTerminalDimensions: () => () => ({ width: 100 }),
    createSignal: (initial) => { let value = initial; return [() => value, (next) => { value = next; }]; },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    setTimeout: (callback) => { callback(); return { unref() {} }; }, clearTimeout() {},
  });
  const source = readFileSync(new URL('./tui.js', import.meta.url), 'utf8')
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '').replace('export default {', 'globalThis.plugin = {');
  vm.runInContext(source, context);
  // configPath is real; point the plugin's cache lookup at the temporary directory.
  context.configPath = () => configFile;
  const setup = () => context.plugin.setup({
    theme: { text: { base: 'white', muted: 'gray' } },
    keymap: { layer: () => {} },
    ui: { slot: () => () => {}, router: { current: () => ({ type: 'home' }), navigate() {}, register: () => () => {} } },
  }, { random: () => 0.5 });
  delay = 150;
  const first = setup();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const others = [setup(), setup(), setup()];
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(reads, 2, 'the first process reads Go and CLIProxyAPI once; the rest reuse its snapshot');
  assert.equal(lockHeld(configFile), false, 'the claiming process releases the lock');
  const cached = readSnapshot(configFile, Date.now(), 5000, { go: true, cpa: true });
  assert.ok(cached, 'the snapshot is visible to later loads');
  assert.deepEqual(cached.go, { ok: true, rolling: { left: 80 } });
  // A load after the snapshot expires reads a fresh pair again.
  delay = 0;
  const cacheFile = cachePath(configFile);
  const expired = JSON.parse(readFileSync(cacheFile, 'utf8'));
  for (const key of Object.keys(expired)) expired[key] = { ...expired[key], at: Date.now() - 60_000 };
  writeFileSync(cacheFile, JSON.stringify(expired));
  const late = setup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reads, 4, 'an expired snapshot is refreshed instead of reused');
  [first, ...others, late].forEach((dispose) => dispose());
  rmSync(directory, { recursive: true, force: true });
});

test('a shared cache spreads each process start across the refresh interval', async () => {
  const delays = [];
  const reads = [];
  const context = vm.createContext({
    ...model, compactPercentageParts, percentageParts, Date, Promise, AbortSignal, queueMicrotask,
    cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot,
    configPath: () => '/nonexistent/opencode-usage/config.json',
    loadConfig: () => ({ config: validateConfig({ cacheMs: 30000, refreshMs: 60000, opencodeGo: { enabled: true }, cliproxyapi: { enabled: true } }) }),
    createCollectors: () => ({
      fetchGo: async () => { reads.push('go'); return { ok: true, rolling: { left: 80 } }; },
      fetchClipProxy: async () => { reads.push('cpa'); return { ok: true, accounts: [] }; },
      fetchProjectCosts: async () => ({ enabled: false }),
    }),
    jsx: (type, props) => ({ type, props }), For: 'For', Show: 'Show',
    useTerminalDimensions: () => () => ({ width: 100 }),
    createSignal: (initial) => { let value = initial; return [() => value, (next) => { value = next; }]; },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    // Keep the scheduled first read, but never run it: the delay is what matters.
    setTimeout: (callback, ms) => { delays.push(ms); return { unref() {} }; }, clearTimeout() {},
  });
  const source = readFileSync(new URL('./tui.js', import.meta.url), 'utf8')
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '').replace('export default {', 'globalThis.plugin = {');
  vm.runInContext(source, context);
  const ctx = { theme: { text: { base: 'white' } }, keymap: { layer: () => {} },
    ui: { slot: () => () => {}, router: { current: () => ({ type: 'home' }), navigate() {}, register: () => () => {} } } };
  context.plugin.setup(ctx, { random: () => 0.1 })();
  context.plugin.setup(ctx, { random: () => 0.9 })();
  assert.deepEqual(delays, [6000, 54000], 'each process starts at its own point in the interval');
  assert.deepEqual(reads, [], 'nothing is read before the scheduled start');
});

test('the dashboard offers reset buttons only where credits exist and spends only the clicked one', async () => {
  let routeDefinition;
  const layers = [];
  const calls = [];
  let credits = [];
  let consume;
  let resets;
  const context = vm.createContext({
    ...model, compactPercentageParts, percentageParts, Date, Promise, AbortSignal, queueMicrotask,
    cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot,
    configPath: () => '/nonexistent/opencode-usage/config.json',
    loadConfig: () => ({ config: validateConfig({ cacheMs: 0, opencodeGo: { enabled: false }, cliproxyapi: { enabled: true } }) }),
    createCollectors: () => ({
      fetchGo: async () => ({ enabled: false }),
      fetchClipProxy: async () => {
        calls.push('read');
        return { ok: true, accounts: [
          { account: 'rich@example.org', authIndex: 'rich', resets: { available: credits.length, applicable: 0 }, windows: [{ label: 'W', left: 0, resetsAt: '2030-01-01T00:00:00Z' }] },
          { account: 'empty@example.org', authIndex: 'empty', resets: { available: 0, applicable: 0 }, windows: [{ label: '5h', left: 80 }] },
        ] };
      },
      fetchProjectCosts: async () => ({ enabled: false }),
      fetchResetCredits: async () => {
        calls.push('credits');
        return resets ?? { ok: true, entries: [{ label: 'rich@example.org', authIndex: 'rich', credits }] };
      },
      redeemReset: async (authIndex, creditID) => {
        calls.push(`redeem:${authIndex}:${creditID}`);
        await new Promise((resolve) => setImmediate(resolve));
        return consume;
      },
    }),
    // This fixture needs the rendered rows, not just the `each` accessor, so
    // function components (For) are invoked and their children materialized.
    jsx: (type, props) => (typeof type === 'function' ? type(props) : { type, props }),
    For: (props) => ({ type: 'For', props: { items: props.each.map((item) => props.children(item)) } }),
    Show: 'Show',
    useTerminalDimensions: () => () => ({ width: 120 }),
    createSignal: (initial) => { let value = initial; return [() => value, (next) => { value = next; }]; },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    setTimeout: (callback) => { callback(); return { unref() {} }; }, clearTimeout() {},
  });
  const source = readFileSync(new URL('./tui.js', import.meta.url), 'utf8')
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '').replace('export default {', 'globalThis.plugin = {');
  vm.runInContext(source, context);
  const confirmations = [];
  let confirmAnswer = true;
  const dispose = context.plugin.setup({
    theme: { text: { base: 'white', muted: 'gray' } }, keymap: { layer: (factory) => layers.push(factory()) },
    ui: {
      slot: () => () => {},
      dialog: { confirm: async (options) => { confirmations.push(options); return confirmAnswer; } },
      router: { current: () => ({ type: 'home' }), navigate() {}, register: (definition) => { routeDefinition = definition; return () => {}; } },
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const again = () => new Promise((resolve) => setTimeout(resolve, 5));
  const rendered = () => routeDefinition.render();
  const collect = (node) => (node?.props?.items ?? node?.props?.each ?? []).map((item) => item.props ?? item);
  // The view splits a row into colored spans; flatten them back to its text.
  const plain = (children) => (Array.isArray(children) ? children : [children])
    .map((child) => (child && typeof child === 'object' ? plain(child.props?.children ?? '') : child)).join('');
  const toolbar = () => collect(rendered().props.children[1].props.children);
  const label = (props) => plain(props.children);
  const rows = () => collect(rendered().props.children[2].props.children);
  const command = (bind) => layers.flatMap((layer) => layer.commands ?? []).filter((item) => item.bind === bind).at(-1).run;
  const open = layers.flatMap((layer) => layer.commands ?? []).find((item) => item.slash?.name === 'limits').run;
  const clickRow = (text) => () => rows().find((row) => plain(row.children).includes(text)).onMouseDown({ button: 0 });

  await settle();

  // The dashboard is the first view, so a credit query at load would show up
  // here; give the initial read time to finish before claiming it did not.
  await again();
  assert.ok(!toolbar().some((node) => label(node).startsWith('Resets')), 'no banked credits means no reset entry point');
  assert.ok(!calls.includes('credits'), 'the credit list is not read with the dashboard');

  credits = [{ id: 'credit-1', title: 'Full reset', status: 'available' }, { id: 'credit-2', title: 'Full reset', status: 'available' }];
  command('r')();
  await again();
  assert.ok(toolbar().some((node) => label(node) === 'Resets…'), 'a banked reset offers the panel');
  assert.ok(!calls.includes('credits'), 'the button alone does not read the list');

  const resetsButton = toolbar().find((props) => label(props) === 'Resets…');
  resetsButton.onMouseDown({ button: 0 });
  await settle();
  assert.ok(calls.includes('credits'));
  assert.ok(rows().some((row) => plain(row.children) === '  rich@example.org — 2 resets available'));
  assert.ok(!toolbar().some((node) => label(node) === '[R] Refresh'), 'the reset view has its own toolbar');
  assert.ok(toolbar().some((node) => label(node) === '[R] Refresh list'));

  confirmAnswer = false;
  clickRow('Full reset')();
  await again();
  assert.equal(calls.filter((call) => call.startsWith('redeem:')).length, 0, 'a declined confirmation spends nothing');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].title, 'Use this reset?');
  assert.ok(confirmations[0].message.includes('rich@example.org'));
  assert.equal(confirmations[0].label, 'Use reset');

  confirmAnswer = true;
  consume = { ok: true, windows: 1 };
  clickRow('Full reset')();
  clickRow('Full reset')();
  await again();
  assert.deepEqual(calls.filter((call) => call.startsWith('redeem:')), ['redeem:rich:credit-1'], 'a second click while spending is ignored');
  assert.ok(calls.includes('read'), 'a successful reset forces a fresh quota read');
  assert.ok(rows().some((row) => plain(row.children).startsWith('✓ reset applied to 1 window on rich@example.org')));
  assert.ok(rows().some((row) => plain(row.children) === '  rich@example.org — 2 resets available'), 'the list is re-read after a spend');

  consume = { ok: false, code: 'noCredit' };
  credits = [{ id: 'credit-2', title: 'Full reset', status: 'available' }];
  command('r')();
  await settle();
  const before = calls.length;
  clickRow('Full reset')();
  await again();
  assert.deepEqual(calls.slice(before).filter((call) => call.startsWith('redeem:')), ['redeem:rich:credit-2'], 'the click carries the row it displayed');
  assert.ok(!calls.slice(before).includes('read'), 'a refusal leaves the quota as it was');
  assert.ok(rows().some((row) => plain(row.children) === '! that reset is no longer available'));
  assert.ok(rows().some((row) => plain(row.children).includes('Full reset')), 'a refusal keeps the list so another reset can be picked');

  // A list that cannot be read is reported in place, not as an empty account.
  resets = { ok: false, error: 'request failed' };
  command('r')();
  await settle();
  assert.ok(rows().some((row) => plain(row.children) === 'Unavailable: request failed'));

  command('escape')();
  assert.ok(toolbar().some((node) => label(node) === '[R] Refresh'), 'Escape returns to the limits view');
  dispose();
});
