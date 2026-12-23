import type { PostgresIdentityStore } from "./identity-store";
import type {
  AccountDeleteResult,
  AccountDisableResult,
  AccountEnableResult,
  IdentityTransaction,
} from "../../modules/identity/ports/store";
import { CatalogFailure } from "../../modules/catalog/domain/user-asn";
import {
  parsePrefixLocationInput,
  type CityRecord,
  type ZipcodeRecord,
} from "../../modules/catalog/domain/location";
import {
  parseAsnBlockRequest,
  parseDeleteRequest,
  parseDisableRequest,
  parseEnableRequest,
  parseMfaResetInput,
  type AdminAsnBlockResult,
  type AdminAsnDeleteResult,
  type AdminAsnRecord,
  type AdminPrefixRecord,
  type AdminResources,
  type AdminUserPage,
  type AdminUserRecord,
  type UserListQuery,
} from "../../modules/catalog/domain/admin";
import { dictionaryLockShared } from "./dictionary-lock";
import { resolveLocation, subdivisionRetiredColumn } from "./locations";
import { enqueueIdentityToken, type TokenMail } from "./identity-tokens";
import { IdentityFailure } from "../../modules/identity/domain/policy";

// The directory reads these six columns and nothing else: no password hash, no
// credential scheme, no MFA or recovery material, no session or token rows.
const userColumns = `id, email, role, status, email_verified_at AS "emailVerifiedAt", created_at AS "createdAt"`;

type UserRow = {
  id: string;
  email: string;
  role: AdminUserRecord["role"];
  status: AdminUserRecord["status"];
  emailVerifiedAt: Date | null;
  createdAt: Date;
};

// `deleted_at` travels with the row so the selected account's table can mark a
// soft-deleted record instead of hiding it; `moderation_block` travels with it so
// the same table can offer the matching Block or Unblock action and mark a
// record that is under an independent takedown. The ASN and admin surfaces share
// the same column list otherwise.
const asnColumns = `id, as_number, public_id, revision, status,
  deleted_at AS "deletedAt", moderation_block AS "moderationBlock"`;

type AsnRow = {
  id: string;
  as_number: string;
  public_id: string;
  revision: number;
  status: AdminAsnRecord["status"];
  deletedAt: Date | null;
  moderationBlock: boolean;
};

// Each location row says whether its stored subdivision is one an ISO 3166 sync
// retired (epic 10, story 3), exactly like the owner's lists, so the page marks
// it where it shows the code.
const prefixColumns = `id, user_asn_id, canonical_cidr::text AS cidr,
  country_code, subdivision_code, city_id, zipcode_id,
  ${subdivisionRetiredColumn("prefixes")}`;

type PrefixRow = {
  id: string;
  user_asn_id: string;
  cidr: string;
  country_code: string | null;
  subdivision_code: string | null;
  subdivision_retired: boolean;
  city_id: string | null;
  zipcode_id: string | null;
};

const cityColumns = `id, name, country_code, subdivision_code,
  ${subdivisionRetiredColumn("cities")}`;

type CityRow = {
  id: string;
  name: string;
  country_code: string;
  subdivision_code: string | null;
  subdivision_retired: boolean;
};

const zipcodeColumns = `id, code, country_code, subdivision_code, city_id,
  ${subdivisionRetiredColumn("zipcodes")}`;

type ZipcodeRow = {
  id: string;
  code: string;
  country_code: string;
  subdivision_code: string | null;
  subdivision_retired: boolean;
  city_id: string | null;
};

