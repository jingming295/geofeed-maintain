/*
 * The one lock between a dictionary apply and the writes that can put a routed
 * prefix on a code or take it off one (epic 10, story 2): an owner's location
 * save and Replace… (moving a record's prefixes off a retired subdivision),
 * an administrator's change, a route refresh and its zero-active
 * confirmation, both paths of the migration import, and the erase of an
 * account, which also takes its records out of what earlier applies recorded.
 *
 * An apply bumps every live record with a routed prefix on a code it retires or
 * restores, and its bump reads the prefixes as of that statement. A write that
 * committed after that read and before the apply's commit would leave its
 * record unbumped, and a publish built in between would keep printing the old
 * code with no draft to say so. So every such write holds this lock shared, and
 * an apply holds it exclusive, each until its transaction ends: an apply waits
 * for the writes already in flight, and a write that starts later waits until
 * the apply has committed. Writes share it and don't wait for each other here,
 * except that while an apply is queued, writes that start later queue behind
 * it until it gets the lock or gives up at `lock_timeout`.
 *
 * Order: a write takes it after its users rows and before any record or prefix
 * row; an apply after its users row and before it locks the dictionary tables.
 * A wait is bounded by the connection's `lock_timeout`, like any other lock.
 *
 * Keyed per database and schema in this repository's class for global locks
 * (194734 migrations, 194735 the admin bootstrap, 194736 the import run).
 */
const dictionaryLockKey =
  "194737, hashtext(current_database() || ':' || coalesce(current_schema(), 'public') || ':dictionary')";

/** A prefix write's share of the lock, until its transaction ends. */
export const dictionaryLockShared = `SELECT pg_advisory_xact_lock_shared(${dictionaryLockKey})`;

/** An apply's hold on the lock, until its transaction ends. */
export const dictionaryLockExclusive = `SELECT pg_advisory_xact_lock(${dictionaryLockKey})`;
