import { test } from "node:test";
import assert from "node:assert/strict";
import { createCollectors, displayText } from "./collectors.js";

test("provider display fields cannot inject terminal escapes, newlines or bidi controls", () => {
  assert.equal(displayText("\u001b[31maccount\u001b[0m\nname\u202e"), "account name");
  assert.equal(displayText("x".repeat(400)).length, 256);
});
import { validateConfig } from "./config.js";
import { compactLine, dashboardLines } from "./model.js";

const json = (body) => ({ ok:true, json:async () => body });

const credentials = {OPENCODE_GO_API_KEY:'synthetic-go-key', CLIPROXY_MANAGEMENT_PASSWORD:'synthetic-cpa-key'};
const enabled = (input = {}) => validateConfig({opencodeGo:{enabled:true}, cliproxyapi:{enabled:true}, ...input});

test("disabled sources have zero secret reads or requests, hide failures and provide setup", async () => {
  const collectors = createCollectors(validateConfig({opencodeGo:{enabled:false, apiKeyFile:'~/never-read-go'},cliproxyapi:{enabled:false,managementPasswordFile:'~/never-read-cpa'}}), {env:credentials, readFile() {assert.fail('secret read');}, fetch() {assert.fail('network');}});
  const go = await collectors.fetchGo();
  const cpa = await collectors.fetchClipProxy();
  assert.equal(compactLine(go,cpa), 'Limits · /limits setup');
  const lines = dashboardLines(go,cpa);
  assert.ok(lines.some(line => line.includes('All sources are disabled')));
  assert.ok(!lines.some(line => line.includes('Unavailable')));
  assert.ok(!compactLine({ok:true}, cpa).includes('CPA'));
  assert.ok(!compactLine(go, {ok:false}).includes('GO'));
  assert.ok(!dashboardLines(go, {ok:false}).some(line => line.includes('GO  OpenCode')));
  assert.ok(!dashboardLines({ok:false}, cpa).some(line => line.includes('CLIProxyAPI')));
});

test("each source works alone and missing credentials do not fetch", async () => {
  const c = createCollectors(enabled(), {env:{}, fetch() {assert.fail('missing credentials');}});
  assert.equal((await c.fetchGo()).error, 'missing API key');
  assert.equal((await c.fetchClipProxy()).error, 'missing management password');
  const solo = createCollectors(enabled({cliproxyapi:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    assert.equal(url, 'https://opencode.ai/zen/go/v1/usage');
    assert.equal(options.headers.authorization, 'Bearer synthetic-go-key');
    assert.equal(options.redirect, 'error');
    return json({usage:{rolling:{percent:25,status:'rate-limited',resetsAt:'2030-01-01T00:00:00Z'}}});
  }});
  const go = await solo.fetchGo();
  assert.equal(go.rolling.left, 75);
  assert.equal(go.rolling.limited, true);
  assert.equal(compactLine(go,await solo.fetchClipProxy()), 'GO 75:-:-');
});

test("Go rate limits use rounded display values and retain unknown statuses inline", async () => {
  const collector = createCollectors(enabled({cliproxyapi:{enabled:false}}), {env:credentials, fetch:async () => json({usage:{
    rolling:{percent:99.6,status:'rate-limited'}, weekly:{percent:80,status:'rate-limited'}, monthly:{status:'rate-limited'},
  }})});
  const rows = dashboardLines(await collector.fetchGo(), {enabled:false});
  assert.ok(rows.some(line => line.includes('5h:0%') && !line.includes('rate-limited')));
  assert.ok(rows.some(line => line.includes('W:20% · rate-limited')));
  assert.ok(rows.some(line => line.includes('M:? · rate-limited')));
});

