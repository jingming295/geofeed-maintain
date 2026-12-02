import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { dictionaryLockExclusive } from "../../src/infra/db/dictionary-lock";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";
import type {
  IdentityStore,
  SessionToken,
} from "../../src/modules/identity/ports/store";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";

// Test-only verifier shared by the catalog suites: no production adapter is
// involved and no cryptographic material is created here. It answers the
// evidence the store asks for from the database clock and refuses a claim that
// does not carry the fields its purpose requires.
export const fixture: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0]
      .now as Date;
    assert.ok(context.userId && context.authVersion > 0);
    if (context.purpose === "full") assert.ok(context.sessionId);
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};

// A malformed input is a client error: every parser on this surface answers
// `invalid_request` (400) rather than a bare failure.
export const invalid = (fn: () => unknown) =>
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof CatalogFailure && error.code === "invalid_request",
  );

// Every catalog response, success or failure, must stay uncacheable.
export const noStore = (response: Response) =>
  assert.equal(response.headers.get("cache-control"), "no-store");

/**
 * A fresh schema in the test database, migrated and set as the connection's
 * `search_path`. The random suffix is what makes one run independent of the next:
 * a suite never sees another suite's rows, and a failed run cannot poison the
 * following one.
 */
export async function testSchema(
  admin: PoolClient,
  label: string,
): Promise<string> {
  const name = `${label}_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${quoteSchema(name)}`);
  await admin.query(`SET search_path TO ${quoteSchema(name)}`);
  await migrateConnection(admin, name);
  return name;
}

/**
 * The rows every catalog and feed suite seeds: one active account, one ASN
 * record of it, and a `full` session. They were copied into each new suite and
 * the copies had started to differ (one `record()` took no AS number at all), so
 * the shape lives here once.
 */
export function catalogRows(
  admin: Pick<PoolClient, "query">,
  store: Pick<IdentityStore, "issueSession" | "rotateSession">,
) {
  return {
    /** A verified, active account. */
    async user(): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
           VALUES ($1,'test-only','argon2id','active',$2,'email') RETURNING id`,
          [`${randomUUID()}@example.test`, new Date()],
        )
      ).rows[0].id as string;
    },
    /** One ASN record of that account, with the public id the database made. */
    async record(
      userId: string,
      asNumber: number,
    ): Promise<{ id: string; publicId: string }> {
      const row = (
        await admin.query(
          "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id, public_id",
          [userId, asNumber],
        )
      ).rows[0];
      return { id: row.id as string, publicId: row.public_id as string };
    },
    /**
     * One network on that record, as a registry refresh would leave it: a new
     * live prefix changes what the next feed contains, so the revision moves.
     */
    async prefix(
      userId: string,
      recordId: string,
      cidr: string,
    ): Promise<{ id: string; cidr: string }> {
      const row = (
        await admin.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr)
           VALUES ($1,$2,$3::cidr) RETURNING id, canonical_cidr::text AS cidr`,
          [userId, recordId, cidr],
        )
      ).rows[0];
      await admin.query(
        "UPDATE user_asns SET revision = revision + 1 WHERE id = $1",
        [recordId],
      );
      return { id: row.id as string, cidr: row.cidr as string };
    },
    /** A token that passed the restricted step and then the step-up. */
    async full(id: string): Promise<string> {
      const limited: SessionToken = await store.issueSession(
        id,
        "password_verified",
        fixture,
      );
      return (await store.rotateSession(limited.token, "full", fixture)).token;
    },
  };
}

/**
 * The adoption check for one prefix writer (epic 10's apply race). `holder`, a
 * connection on the suite's schema, takes the dictionary lock exclusive as an
 * apply does; `write` then has to queue on an advisory lock `holder` holds and
 * finish only once it is released. A write that finishes first, or never
 * queues, fails the check. Returns what the write returned.
 */
export async function waitsForApply<T>(
  holder: PoolClient,
  write: () => Promise<T>,
): Promise<T> {
  const { pid } = (
    await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  ).rows[0];
  await holder.query("BEGIN");
  try {
    await holder.query(dictionaryLockExclusive);
  } catch (error) {
    await holder.query("ROLLBACK");
    throw error;
  }
  let settled = false;
  const pending = write().finally(() => {
    settled = true;
  });
  // Awaited below; a refusal meanwhile must not surface as unhandled.
  pending.catch(() => undefined);
  try {
    // The holder holds nothing else, so a backend it blocks on an advisory
    // lock is the write, queued on the dictionary lock.
    for (let attempt = 0; ; attempt += 1) {
      assert.ok(
        !settled,
        "the write finished while an apply held the dictionary lock",
      );
      const queued = await holder.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND $1 = ANY(pg_blocking_pids(pid))`,
        [pid],
      );
      if (queued.rows[0].n > 0) break;
      assert.ok(attempt < 500, "the write never queued on the dictionary lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await holder.query("ROLLBACK");
  }
  return pending;
}
