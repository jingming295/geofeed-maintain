import type { Pool } from "pg";
import { writeAudit, type PostgresIdentityStore } from "./identity-store";
import {
  applyFeedRetention,
  recordAuthority,
  switchFeedPointer,
} from "./feed-access";
import type { IdentityTransaction } from "../../modules/identity/ports/store";
import {
  FeedJobFailure,
  feedJobBudgetMs,
  feedJobLeaseMs,
  type FeedJobFailureCode,
  type FeedJobState,
} from "../../modules/publication/domain/job";
import type {
  FeedJobClaim,
  FeedJobCompletion,
  FeedJobObservation,
  FeedJobQueue,
  FeedJobRecord,
  FeedJobStore,
  FeedJobUnchangedCompletion,
  FeedVersionRecord,
} from "../../modules/publication/ports/jobs";

// Job rows are read in the same order everywhere so the camel-case mapping and
// the SQL cannot drift apart.
const columns = (alias = "") => {
  const prefix = alias ? `${alias}.` : "";
  return [
    `${prefix}id`,
    `${prefix}user_asn_id`,
    `${prefix}requested_by`,
    `${prefix}state`,
    `${prefix}received_at`,
    `${prefix}deadline_at`,
    `${prefix}started_at`,
    `${prefix}finished_at`,
    `${prefix}lease_until`,
    `${prefix}attempts`,
    `${prefix}failure_code`,
    `${prefix}version_id`,
    `${prefix}requester_auth_version`,
    `${prefix}owner_auth_version`,
    `${prefix}record_revision`,
  ].join(", ");
};

type JobRow = {
  id: string;
  user_asn_id: string;
  requested_by: string;
  state: FeedJobState;
  received_at: Date;
  deadline_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  lease_until: Date | null;
  attempts: number;
  failure_code: FeedJobFailureCode | null;
  version_id: string | null;
  requester_auth_version: number;
  owner_auth_version: number;
  record_revision: number;
};

function record(row: JobRow): FeedJobRecord {
  return {
    id: row.id,
    userAsnId: row.user_asn_id,
    state: row.state,
    receivedAt: row.received_at,
    deadlineAt: row.deadline_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    attempts: Number(row.attempts),
    failureCode: row.failure_code,
    versionId: row.version_id,
  };
}

// The ASN is always resolved by (user_id = actor, id = param, not soft-deleted)
// inside the same authorized transaction, so a foreign or unknown asnId finds
// nothing and answers exactly like a missing job. The record-level authority
// travels with it as the shared `recordAuthority` predicate — the same one the
// public read, the publish finish and the restore apply — because an enqueue that
// skipped it accepted work for a moderated record whose finish could only refuse
// it. The owner's account version and the record revision travel with it because
// the job has to remember what it was accepted against (AD-7).
const resolveOwnAsn = (tx: IdentityTransaction, actor: string, asnId: string) =>
  tx.query<{
    id: string;
    revision: number;
    owner_auth_version: number;
    allowed: boolean;
  }>(
    `SELECT a.id, a.revision, u.auth_version AS owner_auth_version,
            (${recordAuthority}) AS allowed
       FROM user_asns a
       JOIN users u ON u.id = a.user_id
      WHERE a.user_id = $1 AND a.id = $2 AND a.deleted_at IS NULL
      FOR SHARE OF a`,
    [actor, asnId],
  );

// One timestamp per answer, from the transaction that produced it: the effective
// state is `deadlineAt` compared with "now", and the deadline was computed by the
// database, so the comparison has to use the same clock. A web process a few
// seconds ahead would show "failed" while the worker still publishes.
const transactionNow = async (tx: IdentityTransaction): Promise<Date> =>
  (await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]
    .now;

// Only jobs past their deadline change here, and only because the database clock
// says so: the caller cannot ask for a state, it can only learn one. Used both by
// the poll path (so a poller never has to wait for a worker) and by the queue.
const expireDeadline = `UPDATE feed_jobs SET
  state='failed', failure_code='deadline_exceeded',
  finished_at=clock_timestamp(), lease_until=NULL`;

/**
 * Owner-facing job store. Ownership is never accepted as input: every method
 * runs inside the identity store's authorized transaction, which derives the
 * actor from the opaque token and revalidates it before commit.
 */