test("request failures, HTTP and parser errors are sanitized; sources fail independently", async () => {
  for (const failure of [new Error('synthetic-go-key secret body'), Object.assign(new Error('token'),{name:'TimeoutError'})]) {
    const c = createCollectors(enabled(), {env:credentials, fetch:async () => {throw failure;}});
    for (const result of [await c.fetchGo(), await c.fetchClipProxy()]) {
      assert.equal(result.ok, false);
      assert.ok(!JSON.stringify(result).includes('token'));
      assert.ok(!JSON.stringify(result).includes('synthetic-go-key'));
    }
  }
  const c = createCollectors(enabled(), {env:credentials, fetch:async (url) => url.includes('/credentials') ? json({files:[]}) : {ok:false,status:401}});
  assert.equal((await c.fetchGo()).error, 'HTTP 401');
  assert.deepEqual(await c.fetchClipProxy(), {ok:true,accounts:[]});
  const malformed = createCollectors(enabled(), {env:credentials, fetch:async () => ({ok:true,json() {throw new Error('private body');}})});
  assert.equal((await malformed.fetchGo()).error, 'request failed');
});

test("CPA skips unsupported providers, uses fixed quota GET placeholders, bounds concurrency and retains captured fallback", async () => {
  let active = 0;
  let max = 0;
  let calls = 0;
  const files = Array.from({length:9}, (_,i) => ({provider:'codex', account:`test${i}@example.org`, auth_index:String(i), quota:{signals:{'X-Codex-Primary-Window-Minutes':300,'X-Codex-Primary-Used-Percent':40}}}));
  files.push({provider:'other',account:'other@example.org'});
  const c = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    // Never reach the real local broker from a fixture.
    if (url === "http://127.0.0.1:4097/v1/openai/project-costs") throw new Error("network disabled for fixture");
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer synthetic-cpa-key');
    if (url.endsWith('/credentials')) { assert.equal(options.method, undefined); return json({files}); }
    assert.equal(url, 'http://127.0.0.1:4003/v8/management/requests/api-call');
    assert.equal(options.method, 'POST');
    const request = JSON.parse(options.body);
    assert.equal(request.url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(request.method, 'GET');
    assert.equal(request.header.Authorization, 'Bearer $TOKEN$');
    calls++; active++; max = Math.max(max,active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (request.authIndex === '0') throw new Error('synthetic-cpa-key');
    return json({status_code:200,body:{rate_limit:{primary_window:{limit_window_seconds:18000,used_percent:20}}}});
  }});
  const result = await c.fetchClipProxy();
  assert.equal(result.accounts.length, 9);
  assert.equal(calls, 9);
  assert.equal(max, 4);
  assert.equal(result.accounts[0].source, 'captured');
  assert.equal(result.accounts[0].quotaError, 'request failed');
  assert.equal(result.accounts[1].windows[0].left, 80);
  assert.ok(compactLine(await c.fetchGo(), result).includes('60:-:-~'));
  assert.ok(!JSON.stringify(result).includes('synthetic-cpa-key'));
});

test("missing cooldown reasons remain visible even when a live window rounds to zero", async () => {
  const collector = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async url =>
    url.endsWith('/credentials') ? json({files:[{provider:'codex',account:'test@example.org',auth_index:'0',quota_blocked:true,
      cooldowns:[{reason:'quota'},{}]}]}) : json({status_code:200,body:{plan_type:'plus',rate_limit:{allowed:false,
      primary_window:{limit_window_seconds:18000,used_percent:99.6}}}})});
  const cpa = await collector.fetchClipProxy();
  const text = dashboardLines({enabled:false},cpa).join('\n');
  assert.ok(text.includes('[quota-blocked · plus]'));
  assert.ok(text.includes('5h:0%'));
  assert.ok(text.includes('2 active cooldowns — quota limit, other cooldown'));
  assert.ok(!text.includes('OpenAI reports a limit'));
  assert.ok(!text.includes('allowed=false'));
});