// ISO strings keep the JSON stable across drivers and time zones; the database
// stores UTC and `no-store` means the value is never cached anyway.
const user = (row: UserRow): AdminUserRecord => ({
  id: row.id,
  email: row.email,
  role: row.role,
  status: row.status,
  emailVerifiedAt: row.emailVerifiedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

// `as_number` is int8, which node-postgres returns as a string; it is mapped back
// to a JSON-safe number explicitly, exactly like the owner-facing adapter.
const asn = (row: AsnRow): AdminAsnRecord => {
  const asNumber = Number(row.as_number);
  if (!Number.isSafeInteger(asNumber))
    throw new Error("Stored ASN is outside the safe integer range.");
  return {
    id: row.id,
    asNumber,
    publicId: row.public_id,
    revision: row.revision,
    status: row.status,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    moderationBlock: row.moderationBlock,
  };
};

const prefix = (row: PrefixRow): AdminPrefixRecord => ({
  id: row.id,
  userAsnId: row.user_asn_id,
  cidr: row.cidr,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
  cityId: row.city_id,
  zipcodeId: row.zipcode_id,
});

const city = (row: CityRow): CityRecord => ({
  id: row.id,
  name: row.name,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
});

const zipcode = (row: ZipcodeRow): ZipcodeRecord => ({
  id: row.id,
  code: row.code,
  countryCode: row.country_code,
  subdivisionCode: row.subdivision_code,
  subdivisionRetired: row.subdivision_retired,
  cityId: row.city_id,
});

/**
 * The target is resolved by id only, after the administrative capability has
 * been checked in the surrounding authorized transaction. An unknown or
 * soft-deleted id answers `not_found` instead of the identity layer's
 * "no such user" 401, and it is not an existence oracle because the caller must
 * already be an administrator.
 */
async function assertTargetExists(
  tx: IdentityTransaction,
  targetUserId: string,
): Promise<void> {
  const result = await tx.query(
    "SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL",
    [targetUserId],
  );
  if (!result.rows[0]) throw new CatalogFailure("not_found");
}

/**
 * The target of an MFA reset is resolved by id **without** the `deleted_at`
 * filter, because FR37 requires a soft-deleted account's authentication material
 * to stay resettable. That distinction is deliberate and visible to the caller:
 * this surface is administrator-only, so it is not an existence oracle for
 * anyone else, a soft-deleted id is a legitimate subject and succeeds, and 404 is
 * reserved for an id that never existed.
 */
async function assertAnyTargetExists(
  tx: IdentityTransaction,
  targetUserId: string,
): Promise<void> {
  const result = await tx.query("SELECT id FROM users WHERE id = $1", [
    targetUserId,
  ]);
  if (!result.rows[0]) throw new CatalogFailure("not_found");
}

/**
 * Administrator adapter for a user directory and one target's resources. Every
 * operation runs inside the identity store's authorized transaction with
 * `administrative: true`, so the `admin` capability (full session plus
 * `platform_admin`) is re-checked from the users row on every request: removing
 * the role denies the very next call without waiting for the session to expire.
 */
export class PostgresAdmin {
  constructor(
    private readonly identity: PostgresIdentityStore,
    // Mail composition belongs to the adapter, the transaction to the store; the
    // reset queues its notice through this config inside the store's callback.
    // It is a factory so the directory and resource reads, which never send
    // mail, do not require mail keys to be configured.
    private readonly mail?: () => TokenMail,
  ) {}

  listUsers(token: string, query: UserListQuery): Promise<AdminUserPage> {
    return this.identity.authorizedRead(
      token,
      { administrative: true },
      async (tx) => {
        // `left(email, length(term))` is an exact prefix test, so a term that
        // contains `%` or `_` cannot widen the match the way LIKE would.
        const result = await tx.query<UserRow>(
          `SELECT ${userColumns} FROM users
           WHERE deleted_at IS NULL
             AND ($1::text IS NULL OR left(email, length($1::text)) = $1::text)
             AND ($2::text IS NULL OR email > $2::text)
           ORDER BY email, id
           LIMIT $3`,
          [query.search, query.after, query.limit + 1],
        );
        // The limit+1 probe decides whether another page exists without a count.
        const page = result.rows.slice(0, query.limit).map(user);
        const last = page[page.length - 1];
        return {
          users: page,
          nextAfter:
            result.rows.length > query.limit && last ? last.email : null,
        };
      },
    );
  }

  resources(token: string, targetUserId: string): Promise<AdminResources> {
    return this.identity.authorizedRead(
      token,
      { administrative: true },
      async (tx) => {
        await assertTargetExists(tx, targetUserId);
        // Deleted records are returned with their `deletedAt` so the operator can
        // tell them from the live ones; only live records still serve a feed.
        const asns = await tx.query<AsnRow>(
          `SELECT ${asnColumns} FROM user_asns
           WHERE user_id = $1
           ORDER BY as_number, id`,
          [targetUserId],
        );
        // Prefixes of a soft-deleted ASN record stay in the table but are not
        // part of the target's live resources, so they are joined out.
        const prefixes = await tx.query<PrefixRow>(
          `SELECT ${prefixColumns} FROM prefixes
           WHERE user_id = $1
             AND user_asn_id IN (
               SELECT id FROM user_asns WHERE user_id = $1 AND deleted_at IS NULL
             )
           ORDER BY user_asn_id, canonical_cidr, id`,
          [targetUserId],
        );
        // The target's own dictionaries, never the administrator's: an admin
        // annotation may only compose entries the target owns.
        const cities = await tx.query<CityRow>(
          `SELECT ${cityColumns} FROM cities
           WHERE user_id = $1
           ORDER BY name, id`,
          [targetUserId],
        );
        const zipcodes = await tx.query<ZipcodeRow>(
          `SELECT ${zipcodeColumns} FROM zipcodes
           WHERE user_id = $1
           ORDER BY code, id`,
          [targetUserId],
        );
        return {
          asns: asns.rows.map(asn),
          prefixes: prefixes.rows.map(prefix),
          cities: cities.rows.map(city),
          zipcodes: zipcodes.rows.map(zipcode),
        };
      },
    );
  }

  async setPrefixLocation(
    token: string,
    targetUserId: string,
    prefixId: string,
    input: Record<string, unknown>,
  ): Promise<AdminPrefixRecord> {
    // Parsing lives here, before any transaction opens, so every caller gets the
    // same shape/normalization guarantees as the owner-facing adapter.
    const location = parsePrefixLocationInput(input);
    // The administrative scope locks the target users row, which would answer
    // 401 for an id that does not exist. Resolving the target first, under the
    // same administrative authority, keeps an unknown or soft-deleted target a
    // 404; a target that disappears in between fails closed with that 401.
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    // The callback fills the before/after snapshot and the store inserts the
    // audit row afterwards, still inside this transaction.
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: "admin_prefix_location",
    };
    return this.identity.authorizedWrite(
      token,
      { targetUserId, administrative: true, audit },
      async (tx) => {
        // AD-7's order is users → dictionary lock (shared) → record → prefix,
        // and the revision bump below takes the record row: resolving the
        // owning record first keeps this write from deadlocking against an
        // owner annotation that locks the record first. A prefix never changes
        // record, so the id read here still names the row locked below.
        const owner = await tx.query<{ user_asn_id: string }>(
          `SELECT user_asn_id FROM prefixes WHERE user_id = $1 AND id = $2`,
          [targetUserId, prefixId],
        );
        const asnId = owner.rows[0]?.user_asn_id;
        if (!asnId) throw new CatalogFailure("not_found");
        // The dictionary lock, shared like the owner's save takes it, after the
        // users rows and before the record (`dictionary-lock.ts`): an apply in
        // flight finishes first, and one that starts now waits for this write.
        await tx.query(dictionaryLockShared);
        // The record must still be live, exactly as the owner path demands: a
        // prefix under a soft-deleted record is not an editable resource, and the
        // revision bump below would move a record no surface can publish. The
        // lock order is users → dictionary lock (shared) → record → prefix.
        const record = await tx.query(
          `SELECT 1 FROM user_asns
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
            FOR UPDATE`,
          [asnId, targetUserId],
        );
        if (!record.rows[0]) throw new CatalogFailure("not_found");
        // The prefix is resolved by (user_id = target, id) and pinned FOR UPDATE,
        // so a foreign or unknown id answers exactly like an unknown target and
        // no concurrent annotation interleaves with this one.
        const locked = await tx.query<PrefixRow>(
          `SELECT ${prefixColumns} FROM prefixes
           WHERE user_id = $1 AND id = $2 AND user_asn_id = $3
           FOR UPDATE`,
          [targetUserId, prefixId, asnId],
        );
        const before = locked.rows[0];
        if (!before) throw new CatalogFailure("not_found");
        // The dictionary is the target's, not the administrator's: an admin can
        // only compose the target's own private cities and zipcodes. Resolving
        // after the prefix keeps an unknown or foreign prefix a 404 even when
        // the submitted location is also foreign. The locked row's codes are
        // what may stay retired, under the owner's rule.
        await resolveLocation(tx, targetUserId, location, {
          countryCode: before.country_code,
          subdivisionCode: before.subdivision_code,
        });
        const result = await tx.query<PrefixRow>(
          `UPDATE prefixes
           SET country_code = $3, subdivision_code = $4, city_id = $5,
               zipcode_id = $6, updated_at = clock_timestamp()
           WHERE user_id = $1 AND id = $2
           RETURNING ${prefixColumns}`,
          [
            targetUserId,
            prefixId,
            location.countryCode,
            location.subdivisionCode,
            location.cityId,
            location.zipcodeId,
          ],
        );
        // The row was locked above, so it cannot vanish; the guard keeps an
        // unexpected empty result a 404 instead of a TypeError-driven 503.
        const after = result.rows[0];
        if (!after) throw new CatalogFailure("not_found");
        // The location is feed input, so the record's revision moves too: a
        // generation enqueued before this write compares it at its completion and
        // publishes nothing (AD-7).
        await tx.query(
          "UPDATE user_asns SET revision = revision + 1, input_revision = input_revision + 1 WHERE id = $1",
          [asnId],
        );
        // The row names the network and whether this write moved anything: an
        // unchanged repeat save is still audited, and the reader must not have to
        // diff the snapshots to learn that nothing changed.
        audit.metadata = {
          prefixId: after.id,
          cidr: after.cidr,
          changed:
            before.country_code !== after.country_code ||
            before.subdivision_code !== after.subdivision_code ||
            before.city_id !== after.city_id ||
            before.zipcode_id !== after.zipcode_id,
          before: {
            countryCode: before.country_code,
            subdivisionCode: before.subdivision_code,
            cityId: before.city_id,
            zipcodeId: before.zipcode_id,
          },
          after: {
            countryCode: after.country_code,
            subdivisionCode: after.subdivision_code,
            cityId: after.city_id,
            zipcodeId: after.zipcode_id,
          },
        };
        return prefix(after);
      },
    );
  }

  /**
   * Administrator disable (FR20/FR32). The target is resolved under the same
   * administrative authority first, so an unknown id is the surface's 404 rather
   * than the identity layer's 401, and a non-admin is refused before the target
   * is looked up at all. A soft-deleted target is a 404 here too: it is already
   * gone from the directory (5.3 owns deletion), and disabling it would only
   * rewrite a row no surface can reach. The mutation itself is the store's one
   * disable path — nothing about the feed, its pointer or its files is touched.
   */
  async disable(
    token: string,
    targetUserId: string,
    input: Record<string, unknown>,
  ): Promise<AccountDisableResult> {
    // Parsing lives here, before any transaction opens: a body that is not the
    // empty object is a client error and must not cost a database round trip.
    parseDisableRequest(input);
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    return this.identity.disableAccount(token, targetUserId);
  }

  /**
   * Administrator re-enable (FR20/FR32), the mirror of `disable`. The target is
   * resolved under the same administrative authority first, so an unknown or
   * soft-deleted id is the surface's shared 404 (nothing restores a soft-deleted
   * account) and a non-admin is refused before the target is looked up. The
   * restore itself is the store's guarded status write: nothing about the feed,
   * its pointer, its versions or its files is touched, so the version the
   * account had published is served again by the next public request.
   */
  async enable(
    token: string,
    targetUserId: string,
    input: Record<string, unknown>,
  ): Promise<AccountEnableResult> {
    // Parsing lives here, before any transaction opens: a body that is not the
    // empty object is a client error and must not cost a database round trip.
    parseEnableRequest(input);
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    return this.identity.enableAccount(token, targetUserId);
  }

  /**
   * Administrator soft delete (FR33). The target is resolved under the same
   * administrative authority first, so an unknown or already deleted id is the
   * surface's shared 404 rather than the identity layer's 401, and a non-admin is
   * refused before the target is looked up. The mutation itself is the store's
   * one guarded delete: `deleted_at`, an `auth_version` bump, every session
   * revoked and one `soft_delete` audit row, in a single transaction. The
   * pointer, every version row, every file, every `user_asns` row and every
   * annotation stay where they are until the clean-up of stale accounts
   * (`account-cleanup.ts`) erases the account, 30 days later.
   */
  async deleteAccount(
    token: string,
    targetUserId: string,
    input: Record<string, unknown>,
  ): Promise<AccountDeleteResult> {
    // Parsing lives here, before any transaction opens: a body that is not the
    // empty object is a client error and must not cost a database round trip.
    parseDeleteRequest(input);
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    try {
      return await this.identity.deleteAccount(token, targetUserId);
    } catch (error) {
      // The store's guarded update matched no row, which can only mean the target
      // was deleted between the check above and that transaction (another
      // operator's delete committed first). That is the same "already gone" the
      // check above answers, not a malformed request.
      if (error instanceof IdentityFailure && error.code === "invalid_request")
        throw new CatalogFailure("not_found");
      throw error;
    }
  }

  /**
   * Administrator delete of one of the target's ASN records (FR33). Only that
   * row's `deleted_at` moves: the record keeps its `public_id`, `revision`,
   * `status` and every prefix, version and annotation under it, and the same
   * number under another account keeps serving. The update is resolved by
   * `(user_id = target, id)` and guarded on `deleted_at IS NULL`, so a foreign
   * id, an unknown id and a repeat are one indistinguishable 404 with nothing
   * written; the administrative audit row is written by the store in the same
   * transaction.
   */
  async deleteAsn(
    token: string,
    targetUserId: string,
    asnId: string,
    input: Record<string, unknown>,
  ): Promise<AdminAsnDeleteResult> {
    parseDeleteRequest(input);
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: "soft_delete_asn",
    };
    return this.identity.authorizedWrite(
      token,
      { targetUserId, administrative: true, audit },
      async (tx) => {
        const row = (
          await tx.query<{ id: string; deletedAt: Date }>(
            `UPDATE user_asns
                SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
              WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
            RETURNING id, deleted_at AS "deletedAt"`,
            [targetUserId, asnId],
          )
        ).rows[0];
        if (!row) throw new CatalogFailure("not_found");
        // The audit names the record, never its content: an operator reading the
        // trail knows which row went dark without a second query.
        audit.metadata = { asnId: row.id };
        return {
          userId: targetUserId,
          asnId: row.id,
          deletedAt: row.deletedAt.toISOString(),
        };
      },
    );
  }

  /**
   * Administrator independent takedown of one record (FR20) and its lifting.
   * Both are one guarded update on `user_asns`: only `moderation_block`,
   * `revision` and `updated_at` move, so the pointer, every version, every file
   * and every annotation stay, and lifting the block serves exactly what the
   * pointer already held without choosing a version or regenerating anything.
   *
   * The `IS DISTINCT FROM` guard makes a repeat — blocking a blocked record or
   * lifting a block that is not there — a miss with nothing written and no
   * second audit row, answered as a client error. A soft-deleted record is a
   * miss for the same reason: it is already dark, and 5.3 owns deletion. The
   * record id is resolved by `(user_id = target, id)`, so a foreign id is the
   * same answer and one account's scope cannot reach another's record.
   *
   * The revision bump is the kill switch (AD-7): a generation accepted before
   * this commit compares a stale revision when it finishes and publishes
   * nothing, which is why neither direction needs a fence of its own.
   */
  async setAsnBlock(
    token: string,
    targetUserId: string,
    asnId: string,
    blocked: boolean,
    input: Record<string, unknown>,
  ): Promise<AdminAsnBlockResult> {
    // Parsing lives here, before any transaction opens: a body that is not the
    // empty object is a client error and must not cost a database round trip.
    parseAsnBlockRequest(input);
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertTargetExists(tx, targetUserId),
    );
    const audit: { action: string; metadata?: Record<string, unknown> } = {
      action: blocked ? "moderation_block" : "moderation_unblock",
    };
    return this.identity.authorizedWrite(
      token,
      { targetUserId, administrative: true, audit },
      async (tx) => {
        const row = (
          await tx.query<{ revision: number }>(
            `UPDATE user_asns
                SET moderation_block = $3,
                    revision = revision + 1,
                    updated_at = clock_timestamp()
              WHERE user_id = $1 AND id = $2
                AND deleted_at IS NULL
                AND moderation_block IS DISTINCT FROM $3
            RETURNING revision`,
            [targetUserId, asnId, blocked],
          )
        ).rows[0];
        // No row means the record is unknown, foreign, soft-deleted or already
        // in the requested state. All four are the same refusal with nothing
        // written — a silent no-op would look like a takedown that took effect.
        if (!row) throw new CatalogFailure("invalid_request");
        audit.metadata = { asnId };
        return {
          userId: targetUserId,
          asnId,
          blocked,
          revision: Number(row.revision),
        };
      },
    );
  }

  /**
   * Administrator MFA reset after identity verification (FR37). The target is
   * resolved by id only — a soft-deleted or disabled target is a legitimate
   * subject — while the reset itself is the store's atomic method: factors,
   * challenges, recovery codes, sessions, tokens and queued mail all clear, the
   * version advances, one audit row and one notice are written, or nothing is.
   */
  async resetMfa(
    token: string,
    targetUserId: string,
    input: Record<string, unknown>,
  ): Promise<void> {
    // Parsing lives here, before any transaction opens, so the audit row can
    // only ever carry a bounded, trimmed note.
    const detail = parseMfaResetInput(input);
    // Resolve the target under the same administrative authority first, so an
    // unknown id is a 404 rather than the identity layer's 401, and a non-admin
    // is refused before the target is looked up at all. Authority precedes
    // configuration: an unauthenticated caller must not learn that the mail keys
    // are missing.
    await this.identity.authorizedRead(token, { administrative: true }, (tx) =>
      assertAnyTargetExists(tx, targetUserId),
    );
    // Without mail keys the notice could not be queued, and a reset that the
    // target is never told about is not the promised behaviour: fail closed
    // before anything is written.
    if (!this.mail) throw new IdentityFailure("unavailable");
    const mail = this.mail();
    await this.identity.resetAccountMfa(
      token,
      targetUserId,
      detail,
      // IdentityTransaction is `Pick<PoolClient, "query">`, so the notifier
      // enqueues on the store's own transaction.
      async (tx, target) =>
        enqueueIdentityToken(tx, target, "mfa_reset_notice", mail),
    );
  }
}
