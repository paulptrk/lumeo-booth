// no db and no network. sleep is faked so the backoff waits take no time

import { test } from "node:test";
import assert from "node:assert/strict";
import { backoffMs, callWithRetry, TimeoutError } from "../../src/lib/retry.js";

const options = { attempts: 3, timeoutMs: 20, baseMs: 200, capMs: 2000, random: () => 1 };

function fakeSleep() {
  const waits = [];
  return { waits, sleep: async (ms) => waits.push(ms) };
}

const failure = (transient) => Object.assign(new Error("nope"), { transient });

test("backoff doubles, stops at the cap, and jitters between half and all of it", () => {
  const limits = { baseMs: 200, capMs: 1000 };
  assert.deepEqual([1, 2, 3, 4, 50].map((n) => backoffMs(n, limits, () => 1)), [200, 400, 800, 1000, 1000]);
  assert.equal(backoffMs(2, limits, () => 0), 200);
});

test("a transient failure is retried with growing waits, until it works", async () => {
  const { waits, sleep } = fakeSleep();
  let calls = 0;
  const flaky = async () => {
    if (++calls < 3) throw failure(true);
    return "ok";
  };
  assert.equal(await callWithRetry(flaky, { ...options, sleep }), "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [200, 400]);
});

test("it gives up after the last attempt and throws that error", async () => {
  const { sleep } = fakeSleep();
  let calls = 0;
  const down = async () => {
    calls++;
    throw failure(true);
  };
  await assert.rejects(callWithRetry(down, { ...options, sleep }), /nope/);
  assert.equal(calls, 3);
});

test("a permanent failure is not retried", async () => {
  const { waits, sleep } = fakeSleep();
  let calls = 0;
  const rejected = async () => {
    calls++;
    throw failure(false);
  };
  await assert.rejects(callWithRetry(rejected, { ...options, sleep }), /nope/);
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
});

test("a call that hangs is cut off, aborted and retried", async () => {
  const { sleep } = fakeSleep();
  const signals = [];
  // never settles and ignores the signal: the timeout still has to end it
  const hang = (signal) => {
    signals.push(signal);
    return new Promise(() => {});
  };
  await assert.rejects(callWithRetry(hang, { ...options, sleep }), TimeoutError);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((s) => s.aborted));
});