test("CPA API-call malformed and failed upstream responses never leak bodies", async () => {
  for (const response of [{status_code:401,body:'private'}, {status_code:200,body:'private'}, {status_code:200,body:{}}]) {
    const c = createCollectors(enabled(), {env:credentials, fetch:async url => url.endsWith('/credentials') ? json({files:[{provider:'codex', auth_index:'test'}]}) : json(response)});
    const result = await c.fetchClipProxy();
    assert.equal(result.ok,true);
    assert.equal(result.accounts[0].quotaError,'request failed');
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});

test("CPA includes disabled accounts and still reads their quota", async () => {
  const files = [
    {provider:'codex', account:'active@example.org', auth_index:'active', disabled:false},
    {provider:'codex', account:'disabled@example.org', auth_index:'disabled', disabled:true},
  ];
  const calls = [];
  const c = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    // Never reach the real local broker from a fixture.
    if (url === "http://127.0.0.1:4097/v1/openai/project-costs") throw new Error("network disabled for fixture");
    if (url.endsWith('/credentials')) return json({files});
    calls.push(JSON.parse(options.body).authIndex);
    return json({status_code:200,body:{plan_type:'plus',rate_limit:{primary_window:{limit_window_seconds:18000,used_percent:20}}}});
  }});
  const result = await c.fetchClipProxy();
  assert.deepEqual(result.accounts.map(account => account.account), ['active@example.org','disabled@example.org']);
  assert.deepEqual(calls.sort(), ['active','disabled']);
  const [active, disabled] = result.accounts;
  assert.equal(active.disabled, false);
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.source, 'live');
  assert.equal(disabled.windows[0].left, 80);
  const bar = compactLine({enabled:false}, result);
  assert.ok(bar.includes('AC 80:-:-'), 'enabled account stays in the bar');
  assert.ok(!bar.includes('DI 80'), 'disabled accounts are dashboard-only');
  const rows = dashboardLines({enabled:false}, result);
  assert.ok(rows.includes('DI  disabled@example.org  [disabled · plus]'));
  assert.ok(rows.some(line => line.includes('1 of 2 accounts disabled in CLIProxyAPI')));
  assert.ok(rows.some(line => line.includes('5h:80%')));
  assert.ok(!rows.some(line => line.includes('Live quota unavailable')));
});

test("CPA serves Codex and Claude accounts from their own quota endpoints", async () => {
  const files = [
    {provider:'claude', account:'claude@example.org', auth_index:'claude-index', quota:{signals:{
      'Anthropic-Ratelimit-Unified-5h-Utilization':'0.10','Anthropic-Ratelimit-Unified-5h-Reset':'1893456000',
      'Anthropic-Ratelimit-Unified-7d-Utilization':'0.02'}}},
    {provider:'codex', account:'codex@example.org', auth_index:'codex-index'},
    {provider:'gemini', account:'other@example.org', auth_index:'other-index'},
  ];
  const requests = [];
  const c = createCollectors(enabled({opencodeGo:{enabled:false}, cliproxyapi:{enabled:true, providers:{claude:true}}}), {env:credentials, fetch:async (url, options) => {
    // Never reach the real local broker from a fixture.
    if (url === "http://127.0.0.1:4097/v1/openai/project-costs") throw new Error("network disabled for fixture");
    if (url.endsWith('/credentials')) return json({files});
    const request = JSON.parse(options.body);
    requests.push(request);
    if (request.url === 'https://api.anthropic.com/api/oauth/usage') {
      return json({status_code:200,body:{five_hour:{utilization:25,resets_at:'2030-01-01T02:00:00Z'},seven_day:{utilization:40,resets_at:'2030-01-04T00:00:00Z'}}});
    }
    assert.equal(request.url, 'https://chatgpt.com/backend-api/wham/usage');
    return json({status_code:200,body:{rate_limit:{primary_window:{limit_window_seconds:18000,used_percent:20}}}});
  }});
  const result = await c.fetchClipProxy();
  assert.deepEqual(result.accounts.map(account => [account.account, account.provider]), [
    ['claude@example.org','claude'], ['codex@example.org','codex'],
  ]);
  assert.deepEqual(requests.map(request => request.authIndex).sort(), ['claude-index','codex-index']);
  const claude = result.accounts[0];
  assert.equal(claude.source, 'live');
  assert.deepEqual(claude.windows.map(({label,left}) => ({label,left})), [{label:'5h',left:75},{label:'W',left:60}]);
  const bar = compactLine({enabled:false}, result);
  assert.ok(bar.includes('CL 75:60:-'));
  assert.ok(bar.includes('CO 80:-:-'));
  const rows = dashboardLines({enabled:false}, result);
  assert.ok(rows.some(line => line.includes('CL  claude@example.org  [active · Claude]')));
  assert.ok(rows.some(line => line.includes('CO  codex@example.org  [active]')));
});

