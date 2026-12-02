import assert from "node:assert/strict";
import test from "node:test";
import { dropDatabase } from "../../src/infra/db/drop-database";

// The two refusals the drop waits out, as PostgreSQL reports them.
const autovacuum = () =>
  Object.assign(new Error("permission denied to terminate process"), {
    code: "42501",
    routine: "TerminateOtherDBBackends",
  });
const inUse = () =>
  Object.assign(new Error("database is being accessed by other users"), {
    code: "55006",
  });

// A connection that throws the given errors, one per call, then succeeds; it
// records every statement it was sent.
function connection(...errors: Error[]) {
  const sent: string[] = [];
  return {
    sent,
    async query(text: string) {
      sent.push(text);
      const next = errors.shift();
      if (next) throw next;
    },
  };
}
const noWait = { sleep: async () => {} };

test("a drop that succeeds is forced once", async () => {
  const db = connection();
  await dropDatabase(db, "scratch", noWait);
  assert.deepEqual(db.sent, ['DROP DATABASE IF EXISTS "scratch" WITH (FORCE)']);
});

test("autovacuum on the database falls back to a plain drop", async () => {
  const db = connection(autovacuum());
  await dropDatabase(db, "scratch", noWait);
  assert.deepEqual(db.sent, [
    'DROP DATABASE IF EXISTS "scratch" WITH (FORCE)',
    'DROP DATABASE IF EXISTS "scratch"',
  ]);
});

test("a database still in use is retried, forced again", async () => {
  const db = connection(autovacuum(), inUse());
  await dropDatabase(db, "scratch", noWait);
  assert.equal(db.sent.length, 3);
  assert.match(db.sent[2], /WITH \(FORCE\)$/);
});

test("waits between attempts and gives up at the deadline", async () => {
  let clock = 0;
  const waits: number[] = [];
  const db = connection(...Array.from({ length: 50 }, autovacuum));
  await assert.rejects(
    dropDatabase(db, "scratch", {
      budgetMs: 1_000,
      delayMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    }),
    (error: { code?: string }) => error.code === "42501",
  );
  // 0, 250, 500 and 750 ms try again; the next wait would reach the deadline.
  assert.deepEqual(waits, [250, 250, 250]);
  assert.equal(db.sent.length, 4);
});

test("any other error is thrown at once, a 42501 of another kind too", async () => {
  const owner = Object.assign(new Error("must be owner of database scratch"), {
    code: "42501",
    routine: "aclcheck_error",
  });
  for (const error of [
    owner,
    Object.assign(new Error("does not exist"), { code: "3D000" }),
    new Error("connection terminated"),
  ]) {
    const db = connection(error, autovacuum());
    await assert.rejects(
      dropDatabase(db, "scratch", noWait),
      (e) => e === error,
    );
    assert.equal(db.sent.length, 1);
  }
});

test("the name is quoted as an identifier", async () => {
  const db = connection();
  await dropDatabase(db, 'odd"name', noWait);
  assert.deepEqual(db.sent, [
    'DROP DATABASE IF EXISTS "odd""name" WITH (FORCE)',
  ]);
});
