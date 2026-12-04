import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresAdmin } from "../../src/infra/db/admin";
import { PostgresFeedJobs } from "../../src/infra/db/feed-jobs";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { FeedJobFailure } from "../../src/modules/publication/domain/job";
import {
  feedNotFound,
  parseLegacyAsNumber,
} from "../../src/modules/publication/domain/feed";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import { catalogHandlers, prefixHandlers } from "../../src/server/catalog/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://disable.example";
const api = `${origin}/api/admin`;
const asnPath = `${origin}/api/manage/asns`;

// Two distinct payloads: a crossed pointer or a leaked file is visible as the
// wrong bytes, not merely as an unexpected status.
const csvA =
  "203.0.113.0/24,US,US-CA,San Francisco,94107\n198.51.100.0/24,US,US-NY,New York,10001\n";
const csvB = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\n";

const get = (token: string, url: string) =>
  new Request(url, { headers: { cookie: `geofeed_pg_session=${token}` } });

const postJson = (url: string, body: unknown, token: string) =>
  new Request(url, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      cookie: `geofeed_pg_session=${token}`,
    },
    body: JSON.stringify(body),
  });

// Every denial is asserted at the handler level: 401, no-store and no leaked
// detail, so no business row can have been created by the refused call.
async function expectUnauthenticated(response: Response): Promise<void> {
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).code, "unauthenticated");
}