test("an unrequested Claude account is neither read nor displayed", async () => {
  const files = [
    {provider:'claude', account:'claude@example.org', auth_index:'claude-index'},
    {provider:'codex', account:'codex@example.org', auth_index:'codex-index'},
  ];
  const urls = [];
  const c = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    if (url.endsWith('/credentials')) return json({files});
    urls.push(JSON.parse(options.body).url);
    return json({status_code:200,body:{rate_limit:{primary_window:{limit_window_seconds:18000,used_percent:20}}}});
  }});
  const result = await c.fetchClipProxy();
  assert.deepEqual(result.accounts.map(account => account.account), ['codex@example.org']);
  assert.deepEqual(urls, ['https://chatgpt.com/backend-api/wham/usage'], 'no Anthropic read is sent');
  assert.ok(!dashboardLines({enabled:false}, result).some(line => line.includes('claude@example.org')));
});

test("a Claude account without a live read keeps its captured Anthropic windows", async () => {
  const files = [{provider:'claude', account:'claude@example.org', auth_index:'claude-index', quota:{observed_at:'2030-01-01T00:00:00Z',signals:{
    'Anthropic-Ratelimit-Unified-5h-Utilization':'0.25','Anthropic-Ratelimit-Unified-5h-Reset':'1893456000',
    'Anthropic-Ratelimit-Unified-7d-Utilization':'0.40'}}}];
  const c = createCollectors(enabled({opencodeGo:{enabled:false}, cliproxyapi:{enabled:true, providers:{claude:true}}}), {env:credentials, fetch:async (url, options) => {
    // Never reach the real local broker from a fixture.
    if (url === "http://127.0.0.1:4097/v1/openai/project-costs") throw new Error("network disabled for fixture");
    if (url.endsWith('/credentials')) return json({files});
    const request = JSON.parse(options.body);
    assert.equal(request.url, 'https://api.anthropic.com/api/oauth/usage');
    return json({status_code:403,body:{}});
  }});
  const account = (await c.fetchClipProxy()).accounts[0];
  assert.equal(account.source, 'captured');
  assert.equal(account.quotaError, 'request failed');
  assert.equal(account.windows, undefined);
  const rows = dashboardLines({enabled:false},{ok:true,accounts:[account]});
  assert.ok(rows.some(line => line.includes('5h:75%')));
  assert.ok(rows.some(line => line.includes('W:60%')));
  assert.ok(rows.includes('~ marks a captured fallback that may be stale.'));
  assert.ok(rows.some(line => line.includes('Live quota unavailable: request failed')));
});

