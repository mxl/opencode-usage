// Several OpenCode processes can each load this plugin. Their timers are
// independent, so a per-process cache still multiplies upstream quota reads by
// the number of running instances. Quota ages slowly enough to share: one
// small file next to the configuration records the last read from any
// instance, and every other instance reuses it until it is older than
// `cacheMs`. Only sanitized display data is written; failures are never
// cached, so a failure is retried on the next refresh instead of being spread.
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const LIMITS_NAME = "limits.json";
const MAX_CACHE_BYTES = 256 * 1024;

export function cachePath(configPath) {
  return configPath === undefined ? undefined : join(configPath, "..", LIMITS_NAME);
}

function readJSON(file) {
  try {
    if (statSync(file).size > MAX_CACHE_BYTES) return undefined;
    const cache = JSON.parse(readFileSync(file, "utf8"));
    return cache && typeof cache === "object" && !Array.isArray(cache) ? cache : undefined;
  } catch { return undefined; }
}

function writeJSON(file, value) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    try { unlinkSync(temporary); } catch {}
  }
}

function current(cache, key, now, cacheMs) {
  const entry = cache?.[key];
  if (!entry || !Number.isFinite(entry.at)) return undefined;
  const age = now - entry.at;
  return age >= 0 && age < cacheMs ? entry.value : undefined;
}

// A snapshot is usable only when every enabled source has a fresh value; a
// source that is not read now is simply fetched, never taken from the file.
export function readSnapshot(configPath, now, cacheMs, sources) {
  const file = cachePath(configPath);
  if (!file || !Number.isInteger(cacheMs) || cacheMs <= 0) return undefined;
  const cache = readJSON(file);
  if (!cache) return undefined;
  const result = {};
  for (const key of ["go", "cpa"]) {
    if (!sources[key]) continue;
    const value = current(cache, key, now, cacheMs);
    if (value === undefined) return undefined;
    result[key] = value;
  }
  const stored = ["go", "cpa"].filter((key) => sources[key]).map((key) => cache[key].at);
  return { ...result, fetchedAt: stored.length ? Math.min(...stored) : now };
}

// Each source keeps its own timestamp and only a successful read is recorded;
// a failed one leaves the previous entry to expire on its own.
export function writeSnapshot(configPath, now, update) {
  const file = cachePath(configPath);
  if (!file) return;
  const cache = readJSON(file) ?? {};
  for (const [key, value] of Object.entries(update)) {
    if (value === undefined) continue;
    cache[key] = { at: now, value };
  }
  writeJSON(file, cache);
}

// A cold start has no snapshot for anyone, so a lock elects one process to pay
// for the read while the others wait for its result. A stale lock from a
// killed process is taken over instead of blocking refreshes forever.
export function lockPath(configPath) {
  const file = cachePath(configPath);
  return file === undefined ? undefined : `${file}.lock`;
}

export function lockHeld(configPath) {
  const lock = lockPath(configPath);
  if (!lock) return false;
  try { statSync(lock); return true; } catch { return false; }
}

export function claimRefresh(configPath, now, staleMs = 15_000) {
  const lock = lockPath(configPath);
  if (!lock) return undefined;
  const take = () => {
    try { writeFileSync(lock, String(now), { flag: "wx", mode: 0o600 }); return true; }
    catch { return false; }
  };
  if (take()) return () => { try { unlinkSync(lock); } catch {} };
  try {
    const held = Number(readFileSync(lock, "utf8"));
    if (!Number.isFinite(held) || now - held > staleMs) {
      unlinkSync(lock);
      if (take()) return () => { try { unlinkSync(lock); } catch {} };
    }
  } catch {}
  return undefined;
}

// Reading every account takes a few seconds, so waiting less than that makes
// the wait pointless and each waiter reads on its own. Wait for the snapshot,
// and give up early only when the holder finished without producing one.
export async function waitForSnapshot(configPath, now, cacheMs, sources, timeoutMs = 10_000) {
  const deadline = now + timeoutMs;
  for (;;) {
    const snapshot = readSnapshot(configPath, Date.now(), cacheMs, sources);
    if (snapshot) return snapshot;
    if (!lockHeld(configPath)) return undefined;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