export class PostgresFeedJobs implements FeedJobStore {
  constructor(private readonly identity: PostgresIdentityStore) {}

  assertOwned(token: string, asnId: string): Promise<void> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const asn = await tx.query(
        `SELECT id FROM user_asns
         WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [actor.user.id, asnId],
      );
      if (!asn.rows[0]) throw new FeedJobFailure("not_found");
    });
  }

  enqueue(
    token: string,
    asnId: string,
    idempotencyKey: string,
    options: {
      beforeInsert?: (tx: IdentityTransaction, userId: string) => Promise<void>;
    } = {},
  ): Promise<FeedJobObservation> {
    return this.identity.authorizedWrite(token, {}, async (tx, actor) => {
      const asn = await resolveOwnAsn(tx, actor.user.id, asnId);
      const asnRow = asn.rows[0];
      if (!asnRow) throw new FeedJobFailure("not_found");
      // A record that was taken down (or whose owner was disabled) must not start
      // a generation at all: the finish would refuse it, so the click would only
      // spend a minute of upstream budget to learn what this row already says.
      if (!asnRow.allowed) throw new FeedJobFailure("not_found");
      // A key belongs to one record. Reusing it on another ASN is a client fault
      // rather than a second job, so it is refused before anything is written.
      const reused = await tx.query(
        `SELECT 1 FROM feed_jobs
         WHERE requested_by = $1 AND idempotency_key = $2 AND user_asn_id <> $3
         LIMIT 1`,
        [actor.user.id, idempotencyKey, asnId],
      );
      if (reused.rows[0]) throw new FeedJobFailure("invalid_request");
      // Clicking again must not join a job whose deadline has already passed: the
      // answer would be a job that can only fail, and the user would live through
      // the same wait again. Expired work of this record is failed first, by the
      // database clock, so every row the loop below can pick is still runnable.
      await tx.query(
        `${expireDeadline}
         WHERE user_asn_id = $1
           AND state IN ('queued', 'running') AND deadline_at <= clock_timestamp()`,
        [asnId],
      );
      // Two inserts at most, each after a look for an existing answer and with
      // one last look after the second: an insert can be refused by the
      // single-flight index and then find no non-terminal row, because the job
      // it collided with finished in between. The second attempt then has a
      // clear field.
      //
      // The existing answers are looked for before the insert, so only a click
      // that really starts work reaches `beforeInsert` (the publish charge): a
      // replayed key and a click that joins the job in flight start nothing and
      // are never charged. Same-account clicks already queue on the users row
      // the authorized transaction locks, so the lookups see every committed
      // job; the `ON CONFLICT` fallback below stays for safety and never
      // charges twice.
      let charged = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        // The key already named this record: the original row is the answer, with
        // its original deadline, even when that job has already finished.
        const sameKey = await tx.query<JobRow>(
          `SELECT ${columns()} FROM feed_jobs
           WHERE user_asn_id = $1 AND idempotency_key = $2`,
          [asnId, idempotencyKey],
        );
        if (sameKey.rows[0])
          return {
            job: record(sameKey.rows[0]),
            now: await transactionNow(tx),
          };
        // A different key while this record already has work in flight joins that
        // work: AD-10 allows at most one non-terminal job per record. Only a row
        // that can still run is "in flight" — the expired ones were just failed.
        const active = await tx.query<JobRow>(
          `SELECT ${columns()} FROM feed_jobs
           WHERE user_asn_id = $1 AND state IN ('queued', 'running')
             AND deadline_at > clock_timestamp()
           ORDER BY received_at, id
           LIMIT 1`,
          [asnId],
        );
        if (active.rows[0])
          return { job: record(active.rows[0]), now: await transactionNow(tx) };
        if (attempt === 2) break;
        // New work: charged on this transaction, so a refusal (429) or any later
        // rollback leaves no count behind.
        if (!charged && options.beforeInsert) {
          await options.beforeInsert(tx, actor.user.id);
          charged = true;
        }
        // One statement, one receipt instant: the deadline is the database's
        // `clock_timestamp()` plus the budget, so queue wait is inside it.
        // `ON CONFLICT DO NOTHING` covers both uniques: the idempotency key and
        // the one-non-terminal-job-per-record index.
        const inserted = await tx.query<JobRow>(
          `WITH receipt AS (SELECT clock_timestamp() AS at)
           INSERT INTO feed_jobs (
             user_asn_id, requested_by, idempotency_key,
             requester_auth_version, owner_auth_version, record_revision,
             received_at, deadline_at)
           SELECT $1, $2, $3, $4, $5, $6,
                  receipt.at, receipt.at + ($7::int * interval '1 millisecond')
             FROM receipt
           ON CONFLICT DO NOTHING
           RETURNING ${columns()}`,
          [
            asnId,
            actor.user.id,
            idempotencyKey,
            actor.user.authVersion,
            asnRow.owner_auth_version,
            asnRow.revision,
            feedJobBudgetMs,
          ],
        );
        if (inserted.rows[0])
          return {
            job: record(inserted.rows[0]),
            now: await transactionNow(tx),
          };
      }
      // Unreachable: the second attempt cannot conflict with a row that no longer
      // exists, so a failure here is an infrastructure fault, not a request error.
      throw new Error("Feed job enqueue could not resolve its conflict.");
    });
  }

  read(
    token: string,
    asnId: string,
    jobId: string,
  ): Promise<FeedJobObservation | null> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const asn = await resolveOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new FeedJobFailure("not_found");
      // Reading is where the deadline is enforced for a client with no worker
      // running the sweeper: an expired job is failed here, in the same
      // transaction as the answer. The transition is the database clock's, never
      // the caller's, so this write cannot become an operator action.
      await tx.query(
        `${expireDeadline}
         WHERE user_asn_id = $1 AND id = $2
           AND state IN ('queued', 'running') AND deadline_at <= clock_timestamp()`,
        [asnId, jobId],
      );
      const result = await tx.query<JobRow>(
        `SELECT ${columns()} FROM feed_jobs
         WHERE user_asn_id = $1 AND id = $2`,
        [asnId, jobId],
      );
      const row = result.rows[0];
      // The answer carries the instant of this same transaction, so "has the
      // deadline passed" is asked of the clock that wrote the deadline.
      return row ? { job: record(row), now: await transactionNow(tx) } : null;
    });
  }

  active(
    token: string,
    asnId: string,
  ): Promise<{ job: FeedJobRecord | null; now: Date }> {
    return this.identity.authorizedRead(token, {}, async (tx, actor) => {
      const asn = await resolveOwnAsn(tx, actor.user.id, asnId);
      if (!asn.rows[0]) throw new FeedJobFailure("not_found");
      // The same "in flight" the enqueue joins: only a row that can still run.
      const result = await tx.query<JobRow>(
        `SELECT ${columns()} FROM feed_jobs
         WHERE user_asn_id = $1 AND state IN ('queued', 'running')
           AND deadline_at > clock_timestamp()
         ORDER BY received_at, id
         LIMIT 1`,
        [asnId],
      );
      const row = result.rows[0];
      return { job: row ? record(row) : null, now: await transactionNow(tx) };
    });
  }
}

/**
 * Worker-facing queue. It takes the pool and no token: the row already names the
 * record, and the fence (`attempts`) is the only authority a finishing worker
 * presents. Every claim and finish is a short statement; no network or file work
 * happens inside one.
 */
export class PostgresFeedQueue implements FeedJobQueue {
  /** How long one claim holds the job before another worker may take it over. */
  private readonly leaseMs: number;

  constructor(
    private readonly pool: Pool,
    options: { leaseMs?: number } = {},
  ) {
    const leaseMs = options.leaseMs ?? feedJobLeaseMs;
    // A lease longer than the budget would be no lease at all (the deadline
    // already ends the job), and a lease shorter than a second would reclaim a
    // healthy worker between two renewals. Both are configuration errors.
    if (
      !Number.isInteger(leaseMs) ||
      leaseMs < 1_000 ||
      leaseMs > feedJobBudgetMs
    )
      throw new Error(
        `The feed job lease must be an integer in 1000..${feedJobBudgetMs} milliseconds.`,
      );
    this.leaseMs = leaseMs;
  }

  async sweep(): Promise<number> {
    // `statement_timestamp()` rather than `clock_timestamp()` in the comparison:
    // it is stable within the statement, so the partial deadline index can
    // narrow the scan to the expired rows; the one statement is short, so the
    // instant is the same in practice.
    const result = await this.pool.query(
      `${expireDeadline}
       WHERE state IN ('queued', 'running') AND deadline_at <= statement_timestamp()`,
    );
    return result.rowCount ?? 0;
  }

  async claim(): Promise<FeedJobClaim | null> {
    // Expired work is failed before anything is claimed, so a job that is born
    // late is never started.
    await this.sweep();
    // The job with the most budget left goes first. Every job gets the same
    // budget from receipt, so in a backlog the oldest one is the likeliest to
    // miss its deadline anyway; taking it first spends a slot on a probable
    // loss and lets the fresh jobs behind it expire too. A lapsed lease stays
    // claimable in the same order, by its own deadline. The partial index on
    // `deadline_at` serves this scan: its deadline comparison reads
    // `statement_timestamp()`, which an index condition may use (the volatile
    // `clock_timestamp()` may not); the lease and the UPDATE keep the clock.
    const result = await this.pool.query<JobRow>(
      `WITH candidate AS (
      SELECT id FROM feed_jobs
       WHERE deadline_at > statement_timestamp()
         AND state IN ('queued', 'running')
         AND (state = 'queued' OR lease_until <= clock_timestamp())
       ORDER BY deadline_at DESC, id
       FOR UPDATE SKIP LOCKED
       LIMIT 1
    ) UPDATE feed_jobs j SET
        state = 'running',
        attempts = j.attempts + 1,
        started_at = clock_timestamp(),
        -- A short lease, renewed by the attempt that holds it: a worker killed
        -- mid-run leaves a job the next worker can take over with most of the
        -- minute still unused, and the attempts counter is what stops that
        -- takeover from publishing twice. It never outlives the deadline: the
        -- deadline is what ends a job, the lease only decides who may still be
        -- working on it.
        lease_until = LEAST(
          j.deadline_at,
          clock_timestamp() + make_interval(secs => $1::double precision)
        )
      FROM candidate c WHERE j.id = c.id
      RETURNING ${columns("j")}`,
      [this.leaseMs / 1000],
    );
    const row = result.rows[0];
    if (!row) return null;
    const claimed = record(row) as FeedJobClaim;
    // The claim's own window, so the run's heartbeat follows whatever lease this
    // queue was configured with rather than the default.
    return { ...claimed, leaseUntil: row.lease_until ?? claimed.deadlineAt };
  }

  async renew(claim: FeedJobClaim): Promise<Date | null> {
    // Three conditions, all of them the fence: the job is still running, this
    // attempt is still the current one, and its lease has not already lapsed.
    // The last one matters — between an expiry and a takeover nobody owns the
    // job, and letting the expired attempt revive its own lease would hand it
    // back the job the reclaim exists to move on.
    const result = await this.pool.query<{ lease_until: Date }>(
      `UPDATE feed_jobs SET lease_until = LEAST(
         deadline_at,
         clock_timestamp() + make_interval(secs => $3::double precision)
       )
        WHERE id = $1 AND attempts = $2 AND state = 'running'
          AND lease_until > clock_timestamp()
        RETURNING lease_until`,
      [claim.id, claim.attempts, this.leaseMs / 1000],
    );
    return result.rows[0]?.lease_until ?? null;
  }

  async complete(
    claim: FeedJobClaim,
    version: FeedVersionRecord,
  ): Promise<FeedJobCompletion> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock order is users, record, job (AD-7), the same order every authorized
      // transaction uses. The audit row below names the owner and the requester,
      // and its foreign keys take `FOR KEY SHARE` on both users rows, which waits
      // for the `FOR UPDATE` an authorized write holds there before it takes the
      // record. So the same locks are taken here first, in the identity store's
      // sorted order: taken after the record they would deadlock with an owner's
      // save. Neither id of an existing record or job ever changes, so reading
      // them unlocked is safe; a record that was deleted finds no row here and is
      // refused as `lost` below.
      const parties = (
        await client.query<{ owner_id: string; requester_id: string }>(
          `SELECT a.user_id AS owner_id, j.requested_by AS requester_id
             FROM user_asns a CROSS JOIN feed_jobs j
            WHERE a.id = $1 AND j.id = $2`,
          [claim.userAsnId, claim.id],
        )
      ).rows[0];
      if (parties)
        await client.query(
          `SELECT id FROM users WHERE id = ANY($1::uuid[])
            ORDER BY id FOR KEY SHARE`,
          [[parties.owner_id, parties.requester_id]],
        );
      const asn = await client.query<{
        allowed: boolean;
        revision: number;
        user_id: string;
        as_number: string;
        owner_auth_version: number;
      }>(
        `SELECT (${recordAuthority}) AS allowed, a.revision,
                a.user_id, a.as_number, u.auth_version AS owner_auth_version
           FROM user_asns a JOIN users u ON u.id = a.user_id
          WHERE a.id = $1
          FOR UPDATE OF a`,
        [claim.userAsnId],
      );
      const asnRow = asn.rows[0];
      const job = await client.query<JobRow>(
        `SELECT ${columns()} FROM feed_jobs WHERE id = $1 FOR UPDATE`,
        [claim.id],
      );
      const row = job.rows[0];
      // Re-checked under the lock and against the database clock: the lease must
      // still be this attempt's, unexpired, and the deadline must not have
      // passed. Only then may a version row exist at all.
      const now = (
        await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")
      ).rows[0].now;
      if (
        !asnRow ||
        !row ||
        row.state !== "running" ||
        Number(row.attempts) !== claim.attempts ||
        row.lease_until === null ||
        row.lease_until.getTime() <= now.getTime() ||
        row.deadline_at.getTime() <= now.getTime()
      ) {
        await client.query("ROLLBACK");
        return "lost";
      }
      const requester = (
        await client.query<{
          auth_version: number;
          status: string;
          deleted_at: Date | null;
        }>("SELECT auth_version, status, deleted_at FROM users WHERE id = $1", [
          row.requested_by,
        ])
      ).rows[0];
      // The authority the click was accepted under must still exist: the record
      // was not deleted, re-annotated (its revision moved) or placed under a
      // moderation block, neither account was disabled, deleted or had its
      // sessions revoked, and no other owner took the record over. A version
      // produced for any other state would be published on a machine the user no
      // longer controls, or on one the public gate refuses to serve (AD-7, AD-8).
      //
      // The revision comparison is the whole fence for a takedown. Every write
      // that must invalidate an accepted job — an owner or administrator location
      // edit, a sync that finds a located prefix gone or back (or, on a record
      // that was no draft, another network's announcement that changes a line), a
      // restore, an administrator's block or unblock of the record, and a
      // dictionary apply that retires or restores a code the record prints
      // (`bumpRecords` in dictionary.ts) — bumps `user_asns.revision` in its own
      // transaction, so a block accepted mid-run arrives here as a stale
      // revision and a result that was accepted before it can never reach the
      // pointer. That is why the takedown needs no second marker and this path
      // stays the single writer.
      if (
        !asnRow.allowed ||
        Number(asnRow.owner_auth_version) !== Number(row.owner_auth_version) ||
        Number(asnRow.revision) !== Number(row.record_revision) ||
        !requester ||
        requester.status !== "active" ||
        requester.deleted_at !== null ||
        Number(requester.auth_version) !== Number(row.requester_auth_version)
      ) {
        await client.query("ROLLBACK");
        return "stale";
      }
      // The record lock serializes version numbering per record, so two workers
      // can never claim the same number. The row is inserted `staged` only inside
      // this transaction: it becomes servable in the same commit that moves the
      // pointer, so no reader ever sees a version row nothing points at or a
      // pointer to a version that is not `successful` (AD-9).
      const inserted = await client.query<{ version: number }>(
        // The input revision is read under the record lock, past the revision
        // check above, so it is the one the generation was built from.
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count, input_revision)
         SELECT $1, $2, coalesce(max(version), 0) + 1, 'staged', $3, $4, $5,
                (SELECT input_revision FROM user_asns WHERE id = $2)
           FROM feed_versions WHERE user_asn_id = $2
         RETURNING version`,
        [
          version.id,
          claim.userAsnId,
          version.contentSha256,
          version.byteSize,
          version.lineCount,
        ],
      );
      // Publishing belongs here and nowhere else: every condition it must respect
      // — lease, fence, deadline, both accounts' versions and the record revision
      // — was decided above under these same locks, so a late, stale or
      // unauthorized result can never reach the pointer (AD-7).
      const servable = await client.query(
        `UPDATE feed_versions SET state='successful'
          WHERE id=$1 AND user_asn_id=$2`,
        [version.id, claim.userAsnId],
      );
      // Unreachable: the row was inserted one statement ago in this transaction.
      // Throwing rolls the whole finish back instead of pointing at a version the
      // read gate would refuse, which would be a success nobody can fetch.
      if (servable.rowCount !== 1)
        throw new Error("Feed version could not be published.");
      // First publish creates the row, a replacement switches it, through the one
      // shared compare-and-set (`switchFeedPointer`) that the restore also uses:
      // a pointer that moved for any reason in between cannot be overwritten
      // silently, and a third writer cannot appear with a fourth variant of it.
      // The record lock already serializes this, and the assertion inside the
      // switch makes any future writer that skips it fail loudly.
      const pointer = await client.query<{ version_id: string }>(
        "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
        [claim.userAsnId],
      );
      const previousVersionId = pointer.rows[0]?.version_id ?? null;
      await switchFeedPointer(
        client,
        claim.userAsnId,
        version.id,
        previousVersionId,
      );
      // Retention belongs here, in the transaction that moved the pointer, so the
      // servable set changes in one commit with the version that displaced it.
      // The shared statement (`applyFeedRetention`) is what makes the migration
      // import keep the same five rather than a second interpretation of them.
      await applyFeedRetention(client, claim.userAsnId, version.id);
      // Who published what (AD-7). The row commits with the pointer move or not
      // at all, and its ids are plain metadata, so it outlives the record.
      const asNumber = Number(asnRow.as_number);
      if (!Number.isSafeInteger(asNumber))
        throw new Error("Stored ASN is outside the safe integer range.");
      await writeAudit(client, {
        actorUserId: row.requested_by,
        targetUserId: asnRow.user_id,
        action: "publish_feed",
        metadata: {
          asnId: claim.userAsnId,
          asNumber,
          versionId: version.id,
          version: Number(inserted.rows[0].version),
          previousVersionId,
          jobId: claim.id,
        },
      });
      // Last, so one commit carries the file reference, the version state, the
      // pointer, the retention marks, the audit row and the job's own success:
      // none of them is ever observed apart.
      await client.query(
        `UPDATE feed_jobs SET
           state='succeeded', version_id=$2, finished_at=clock_timestamp(), lease_until=NULL
         WHERE id = $1`,
        [claim.id, version.id],
      );
      await client.query("COMMIT");
      return "ok";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lock-free read of the digest the record's pointer currently serves: the
   * pipeline's cheap pre-check before generating and writing any file.
   */
  async currentContentSha(userAsnId: string): Promise<string | null> {
    const result = await this.pool.query<{ content_sha256: string }>(
      `SELECT v.content_sha256
         FROM feed_pointers p JOIN feed_versions v ON v.id = p.version_id
        WHERE p.user_asn_id = $1`,
      [userAsnId],
    );
    return result.rows[0]?.content_sha256 ?? null;
  }