test("project costs use configured read-only endpoint, coalesce and preserve only same-month success", async () => {
  let now = Date.parse('2026-11-19T12:00:00Z');
  let calls = 0;
  let fail = false;
  const body = {amount:12.345,currency:'USD',periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-11-19T11:59:00Z',observedAt:'2026-11-19T12:00:00Z'};
  const config = validateConfig({openaiProjectCosts:{enabled:true,endpoint:'http://127.0.0.1:4097/custom',tokenFile:'~/cost-token'}});
  const c = createCollectors(config, {now:() => now, env:{}, home:'/home/test', readFile(path) { assert.equal(path,'/home/test/cost-token'); return 'broker-secret'; }, fetch:async (url, options) => {
    calls++;
    assert.equal(url, config.openaiProjectCosts.endpoint);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer broker-secret');
    await new Promise(resolve => setImmediate(resolve));
    if (fail) throw new Error('broker-secret');
    return json(body);
  }});
  const [first, second] = await Promise.all([c.fetchProjectCosts(),c.fetchProjectCosts()]);
  assert.deepEqual(first, second);
  assert.equal(calls, 1);
  const disabled = {enabled:false};
  const rows = dashboardLines(disabled, disabled, undefined, now, {costs:first});
  assert.ok(rows.some(row => row.includes('$12.345')));
  const utc = value => new Date(value).toLocaleString(undefined, {timeZone:'UTC'});
  assert.ok(rows.includes(`  Period: ${utc(body.periodStart)} to ${utc(body.periodEnd)} (exclusive, UTC)`));
  assert.ok(rows.includes(`  Fetched: ${new Date(body.observedAt).toLocaleString()}`));
  assert.ok(!rows.some(row => row.includes('All sources are disabled')));
  assert.equal(compactLine(disabled,disabled), 'Limits · /limits setup');
  fail = true;
  const stale = await c.fetchProjectCosts();
  assert.equal(stale.stale, true);
  assert.equal(stale.observedAt, body.observedAt);
  assert.ok(!JSON.stringify(stale).includes('broker-secret'));
  assert.ok(dashboardLines(disabled,disabled,undefined,now,{costs:stale}).some(row => row.includes('stale')));
  now = Date.parse('2026-12-01T00:00:00Z');
  assert.ok(!dashboardLines(disabled,disabled,undefined,now,{costs:stale}).some(row => row.includes('$12.345')));
  assert.equal((await c.fetchProjectCosts()).ok, false);
});

test("project cost source rejects missing credentials, malformed and non-current contracts", async () => {
  const config = validateConfig({openaiProjectCosts:{enabled:true,endpoint:'https://example.org/v1/openai/project-costs'}});
  const now = Date.parse('2026-11-19T12:00:00Z');
  const valid = {amount:0,currency:'USD',periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-11-19T12:00:00Z',observedAt:'2026-11-19T12:00:00Z'};
  const missing = createCollectors(config,{env:{},fetch() {assert.fail('network');}});
  assert.equal((await missing.fetchProjectCosts()).error,'missing broker token');
  for (const bad of [{amount:'0'}, {currency:'EUR'}, {periodStart:'2026-10-01T00:00:00Z'}, {periodEnd:'2026-11-01T00:00:00Z'}, {periodEnd:'2026-12-01T00:00:00Z'}, {observedAt:'2026-11-19T11:59:59Z'}, {observedAt:'not-a-date'}, {observedAt:'2026-02-30T00:00:00Z'}, {periodEnd:'2026-11-19T12:00:00+00:00'}]) {
    const c = createCollectors(config,{now:() => now,env:{OPENAI_PROJECT_COSTS_TOKEN:'test'},fetch:async () => json({...valid,...bad})});
    assert.equal((await c.fetchProjectCosts()).error,'invalid cost response');
  }
  const off = createCollectors(validateConfig(),{env:{},readFile(){assert.fail('file');},fetch(){assert.fail('network');}});
  assert.deepEqual(await off.fetchProjectCosts(),{enabled:false});
});

test("project costs accept signed amounts and tolerate bounded broker clock skew", async () => {
  const config = validateConfig({openaiProjectCosts:{enabled:true,endpoint:'https://example.org/v1/openai/project-costs'}});
  const now = Date.parse('2026-11-19T12:00:00Z');
  const body = {amount:-0.25,currency:'USD',periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-11-19T12:04:00Z',observedAt:'2026-11-19T12:04:00Z'};
  const c = createCollectors(config,{now:() => now,env:{OPENAI_PROJECT_COSTS_TOKEN:'test'},fetch:async () => json(body)});
  const result = await c.fetchProjectCosts();
  assert.equal(result.amount,-0.25);
  assert.ok(dashboardLines({enabled:false},{enabled:false},undefined,now,{costs:result}).some(line => line.includes('-$0.25')));
  body.periodEnd = '2026-11-19T12:06:00Z';
  body.observedAt = body.periodEnd;
  assert.equal((await c.fetchProjectCosts()).error,'invalid cost response');
});

test("reset credits are listed lazily per Codex account and never read with a quota refresh", async () => {
  const files = [
    {provider:'codex', account:'rich@example.org', auth_index:'rich'},
    {provider:'codex', account:'empty@example.org', auth_index:'empty'},
    {provider:'claude', account:'claude@example.org', auth_index:'claude'},
  ];
  const calls = [];
  const c = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    const request = options.body ? JSON.parse(options.body) : undefined;
    if (url.endsWith('/credentials')) return json({files});
    calls.push(request);
    if (request.url.endsWith('/rate-limit-reset-credits')) {
      return json(request.authIndex === 'rich'
        ? {status_code:200,body:{credits:[{id:'credit-1',title:'Full reset',status:'available'}]}}
        : {status_code:200,body:{credits:[]}});
    }
    if (request.url.endsWith('/consume')) return json({status_code:200,body:{code:'reset',windows_reset:1}});
    return json({status_code:200,body:{rate_limit:{primary_window:{limit_window_seconds:18000,used_percent:90}}}});
  }, uuid:() => 'redeem-fixture'});
  const cpa = await c.fetchClipProxy();
  assert.deepEqual(calls.map(request => request.url), ['https://chatgpt.com/backend-api/wham/usage','https://chatgpt.com/backend-api/wham/usage'], 'a quota refresh reads no credit list');
  assert.equal(cpa.accounts.find(account => account.account === 'rich@example.org').authIndex, 'rich',
    'the credential index is kept for a later reset');
  assert.ok(!JSON.stringify(cpa).includes('credit-1'));

  const resets = await c.fetchResetCredits();
  assert.equal(resets.ok, true);
  assert.deepEqual(resets.entries.map(entry => [entry.label, entry.authIndex, entry.credits.length]), [
    ['rich@example.org','rich',1], ['empty@example.org','empty',0],
  ], 'only Codex accounts are asked: Claude has its own reset endpoint');
  assert.ok(resets.entries[0].credits[0].id.startsWith('credit-'), 'the id reaches the click');

  const spent = await c.redeemReset('rich', 'credit-1');
  assert.deepEqual(spent, {ok:true, windows:1});
  const consume = calls.at(-1);
  assert.equal(consume.method, 'POST');
  assert.equal(consume.url, 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume');
  assert.deepEqual(JSON.parse(consume.data), {credit_id:'credit-1', redeem_request_id:'redeem-fixture'});
});

test("a refused or failed reset is reported without leaking the response body", async () => {
  const c = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async (url, options) => {
    if (url.endsWith('/credentials')) return json({files:[{provider:'codex',account:'test@example.org',auth_index:'test'}]});
    const request = JSON.parse(options.body);
    if (request.authIndex === 'missing') return json({status_code:200,body:{code:'noCredit'}});
    return json({status_code:200,body:{code:'reset',windows_reset:1}});
  }});
  assert.deepEqual(await c.redeemReset('missing', 'credit-1'), {ok:false, code:'noCredit'});
  assert.equal((await c.redeemReset('test', 'credit-1')).ok, true);
  const failing = createCollectors(enabled({opencodeGo:{enabled:false}}), {env:credentials, fetch:async () => { throw new Error('private-token-in-message'); }});
  const failed = await failing.redeemReset('test', 'credit-1');
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'request failed');
  assert.ok(!JSON.stringify(failed).includes('private-token'));
});