// Story 5.1: disabling an account is an administrator action whose effect is
// immediate on both public address shapes, total for the account's private
// surfaces, and free of any deletion. The suite walks the whole I/O matrix of
// `plan-5-1-disable-takedown.md` against one real schema.
test(
  "PostgreSQL administrator disable and public takedown",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const dataDir = await mkdtemp(join(tmpdir(), "geofeed-disable-data-"));
    const storage = await mkdtemp(join(tmpdir(), "geofeed-disable-storage-"));
    const previousDataDir = process.env.DATA_DIR;
    // The legacy reader resolves its root from DATA_DIR on every call, so a
    // private temporary tree is enough to exercise the digit path.
    process.env.DATA_DIR = dataDir;
    let pool: Pool | undefined;
    let name: string | undefined;
    try {
      assert.match(
        (await admin.query("SELECT current_database() AS db")).rows[0].db,
        /^geofeed_test_/,
      );
      t.diagnostic(
        `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
      );
      name = await testSchema(admin, "admin_disable_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const adminGateway = new PostgresAdmin(store);
      const adminApi = adminHandlers(() => ({ admin: adminGateway, origin }));
      const asns = new PostgresUserAsns(store);
      const asnApi = catalogHandlers(() => ({ asns, origin }));
      const prefixes = new PostgresPrefixes(store);
      const prefixApi = prefixHandlers(() => ({ prefixes, origin }));
      const jobs = new PostgresFeedJobs(store);
      const files = new FileFeedStore(storage);
      const publication = new PostgresPublication(pool);
      const feeds = publicationHandlers(() => ({ feeds: publication, files }));
      const { user, record, full } = catalogRows(admin, store);

      // Seeds the rows 3.2/3.3 write: an immutable file, the version row and the
      // pointer that makes it current.
      async function publish(userAsnId: string, csv: string): Promise<string> {
        const bytes = Buffer.from(csv, "utf8");
        const version = (
          await admin.query(
            "SELECT coalesce(max(version),0)+1 AS next FROM feed_versions WHERE user_asn_id=$1",
            [userAsnId],
          )
        ).rows[0].next as number;
        const id = (
          await admin.query(
            `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count)
             VALUES ($1,$2,'successful',$3,$4,$5) RETURNING id`,
            [
              userAsnId,
              version,
              createHash("sha256").update(bytes).digest("hex"),
              bytes.byteLength,
              csv.split("\n").filter(Boolean).length,
            ],
          )
        ).rows[0].id as string;
        await mkdir(join(storage, id));
        await writeFile(join(storage, id, "geofeed.csv"), bytes);
        await admin.query(
          `INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)
           ON CONFLICT (user_asn_id) DO UPDATE SET version_id = excluded.version_id, updated_at = now()`,
          [userAsnId, id],
        );
        return id;
      }

      async function legacyFile(asNumber: number, csv: string): Promise<void> {
        const directory = join(dataDir, "geofeed", String(asNumber));
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "geofeed.csv"), csv);
      }

      // The fixed mapping a migration writes (FR22): the digit address of one AS
      // number names one record for good, so it follows that record — including
      // every takedown — and never the number or the file.
      async function mapNumber(
        asNumber: number,
        userAsnId: string,
      ): Promise<void> {
        const run = (
          await admin.query(
            `INSERT INTO migration_runs (source_sha256, state, counts, finished_at)
             VALUES (repeat('0', 64), 'succeeded', '{}'::jsonb, clock_timestamp())
             RETURNING id`,
          )
        ).rows[0].id as string;
        await admin.query(
          `INSERT INTO legacy_feed_aliases (as_number, user_asn_id, run_id)
           VALUES ($1, $2, $3)`,
          [asNumber, userAsnId, run],
        );
      }

      // The digit address always goes through the reader; the gate is the real
      // store, so the test proves the wiring rather than a stub.
      const legacy = (asnumber: string) =>
        legacyGeofeedResponse(
          asnumber,
          (asNumber) => publication.legacyAddress(asNumber),
          (versionId) => files.readFeedVersion(versionId),
        );

      const post = (
        userId: string,
        options: {
          token?: string;
          /** `null` omits the header; a string sends it verbatim. */
          origin?: string | null;
          body?: string;
          contentType?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          "content-type": options.contentType ?? "application/json",
        };
        const requestOrigin =
          options.origin === undefined ? origin : options.origin;
        if (requestOrigin !== null) headers.origin = requestOrigin;
        if (options.token)
          headers.cookie = `geofeed_pg_session=${options.token}`;
        return new Request(`${api}/users/${userId}/disable`, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        });
      };
      const disable = (userId: string, options?: Parameters<typeof post>[1]) =>
        adminApi.disable(post(userId, options), userId);

      const userRow = async (id: string) =>
        (
          await admin.query(
            `SELECT status, role, deleted_at, auth_version, updated_at
               FROM users WHERE id=$1`,
            [id],
          )
        ).rows[0] as {
          status: string;
          role: string;
          deleted_at: Date | null;
          auth_version: number;
          updated_at: Date;
        };
      const audits = async (target: string) =>
        (
          await admin.query(
            `SELECT actor_user_id, target_user_id, action, metadata, created_at
               FROM identity_audit_events WHERE target_user_id=$1 ORDER BY created_at`,
            [target],
          )
        ).rows;
      const auditCount = async () =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM identity_audit_events",
            )
          ).rows[0].n,
        );
      const liveSessions = async (id: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL",
              [id],
            )
          ).rows[0].n,
        );
      const pointerOf = async (asnId: string) =>
        (
          await admin.query(
            "SELECT version_id FROM feed_pointers WHERE user_asn_id=$1",
            [asnId],
          )
        ).rows[0]?.version_id ?? null;
      const prefixOf = async (prefixId: string) =>
        (
          await admin.query(
            "SELECT country_code, subdivision_code, city_id, zipcode_id FROM prefixes WHERE id=$1",
            [prefixId],
          )
        ).rows[0];
      const versionCount = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      const adminAccount = async () => {
        const id = await user();
        await admin.query(
          "UPDATE users SET role='platform_admin' WHERE id=$1",
          [id],
        );
        return id;
      };

      // One country is enough for the annotation row: the gate under test is the
      // session, not the dictionary.
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States') ON CONFLICT (code) DO NOTHING",
      );

      await t.test(
        "an administrator's disable takes both public paths down on the next request",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const ownerSession = await full(owner);
          const owned = await record(owner, 65100);
          const versionId = await publish(owned.id, csvA);
          const prefixId = (
            await admin.query(
              `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
               VALUES ($1,$2,'203.0.113.0/24','US') RETURNING id`,
              [owner, owned.id],
            )
          ).rows[0].id as string;
          // The digit address serves a migrated record's version, so each number
          // here is aliased the way an import would leave it; the SQLite-era file
          // beside it is never read.
          await legacyFile(65100, csvA);
          await mapNumber(65100, owned.id);
          // A second account proves the takedown does not reach across accounts.
          const other = await user();
          const otherRecord = await record(other, 65101);
          await publish(otherRecord.id, csvB);
          await legacyFile(65101, csvB);
          await mapNumber(65101, otherRecord.id);

          assert.equal((await feeds.read(owned.publicId)).status, 200);
          assert.equal((await legacy("65100")).status, 200);
          const before = {
            pointer: await pointerOf(owned.id),
            versions: await versionCount(owned.id),
            prefix: await prefixOf(prefixId),
          };
          assert.equal(before.pointer, versionId);

          const response = await disable(owner, {
            token: adminSession,
          });
          assert.equal(response.status, 200);
          noStore(response);
          const body = await response.json();
          assert.equal(body.code, 0);
          assert.equal(body.data.userId, owner);
          assert.equal(body.data.status, "disabled");
          assert.equal(body.data.authVersion, 2);
          assert.ok(body.data.revokedSessions >= 1);

          // The very next request on either shape is a miss. The `f_` body is
          // byte-identical to an unknown id; the digit address answers its own
          // frozen 404 body.
          const link = await feeds.read(owned.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          const alias = await legacy("65100");
          assert.equal(alias.status, 404);
          assert.deepEqual(await alias.json(), {
            message: "CSV file not found, please build the geofeed first",
          });

          // Nothing was deleted, moved or republished: pointer, version rows,
          // file bytes, annotation and the SQLite-era file are all where they were.
          assert.equal(await pointerOf(owned.id), before.pointer);
          assert.equal(await versionCount(owned.id), before.versions);
          assert.equal(
            (
              await readFile(join(storage, versionId, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          assert.deepEqual(await prefixOf(prefixId), before.prefix);
          assert.equal(
            (
              await readFile(join(dataDir, "geofeed", "65100", "geofeed.csv"))
            ).toString(),
            csvA,
          );

          // The account next door is untouched on both shapes.
          assert.equal((await feeds.read(otherRecord.publicId)).status, 200);
          assert.equal((await legacy("65101")).status, 200);
          // Only the account row moved: auth_version advanced, status disabled,
          // nothing soft-deleted, and every session is revoked rather than removed.
          const row = await userRow(owner);
          assert.equal(row.status, "disabled");
          assert.equal(row.auth_version, 2);
          assert.equal(row.deleted_at, null);
          assert.equal(await liveSessions(owner), 0);
          assert.equal(await store.currentSession(ownerSession), null);
        },
      );

      await t.test(
        "the audit row names the actor, the target, disable and the time",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const target = await user();
          const before = await auditCount();
          const response = await disable(target, { token: adminSession });
          assert.equal(response.status, 200);
          assert.equal(await auditCount(), before + 1);
          const rows = await audits(target);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].actor_user_id, adminId);
          assert.equal(rows[0].target_user_id, target);
          assert.equal(rows[0].action, "disable");
          assert.equal(rows[0].metadata, null);
          assert.ok(rows[0].created_at instanceof Date);
          // Database time, not process time: the audit row and the account row
          // are written by the same transaction.
          const drift = Math.abs(
            rows[0].created_at.getTime() -
              (await userRow(target)).updated_at.getTime(),
          );
          assert.ok(drift < 60_000, `audit and update differ by ${drift}ms`);
        },
      );

      await t.test(
        "old sessions answer 401 and change nothing on every private surface",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const ownerSession = await full(owner);
          const owned = await record(owner, 65110);
          const prefix = (
            await admin.query(
              `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
               VALUES ($1,$2,'198.51.100.0/24','US') RETURNING id`,
              [owner, owned.id],
            )
          ).rows[0].id as string;
          assert.equal(
            (await asnApi.list(get(ownerSession, asnPath))).status,
            200,
          );

          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );

          // Private reads and writes: the identity layer refuses before the
          // adapter callback runs, so no business row exists afterwards.
          await expectUnauthenticated(
            await asnApi.list(get(ownerSession, asnPath)),
          );
          await expectUnauthenticated(
            await asnApi.add(
              postJson(asnPath, { asNumber: 65111 }, ownerSession),
            ),
          );
          await expectUnauthenticated(
            await prefixApi.list(
              get(ownerSession, `${asnPath}/${owned.id}/prefixes`),
              owned.id,
            ),
          );
          // An annotation write is a private write too: 401 before the row is
          // locked, so the stored location cannot move.
          await expectUnauthenticated(
            await prefixApi.setLocation(
              new Request(
                `${asnPath}/${owned.id}/prefixes/${prefix}/location`,
                {
                  method: "PUT",
                  headers: {
                    origin,
                    "content-type": "application/json",
                    cookie: `geofeed_pg_session=${ownerSession}`,
                  },
                  body: JSON.stringify({ countryCode: "US" }),
                },
              ),
              owned.id,
              prefix,
            ),
          );

          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM user_asns WHERE user_id=$1",
                  [owner],
                )
              ).rows[0].n,
            ),
            1,
          );
          assert.deepEqual(await prefixOf(prefix), {
            country_code: "US",
            subdivision_code: null,
            city_id: null,
            zipcode_id: null,
          });
        },
      );

      await t.test(
        "a disabled owner cannot enqueue a generation: no job row and no version",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const ownerSession = await full(owner);
          const owned = await record(owner, 65120);
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );

          await assert.rejects(
            jobs.enqueue(ownerSession, owned.id, randomUUID()),
            (error: unknown) =>
              error instanceof IdentityFailure &&
              error.code === "unauthenticated",
          );
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1",
                  [owned.id],
                )
              ).rows[0].n,
            ),
            0,
          );
          assert.equal(await versionCount(owned.id), 0);
          // A live account can still click: the refusal above was the disable,
          // not a broken record or a broken harness.
          const live = await user();
          const liveSession = await full(live);
          const liveRecord = await record(live, 65121);
          const queued = await jobs.enqueue(
            liveSession,
            liveRecord.id,
            randomUUID(),
          );
          assert.equal(queued.job.userAsnId, liveRecord.id);
          // The disabled record is not a job anyone else can create either: the
          // record-level authority refuses it from outside as a plain 404.
          await assert.rejects(
            jobs.enqueue(liveSession, owned.id, randomUUID()),
            (error: unknown) =>
              error instanceof FeedJobFailure && error.code === "not_found",
          );
        },
      );

      await t.test(
        "a number with no migration alias is the legacy 404, file or not",
        async () => {
          // Domain rules first: only a value the column could hold is managed.
          for (const [value, expected] of [
            ["64500", 64500],
            ["064500", 64500],
            ["64496", 64496],
            ["0", null],
            ["4294967296", null],
            ["99999999999999999999", null],
            ["abc", null],
            ["", null],
          ] as const)
            assert.equal(parseLegacyAsNumber(value), expected, value);

          // Nothing in PostgreSQL carries 65199. The SQLite-era file on disk is
          // not served any more (retired 2026-11-21): the reader's frozen 404.
          await legacyFile(65199, csvB);
          for (const asnumber of ["65199", "65198"]) {
            const miss = await legacy(asnumber);
            assert.equal(miss.status, 404, asnumber);
            assert.deepEqual(await miss.json(), {
              message: "CSV file not found, please build the geofeed first",
            });
            assert.equal(miss.headers.get("cache-control"), "no-store", asnumber);
          }

          // A number PostgreSQL does manage is gated even before it publishes:
          // the rule is "at least one active, undeleted owner of an undeleted,
          // unblocked record", not "has a pointer". Without an alias the digit
          // address is the same 404 on either side of the disable.
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          await record(owner, 65150);
          await legacyFile(65150, csvA);
          assert.equal((await legacy("65150")).status, 404);
          assert.deepEqual(await publication.legacyAddress(65150), {
            kind: "file",
          });
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          assert.equal((await legacy("65150")).status, 404);
          assert.deepEqual(await publication.legacyAddress(65150), {
            kind: "hidden",
          });
          assert.deepEqual(await publication.legacyAddress(65199), {
            kind: "unknown",
          });
        },
      );

      await t.test(
        "an aliased number follows the disabled record, not the file",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const siblingOwner = await user();
          const migrated = await record(owner, 65160);
          const sibling = await record(siblingOwner, 65160);
          const version = await publish(migrated.id, csvA);
          await publish(sibling.id, csvB);
          // The file the old app left behind holds the other account's bytes, so
          // serving it instead of the record would be visible as the wrong body.
          await legacyFile(65160, csvB);
          await mapNumber(65160, migrated.id);

          // The alias decides: the migrated record's version, not the file.
          assert.equal(await (await legacy("65160")).text(), csvA);
          assert.deepEqual(await publication.legacyAddress(65160), {
            kind: "version",
            versionId: version,
            byteSize: Buffer.byteLength(csvA),
          });

          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );

          // Disabled: the frozen legacy 404, even though the number still has an
          // active record under another account — which the per-number rule alone
          // would keep serving — and the file is still on disk.
          const dark = await legacy("65160");
          assert.equal(dark.status, 404);
          assert.deepEqual(await dark.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal(dark.headers.get("cache-control"), "no-store");
          // The sibling keeps its own link and its own bytes; nothing was
          // republished, and the migrated record kept its pointer.
          assert.equal((await feeds.read(sibling.publicId)).status, 200);
          assert.equal(await pointerOf(migrated.id), version);
        },
      );

      await t.test(
        "unknown, malformed and soft-deleted targets never write",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const before = await auditCount();

          const first = await disable(randomUUID(), {
            token: adminSession,
          });
          const second = await disable(randomUUID(), {
            token: adminSession,
          });
          assert.equal(first.status, 404);
          assert.equal(second.status, 404);
          noStore(first);
          const bodies = [await first.text(), await second.text()];
          assert.equal(bodies[0], bodies[1]);
          assert.equal(JSON.parse(bodies[0]).code, "not_found");
          assert.match(bodies[0], /not available/);

          // A malformed path id is a 400 after the cookie check, and an anonymous
          // caller with the same id is a 401 — never a shape oracle.
          assert.equal(
            (await disable("not-a-uuid", { token: adminSession })).status,
            400,
          );
          assert.equal((await disable("not-a-uuid")).status, 401);

          // A soft-deleted target is gone from the directory and is not
          // disableable here; deletion and its restore belong to 5.3.
          const deleted = await user();
          await full(deleted);
          await admin.query(
            "UPDATE users SET deleted_at = clock_timestamp() WHERE id=$1",
            [deleted],
          );
          const gone = await disable(deleted, { token: adminSession });
          assert.equal(gone.status, 404);
          assert.equal((await userRow(deleted)).auth_version, 1);
          assert.equal(await liveSessions(deleted), 1);

          assert.equal(await auditCount(), before);
        },
      );

      await t.test(
        "non-admins, limited sessions and revoked roles never write",
        async () => {
          const target = await user();
          const targetSession = await full(target);
          const before = await auditCount();
          const expectBlocked = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await userRow(target)).auth_version, 1);
            assert.equal((await userRow(target)).status, "active");
            assert.ok(await store.currentSession(targetSession));
            assert.equal(await auditCount(), before);
          };

          // An ordinary full session is not an administrator session.
          await expectBlocked(
            await disable(target, { token: targetSession }),
            403,
          );
          // A restricted administrator session is not a full one.
          const limitedAdmin = await adminAccount();
          const limited = await store.issueSession(
            limitedAdmin,
            "password_verified",
            fixture,
          );
          await expectBlocked(
            await disable(target, { token: limited.token }),
            403,
          );
          // A revoked role denies the very next call, and comes back with it.
          const revokedAdmin = await adminAccount();
          const revokedSession = await full(revokedAdmin);
          await admin.query("UPDATE users SET role='user' WHERE id=$1", [
            revokedAdmin,
          ]);
          await expectBlocked(
            await disable(target, { token: revokedSession }),
            403,
          );
          await admin.query(
            "UPDATE users SET role='platform_admin' WHERE id=$1",
            [revokedAdmin],
          );
          assert.equal(
            (await disable(target, { token: revokedSession })).status,
            200,
          );
        },
      );

      await t.test(
        "an operator may not disable their own account",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const before = await auditCount();
          const response = await disable(adminId, {
            token: adminSession,
          });
          assert.equal(response.status, 403);
          noStore(response);
          assert.equal((await response.json()).code, "forbidden");
          assert.equal((await userRow(adminId)).auth_version, 1);
          assert.equal((await userRow(adminId)).status, "active");
          assert.ok(await store.currentSession(adminSession));
          assert.equal(await liveSessions(adminId), 1);
          assert.equal(await auditCount(), before);
        },
      );

      await t.test(
        "request abuse is rejected before anything is written",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const target = await user();
          const before = await auditCount();
          const expectClean = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await userRow(target)).auth_version, 1);
            assert.equal((await userRow(target)).status, "active");
            assert.ok(await store.currentSession(adminSession));
            assert.equal(await auditCount(), before);
          };

          // A wrong Origin is refused before the cookie, so a cross-site and an
          // anonymous foreign write are both 403 rather than 401.
          for (const wrong of [
            null,
            "",
            "https://evil.example",
            `${origin}.evil`,
          ])
            await expectClean(
              await disable(target, {
                token: adminSession,
                origin: wrong,
              }),
              403,
            );
          await expectClean(await disable(target, { origin: "" }), 403);
          // Cookie presence precedes the body, so an anonymous caller learns
          // nothing about the payload.
          await expectClean(await disable(target), 401);
          // The body must be JSON, an object, empty, and within 8 KiB.
          await expectClean(
            await disable(target, {
              token: adminSession,
              contentType: "text/plain",
            }),
            400,
          );
          await expectClean(
            await disable(target, {
              token: adminSession,
              body: "{not json",
            }),
            400,
          );
          await expectClean(
            await disable(target, { token: adminSession, body: "" }),
            400,
          );
          for (const body of [
            '{"userId":"x"}',
            '{"status":"disabled"}',
            "[]",
            "null",
          ])
            await expectClean(
              await disable(target, { token: adminSession, body }),
              400,
            );
          await expectClean(
            await disable(target, {
              token: adminSession,
              body: JSON.stringify({ pad: "x".repeat(9000) }),
            }),
            413,
          );
          // The identical request with an exact Origin and the empty object
          // lands, which proves the rejections above were the gates.
          assert.equal(
            (await disable(target, { token: adminSession })).status,
            200,
          );
        },
      );
    } finally {
      await pool?.end();
      await admin.query("ROLLBACK");
      if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
      admin.release();
      await root.end();
      if (previousDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDir;
      await rm(dataDir, { recursive: true, force: true });
      await rm(storage, { recursive: true, force: true });
    }
  },
);
