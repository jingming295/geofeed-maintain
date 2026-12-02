import assert from "node:assert/strict";
import test from "node:test";
import { recordAction } from "../../src/lib/client/record-actions";

/*
 * The record-action store's occupancy semantics (retro V15): one slot per
 * tab, exclusive across kinds — a publish, a restore or a sync. The tests
 * reset the module state between cases through the store itself.
 */

test("the store holds one action and releases it", () => {
  recordAction.set({ asnId: "a1", kind: "publish" });
  assert.deepEqual(recordAction.get(), { asnId: "a1", kind: "publish" });
  recordAction.set(null);
  assert.equal(recordAction.get(), null);
});

test("the slot is exclusive across kinds: a second action replaces the first", () => {
  recordAction.set({ asnId: "a1", kind: "publish" });
  recordAction.set({ asnId: "a1", kind: "sync" });
  assert.deepEqual(recordAction.get(), { asnId: "a1", kind: "sync" });
  // And across records as well: one slot per tab, not per record.
  recordAction.set({ asnId: "a2", kind: "restore" });
  assert.deepEqual(recordAction.get(), { asnId: "a2", kind: "restore" });
  recordAction.set(null);
  assert.equal(recordAction.get(), null);
});

test("re-occupying after a release keeps the one-slot contract", () => {
  recordAction.set({ asnId: "a1", kind: "publish" });
  recordAction.set(null);
  recordAction.set({ asnId: "a1", kind: "restore" });
  assert.deepEqual(recordAction.get(), { asnId: "a1", kind: "restore" });
  recordAction.set(null);
});

test("subscribers hear every real change and nothing else", () => {
  const seen: (string | null)[] = [];
  let calls = 0;
  const unsubscribe = recordAction.subscribe(() => {
    calls += 1;
    const current = recordAction.get();
    seen.push(current === null ? null : current.kind);
  });
  try {
    recordAction.set({ asnId: "a1", kind: "publish" });
    // The same action again is a no-op: no listener fires.
    recordAction.set({ asnId: "a1", kind: "publish" });
    recordAction.set({ asnId: "a1", kind: "restore" });
    recordAction.set(null);
    recordAction.set(null); // already empty: no listener fires
    assert.equal(calls, 3);
    assert.deepEqual(seen, ["publish", "restore", null]);
  } finally {
    unsubscribe();
  }
});

test("an unsubscribed listener hears nothing afterwards", () => {
  let calls = 0;
  const unsubscribe = recordAction.subscribe(() => {
    calls += 1;
  });
  unsubscribe();
  recordAction.set({ asnId: "a1", kind: "sync" });
  recordAction.set(null);
  assert.equal(calls, 0);
});
