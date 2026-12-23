import { setTimeout as sleep } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { faultCode, logLine } from "../logging/redact";
import { eraseAccount } from "./erase-account";

/*
 * The clean-up of stale accounts (ticket 11): an account nobody verified and an
 * account an administrator deleted are erased 30 days later. The publishing
 * worker runs it when it starts and every hour, on a connection of its own.
 *
 * Only `eraseAccount` erases, one account to a transaction, so an account that
 * fails stays whole and the others still go. Nothing is remembered between two
 * runs: each asks the database again who is due.
 */

/** From the start of one run to the start of the next. */
const everyMs = 60 * 60 * 1000;

/**
 * Whether the 30 days of the account `u` are over at `$1`, the run's start by
 * the database clock. A deleted account counts from the delete, whatever it was
 * before. One nobody verified counts from the sign-up; it stays while it is
 * disabled, or while it has a link that still verifies it (what `consume` in
 * `identity-credentials.ts` accepts). A platform administrator always stays: an
 * old install's first one may never have verified, and nobody can make another.
 */
const due = `u.role <> 'platform_admin' AND (
  u.deleted_at <= $1::timestamptz - interval '720 hours'
  OR (u.deleted_at IS NULL AND u.email_verified_at IS NULL AND u.status <> 'disabled'
      AND u.created_at <= $1::timestamptz - interval '720 hours'
      AND NOT EXISTS (SELECT 1 FROM identity_tokens t WHERE t.user_id = u.id
        AND t.purpose = 'verify_email' AND t.consumed_at IS NULL
        AND t.expires_at > $1 AND t.auth_version = u.auth_version)))`;

/** Who a run found, and which of the two reasons it was. */
type Listed = { id: string; deleted: boolean };

/** What one run did: the event and the fields of its log line. */
export type AccountCleanupRun = {
  /**
   * `stopped`: the worker was told to stop with accounts still on the list.
   * `failed`: the database did not answer, which ends a run wherever it is.
   */
  event: "finished" | "stopped" | "failed";
  erased: number;
  /** Accounts an error of their own left whole. The next run tries them again. */
  failed: number;
  /** Due at the run's start and still there at its end; `null` if `failed`. */
  overdue: number | null;
  /** How often each error code came, the one that ended the run included. */
  errors: Record<string, number>;
  durationMs: number;
};

/** Erases one account, unless something changed since it was listed. */
async function eraseIfDue(
  tx: PoolClient,
  account: Listed,
  now: string,
): Promise<boolean> {
  await tx.query("BEGIN");
  // Whatever changes an account takes this row first, so from here on it stands
  // still. The question comes in a statement of its own: only a new snapshot
  // sees the link or the save that was committed while this one waited.
  await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [account.id]);
  // For the reason it was listed, too: an account somebody just brought back by
  // hand would otherwise go at once if it had never been verified.
  const still = await tx.query(
    `SELECT 1 FROM users u
      WHERE u.id = $2 AND (u.deleted_at IS NOT NULL) = $3 AND ${due}`,
    [now, account.id, account.deleted],
  );
  const erase = still.rowCount === 1;
  if (erase) await eraseAccount(tx, account.id, "cleanup");
  // PostgreSQL answers ROLLBACK to the COMMIT of a failed transaction.
  if ((await tx.query("COMMIT")).command !== "COMMIT")
    throw new Error("The erase was rolled back at COMMIT.");
  return erase;
}

/**
 * One run over everybody who is due, the oldest first. `signal` stops it after
 * the account it is at. It never throws: an error costs the one account it hit,
 * and only a database that does not answer ends the run.
 */
export async function runAccountCleanup(
  pool: Pool,
  signal: AbortSignal,
): Promise<AccountCleanupRun> {
  const from = performance.now();
  const run: AccountCleanupRun = {
    event: "finished",
    erased: 0,
    failed: 0,
    overdue: null,
    errors: {},
    durationMs: 0,
  };
  const note = (error: unknown) => {
    const code = faultCode(error);
    run.errors[code] = (run.errors[code] ?? 0) + 1;
  };
  try {
    // One moment for everybody, as text because a `Date` drops the microseconds.
    // A link that is alive now protects its account until the next run.
    const [{ now }] = (
      await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now")
    ).rows;
    const listed = (
      await pool.query<Listed>(
        `SELECT u.id, u.deleted_at IS NOT NULL AS deleted FROM users u
          WHERE ${due}
          ORDER BY coalesce(u.deleted_at, u.created_at), u.id`,
        [now],
      )
    ).rows;
    for (const account of listed) {
      if (signal.aborted) {
        run.event = "stopped";
        break;
      }
      // Outside the account's own `try`: a failed connect is no account's fault.
      const tx = await pool.connect();
      let broken = false;
      try {
        if (await eraseIfDue(tx, account, now)) run.erased += 1;
      } catch (error) {
        run.failed += 1;
        note(error);
        await tx.query("ROLLBACK").catch(() => {
          broken = true;
        });
      } finally {
        tx.release(broken);
      }
    }
    // Asked rather than added up: an account kept for good reason is not
    // overdue, and one whose COMMIT got no answer may well be gone.
    const [{ overdue }] = (
      await pool.query<{ overdue: number }>(
        `SELECT count(*)::int AS overdue FROM users u
          WHERE u.id = ANY ($2::uuid[]) AND ${due}`,
        [now, listed.map(({ id }) => id)],
      )
    ).rows;
    run.overdue = overdue;
  } catch (error) {
    run.event = "failed";
    note(error);
  }
  run.durationMs = Math.round(performance.now() - from);
  return run;
}

/**
 * A run now and one every hour, with one line each, until `signal` stops it. It
 * never rejects, so nothing in here can end the process it shares with the
 * publishes.
 */
export async function loopAccountCleanup(
  pool: Pool,
  { signal, log }: { signal: AbortSignal; log: (line: string) => void },
): Promise<void> {
  while (!signal.aborted) {
    const from = performance.now();
    const { event, ...fields } = await runAccountCleanup(pool, signal);
    log(logLine("account-cleanup", event, fields));
    const left = everyMs - (performance.now() - from);
    // The stop is the one way this rejects, and the loop's end.
    await sleep(Math.max(0, left), undefined, { signal }).catch(() => {});
  }
}