  /**
   * The unchanged finish: the same locks, lock order and re-checks as
   * `complete` (AD-7), plus one more — the pointer's digest is re-read under
   * those locks and must still equal what the pipeline produced, so a pointer
   * that moved between the lock-free pre-check and here answers `stale` and
   * the job is failed rather than counted as a fresh publish of stale bytes.
   */
  async completeUnchanged(
    claim: FeedJobClaim,
    contentSha256: string,
  ): Promise<FeedJobUnchangedCompletion> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock order and rationale exactly as in `complete` above.
      const parties = (
        await client.query<{ owner_id: string; requester_id: string }>(
          `SELECT a.user_id AS owner_id, j.requested_by AS requester_id
             FROM user_asns a CROSS JOIN feed_jobs j
            WHERE a.id = $1 AND j.id = $2`,
          [claim.userAsnId, claim.id],
        )
      ).rows[0];
      if (parties)
        await client.query(
          `SELECT id FROM users WHERE id = ANY($1::uuid[])
            ORDER BY id FOR KEY SHARE`,
          [[parties.owner_id, parties.requester_id]],
        );
      const asn = await client.query<{
        allowed: boolean;
        revision: number;
        user_id: string;
        owner_auth_version: number;
      }>(
        `SELECT (${recordAuthority}) AS allowed, a.revision,
                a.user_id, u.auth_version AS owner_auth_version
           FROM user_asns a JOIN users u ON u.id = a.user_id
          WHERE a.id = $1
          FOR UPDATE OF a`,
        [claim.userAsnId],
      );
      const asnRow = asn.rows[0];
      const job = await client.query<JobRow>(
        `SELECT ${columns()} FROM feed_jobs WHERE id = $1 FOR UPDATE`,
        [claim.id],
      );
      const row = job.rows[0];
      const now = (
        await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")
      ).rows[0].now;
      if (
        !asnRow ||
        !row ||
        row.state !== "running" ||
        Number(row.attempts) !== claim.attempts ||
        row.lease_until === null ||
        row.lease_until.getTime() <= now.getTime() ||
        row.deadline_at.getTime() <= now.getTime()
      ) {
        await client.query("ROLLBACK");
        return "lost";
      }
      const requester = (
        await client.query<{
          auth_version: number;
          status: string;
          deleted_at: Date | null;
        }>("SELECT auth_version, status, deleted_at FROM users WHERE id = $1", [
          row.requested_by,
        ])
      ).rows[0];
      if (
        !asnRow.allowed ||
        Number(asnRow.owner_auth_version) !== Number(row.owner_auth_version) ||
        Number(asnRow.revision) !== Number(row.record_revision) ||
        !requester ||
        requester.status !== "active" ||
        requester.deleted_at !== null ||
        Number(requester.auth_version) !== Number(row.requester_auth_version)
      ) {
        await client.query("ROLLBACK");
        return "stale";
      }
      // The deciding re-check: under the record lock, the pointer must still
      // serve exactly the bytes the pipeline reproduced. Anything else — a
      // publish, a restore, a moderator flip in between — makes this a `stale`
      // finish so the unchanged shortcut can never hide a real change.
      const current = await client.query<{
        version_id: string;
        content_sha256: string;
      }>(
        `SELECT p.version_id, v.content_sha256
           FROM feed_pointers p JOIN feed_versions v ON v.id = p.version_id
          WHERE p.user_asn_id = $1`,
        [claim.userAsnId],
      );
      const served = current.rows[0];
      if (!served || served.content_sha256 !== contentSha256) {
        await client.query("ROLLBACK");
        return "stale";
      }
      // Success against the served version: no new version row, no pointer move,
      // no retention mark and no audit (nothing public changed), but the served
      // version's `input_revision` catches up to the record's current revision so
      // a migrated v1 (NULL input_revision) or a revert back to published bytes
      // clears the stale `draft` indicator instead of staying stuck forever.
      await client.query(
        `UPDATE feed_versions
            SET input_revision = (SELECT input_revision FROM user_asns WHERE id = $2)
          WHERE id = $1
            AND input_revision IS DISTINCT FROM (SELECT input_revision FROM user_asns WHERE id = $2)`,
        [served.version_id, claim.userAsnId],
      );
      await client.query(
        `UPDATE feed_jobs SET
           state='succeeded', version_id=$2, finished_at=clock_timestamp(), lease_until=NULL
         WHERE id = $1`,
        [claim.id, served.version_id],
      );
      await client.query("COMMIT");
      return "unchanged";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async fail(
    claim: FeedJobClaim,
    failureCode: FeedJobFailureCode,
  ): Promise<boolean> {
    // A worker that discovers the deadline passed may still record that fact
    // even though its lease has expired: the deadline is the real boundary, and
    // the sweep would otherwise have to wait for the next run to say so.
    const result = await this.pool.query(
      `UPDATE feed_jobs SET
         state='failed',
         failure_code = CASE WHEN deadline_at <= clock_timestamp() THEN 'deadline_exceeded' ELSE $3::text END,
         finished_at = clock_timestamp(),
         lease_until = NULL
       WHERE id = $1 AND attempts = $2 AND state = 'running'
         AND (lease_until > clock_timestamp() OR deadline_at <= clock_timestamp())`,
      [claim.id, claim.attempts, failureCode],
    );
    return result.rowCount === 1;
  }

  async committedVersion(jobId: string): Promise<string | null> {
    const result = await this.pool.query<{ version_id: string | null }>(
      "SELECT version_id FROM feed_jobs WHERE id = $1 AND state = 'succeeded'",
      [jobId],
    );
    return result.rows[0]?.version_id ?? null;
  }
}
