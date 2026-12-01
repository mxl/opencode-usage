import { test } from "node:test";
import assert from "node:assert/strict";
import { chatgptAccountId, parseUsageResponse, quotaRequest } from "./quota.js";
import { adaptiveGroups, compactLine, dashboardLines } from "./model.js";

const envelope = (rate_limit) => ({ status_code: 200, body: JSON.stringify({ plan_type: 'plus', rate_limit }) });
test('live usage fills both previously unknown accounts with actual duration windows', () => {
  const weeklyOnly = parseUsageResponse(envelope({ primary_window: {used_percent:0,limit_window_seconds:604800,reset_at:1893456000},secondary_window:null }));
  assert.equal(weeklyOnly.windows.length, 1);
  assert.equal(weeklyOnly.windows[0].label, 'W');
  assert.equal(weeklyOnly.windows[0].left, 100);
  const both = parseUsageResponse(envelope({ primary_window:{used_percent:12,limit_window_seconds:18000},secondary_window:{used_percent:22,limit_window_seconds:604800} }));
  assert.deepEqual(both.windows.map(({label,left}) => ({label,left})), [{label:'5h',left:88},{label:'W',left:78}]);
  const cpa = {ok:true,accounts:[{account:'an@example.org', ...both, source:'live'}]};
  assert.ok(compactLine({ok:true},cpa).includes('AN 88:78:-'));
  assert.ok(!dashboardLines({ok:true},cpa).join('\n').includes('Source: live usage endpoint'));
});

test('upstream failures are checked even when management outer HTTP succeeds', () => {
  assert.throws(() => parseUsageResponse({status_code:401,body:'{}'}), /usage HTTP 401/);
  assert.throws(() => parseUsageResponse({status_code:200,body:'{}'}), /windows unavailable/);
  assert.throws(() => parseUsageResponse({status_code:200,body:'not json'}));
});

test('monthly duration, missing usage and reset fallback are handled honestly', () => {
  const result = parseUsageResponse(envelope({allowed:false, primary_window:{limit_window_seconds:2592000,reset_after_seconds:60}}),0);
  assert.equal(result.windows[0].label,'M');
  assert.equal(result.windows[0].left,undefined);
  assert.equal(result.windows[0].resetsAt,'1970-01-01T00:01:00.000Z');
  assert.equal(result.usageLimited,true);
  assert.deepEqual(result.usageLimitReasons,['allowed=false']);
});

test('short selection uses actual duration even when monthly labels coincide', () => {
  const result = parseUsageResponse(envelope({ primary_window: { used_percent: 90, limit_window_seconds: 2678400 }, secondary_window: { used_percent: 10, limit_window_seconds: 2419200 } }));
  assert.equal(adaptiveGroups({ enabled: false }, { ok: true, accounts: [{ account: 'test@example.org', ...result }] }, 1).join(''), 'TE 90');
});

test('account selection matches UI and token substitution remains server-side', () => {
  const file={auth_index:'abc',id_token:{chatgpt_account_id:'account-id'}};
  const request=quotaRequest(file);
  assert.equal(request.header.Authorization,'Bearer $TOKEN$');
  assert.equal(request.header['Chatgpt-Account-Id'],'account-id');
  assert.equal(request.method,'GET');
  assert.equal(request.authIndex,'abc');
  assert.equal(request.url,'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(chatgptAccountId({metadata:{chatgpt_account_id:'metadata-id'}}),'metadata-id');
  const jwt='header.'+Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'jwt-id'}})).toString('base64url')+'.sig';
  assert.equal(chatgptAccountId({id_token:jwt}),'jwt-id');
  assert.throws(() => quotaRequest({}), /missing auth index/);
});

test('reset credits are read as counts and stay absent when unreported', () => {
  const envelopeWith = (extra) => ({ status_code: 200, body: JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 18000 } }, ...extra }) });
  assert.deepEqual(parseUsageResponse(envelopeWith({ rate_limit_reset_credits: { available_count: 3, applicable_available_count: 1 } })).resets,
    { available: 3, applicable: 1 });
  // Zero is a real answer (nothing banked); missing or malformed is not.
  assert.deepEqual(parseUsageResponse(envelopeWith({ rate_limit_reset_credits: { available_count: 0, applicable_available_count: 0 } })).resets,
    { available: 0, applicable: 0 });
  assert.deepEqual(parseUsageResponse(envelope({ primary_window: { used_percent: 40, limit_window_seconds: 18000 } })).resets,
    { available: undefined, applicable: undefined });
  assert.deepEqual(parseUsageResponse(envelopeWith({ rate_limit_reset_credits: { available_count: -1, applicable_available_count: 'many' } })).resets,
    { available: undefined, applicable: undefined });
});

test('the dashboard reports banked reset credits only when positive', () => {
  const make = (resets) => dashboardLines({ enabled: false }, { ok: true, accounts: [
    { account: 'credits@example.org', resets, windows: [{ label: '5h', left: 40 }] },
  ] });
  assert.ok(make({ available: 3, applicable: 0 }).includes('  Resets: 3 available · 0 usable now'));
  assert.ok(make({ available: 1 }).includes('  Resets: 1 available'));
  assert.ok(!make({ available: 0, applicable: 0 }).some((line) => line.includes('Resets:')));
  assert.ok(!make(undefined).some((line) => line.includes('Resets:')));
  assert.ok(!make({ available: 2, applicable: 2 }).some((line) => line.includes('quota')));
});

test('captured fallback is explicitly marked rather than presented as live', () => {
  const account={account:'old@example.org',source:'captured',observedAt:'2030-01-01T00:00:00Z',signals:{'X-Codex-Primary-Window-Minutes':'300','X-Codex-Primary-Used-Percent':'50'},quotaError:'usage HTTP 403'};
  const cpa={ok:true,accounts:[account]};
  assert.ok(compactLine({ok:true},cpa).includes('50:-:-~'));
  const text=dashboardLines({ok:true},cpa).join('\n');
  assert.ok(text.includes('captured headers (may be stale)'));
  assert.ok(text.includes(`observed ${new Date(account.observedAt).toLocaleString()}`));
  assert.ok(text.includes('~ marks a captured fallback that may be stale.'));
  assert.ok(text.includes('Live quota unavailable: usage HTTP 403'));
});

test('fallback legend appears only for captured windows', () => {
  const text = (account) => dashboardLines({enabled:false},{ok:true,accounts:[account]}).join('\n');
  assert.ok(!text({account:'live@example.org',source:'live',windows:[{label:'5h',left:50}]}).includes('~ marks'));
  const noWindows = text({account:'old@example.org',source:'captured',signals:{},quotaError:'usage HTTP 403'});
  assert.ok(noWindows.includes('captured headers (may be stale)'));
  assert.ok(noWindows.includes('Live quota unavailable: usage HTTP 403'));
  assert.ok(!noWindows.includes('~ marks'));
  assert.ok(text({account:'old@example.org',source:'captured',windows:[{label:'5h'}]}).includes('~ marks'));
});
