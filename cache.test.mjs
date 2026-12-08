import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachePath, claimRefresh, lockHeld, readSnapshot, waitForSnapshot, writeSnapshot } from "./cache.js";

const fresh = () => {
  const directory = mkdtempSync(join(tmpdir(), "opencode-usage-cache-"));
  const configPath = join(directory, "opencode-usage", "config.json");
  mkdirSync(join(directory, "opencode-usage"));
  return { directory, configPath };
};
const both = { go: true, cpa: true };
const goResult = { ok: true, rolling: { left: 80 } };
const cpaResult = { ok: true, accounts: [{ account: "a@example.org", windows: [{ label: "5h", left: 40 }] }] };

test("the snapshot file sits next to the configuration and is private", () => {
  const { directory, configPath: file } = fresh();
  assert.equal(cachePath(file), join(directory, "opencode-usage", "limits.json"));
  assert.equal(cachePath(undefined), undefined);
  writeSnapshot(file, 1_000, { go: goResult, cpa: cpaResult });
  const target = cachePath(file);
  assert.ok(existsSync(target));
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")).go, { at: 1_000, value: goResult });
  rmSync(directory, { recursive: true, force: true });
});

test("a snapshot is shared only while fresh and complete for the enabled sources", () => {
  const { directory, configPath: file } = fresh();
  writeSnapshot(file, 1_000, { go: goResult, cpa: cpaResult });
  const snapshot = readSnapshot(file, 1_500, 1_000, both);
  assert.deepEqual(snapshot.go, goResult);
  assert.deepEqual(snapshot.cpa, cpaResult);
  assert.equal(snapshot.fetchedAt, 1_000);
  // Expired, disabled or partial configurations are not reused wholesale.
  assert.equal(readSnapshot(file, 2_000, 1_000, both), undefined);
  const onlyGo = readSnapshot(file, 1_500, 1_000, { go: true, cpa: false });
  assert.deepEqual(onlyGo.go, goResult);
  assert.equal(onlyGo.cpa, undefined, "an unread source is fetched, never invented");
  assert.equal(readSnapshot(file, 1_500, 0, both), undefined);
  // A clock that jumps backwards must not extend a snapshot's life.
  assert.equal(readSnapshot(file, 500, 1_000, both), undefined);
  rmSync(directory, { recursive: true, force: true });
});

test("sources keep their own timestamps so one read never hides another", () => {
  const { directory, configPath: file } = fresh();
  writeSnapshot(file, 1_000, { go: goResult });
  writeSnapshot(file, 1_100, { cpa: cpaResult });
  const snapshot = readSnapshot(file, 1_150, 1_000, both);
  assert.deepEqual(snapshot.go, goResult);
  assert.deepEqual(snapshot.cpa, cpaResult);
  assert.equal(snapshot.fetchedAt, 1_000, "the oldest source is what the display can claim");
  rmSync(directory, { recursive: true, force: true });
});

test("a failed refresh is not recorded and corrupt files are ignored", () => {
  const { directory, configPath: file } = fresh();
  writeSnapshot(file, 1_000, { go: goResult, cpa: { ok: false, error: "request failed" } });
  const snapshot = readSnapshot(file, 1_050, 1_000, { go: true, cpa: false });
  assert.deepEqual(snapshot.go, goResult);
  // disable the read path by truncating the file to invalid JSON
  writeFileSync(cachePath(file), "{not json");
  assert.equal(readSnapshot(file, 1_050, 1_000, { go: true, cpa: false }), undefined);
  rmSync(directory, { recursive: true, force: true });
});

test("exactly one process claims a cold refresh and stale locks expire", () => {
  const { directory, configPath: file } = fresh();
  const first = claimRefresh(file, 1_000);
  assert.equal(typeof first, "function");
  assert.equal(claimRefresh(file, 1_010), undefined, "a live claim is respected");
  first();
  const second = claimRefresh(file, 1_020);
  assert.equal(typeof second, "function", "the claim is released for the next refresh");
  second();
  // A crashed process leaves a lock behind; a later process takes it over.
  writeFileSync(`${cachePath(file)}.lock`, "1000");
  const third = claimRefresh(file, 1_000 + 20_000);
  assert.equal(typeof third, "function");
  third();
  rmSync(directory, { recursive: true, force: true });
});

test("the lock is observable so waiters can tell a holder from a stale file", () => {
  const { directory, configPath: file } = fresh();
  assert.equal(lockHeld(file), false);
  const release = claimRefresh(file, 1_000);
  assert.equal(lockHeld(file), true);
  release();
  assert.equal(lockHeld(file), false);
  rmSync(directory, { recursive: true, force: true });
});

test("waiters pick up the snapshot the claiming process writes", async () => {
  const { directory, configPath: file } = fresh();
  const release = claimRefresh(file, Date.now());
  const waiting = waitForSnapshot(file, Date.now(), 1_000, { go: true, cpa: false }, 2_000);
  await new Promise((resolve) => setTimeout(resolve, 150));
  writeSnapshot(file, Date.now(), { go: goResult });
  release();
  assert.deepEqual((await waiting).go, goResult);
  // Nobody holds the lock and nothing fresh was written: waiters give up at once.
  const started = Date.now();
  assert.equal(await waitForSnapshot(file, Date.now(), 1_000, { go: true, cpa: true }, 2_000), undefined);
  assert.ok(Date.now() - started < 500, 'an idle lock is not waited on');
  rmSync(directory, { recursive: true, force: true });
});
