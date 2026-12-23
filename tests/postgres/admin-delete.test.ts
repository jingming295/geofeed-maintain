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
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { feedNotFound } from "../../src/modules/publication/domain/feed";
import { deletedAsnConflictMessage } from "../../src/modules/catalog/messages";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import { catalogHandlers } from "../../src/server/catalog/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://delete.example";
const api = `${origin}/api/admin`;
const asnPath = `${origin}/api/manage/asns`;

// Two distinct payloads: a crossed pointer or a leaked file is visible as the
// wrong bytes, not merely as an unexpected status.
const csvA =
  "203.0.113.0/24,US,US-CA,San Francisco,94107\n198.51.100.0/24,US,US-NY,New York,10001\n";
const csvB = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\n";

const get = (token: string, url: string) =>
  new Request(url, { headers: { cookie: `geofeed_pg_session=${token}` } });

// Every denial is asserted at the handler level: status, no-store and no leaked
// detail, so no business row can have been written by the refused call.
async function expectUnauthenticated(response: Response): Promise<void> {
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).code, "unauthenticated");
}

// Story 5.3 (FR33): deleting an account or one of its ASN records is a soft
// delete. This suite walks the whole I/O matrix of `plan-5-3-soft-delete.md`
// against one real schema: both public address shapes, the owner's list, the
// administrator's view, the audit trail, a repeat, a foreign record, the
// recoverable conflict and request abuse.
test(
  "PostgreSQL administrator soft delete of an account and of one ASN record",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const dataDir = await mkdtemp(join(tmpdir(), "geofeed-delete-data-"));
    const storage = await mkdtemp(join(tmpdir(), "geofeed-delete-storage-"));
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
      name = await testSchema(admin, "admin_delete_run");
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: name }),
      );
      pool.on("error", () => {});
      pool.on("connect", (client) => client.on("error", () => {}));

      const store = new PostgresIdentityStore(pool);
      const adminGateway = new PostgresAdmin(store);
      const adminApi = adminHandlers(() => ({ admin: adminGateway, origin }));
      const asns = new PostgresUserAsns(store);
      const ownerApi = catalogHandlers(() => ({ asns, origin }));
      const files = new FileFeedStore(storage);
      const publication = new PostgresPublication(pool);
      const feeds = publicationHandlers(() => ({ feeds: publication, files }));
      const { record, full } = catalogRows(admin, store);

      // A verified, active account whose email is known, so the directory can be
      // searched for it after a delete.
      async function account(role: "user" | "platform_admin" = "user") {
        const email = `${randomUUID()}@example.test`;
        const id = (
          await admin.query(
            `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
             VALUES ($1,'test-only','argon2id','active',$2,$3,'email') RETURNING id`,
            [email, role, new Date()],
          )
        ).rows[0].id as string;
        return { id, email };
      }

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
      // number names one record for good, so it follows that record — including a
      // soft delete — and never the number or the file.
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

      async function prefixOf(
        userId: string,
        asnId: string,
        cidr: string,
      ): Promise<string> {
        return (
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,$3::cidr,'US') RETURNING id`,
            [userId, asnId, cidr],
          )
        ).rows[0].id as string;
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
        path: string,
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
        return new Request(path, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        });
      };
      const putLocation = (
        userId: string,
        prefixId: string,
        body: unknown,
        options: { token?: string } = {},
      ) =>
        adminApi.setLocation(
          new Request(`${api}/users/${userId}/prefixes/${prefixId}/location`, {
            method: "PUT",
            headers: {
              origin,
              "content-type": "application/json",
              cookie: `geofeed_pg_session=${options.token ?? ""}`,
            },
            body: JSON.stringify(body),
          }),
          userId,
          prefixId,
        );
      const deleteAccount = (
        userId: string,
        options?: Parameters<typeof post>[1],
      ) =>
        adminApi.deleteAccount(
          post(`${api}/users/${userId}/delete`, options),
          userId,
        );
      const deleteAsn = (
        userId: string,
        asnId: string,
        options?: Parameters<typeof post>[1],
      ) =>
        adminApi.deleteAsn(
          post(`${api}/users/${userId}/asns/${asnId}/delete`, options),
          userId,
          asnId,
        );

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
      const asnRow = async (id: string) =>
        (
          await admin.query(
            `SELECT as_number, public_id, revision, status, deleted_at, updated_at
               FROM user_asns WHERE id=$1`,
            [id],
          )
        ).rows[0];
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
      const versionCount = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_versions WHERE user_asn_id=$1",
              [asnId],
            )
          ).rows[0].n,
        );
      const prefixRow = async (prefixId: string) =>
        (
          await admin.query(
            `SELECT country_code, subdivision_code, city_id, zipcode_id
               FROM prefixes WHERE id=$1`,
            [prefixId],
          )
        ).rows[0];
      const directory = async (email: string) => {
        const response = await adminApi.users(
          get(
            adminApiToken,
            `${api}/users?search=${encodeURIComponent(email)}`,
          ),
        );
        assert.equal(response.status, 200);
        noStore(response);
        return (await response.json()).data.users as { id: string }[];
      };

      // One administrator session serves the whole suite; any test that needs a
      // fresh one issues its own.
      const adminAccount = await account("platform_admin");
      const adminApiToken = await full(adminAccount.id);

      // One country is enough for the prefix rows: the gate under test is the
      // record, not the dictionary.
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States') ON CONFLICT (code) DO NOTHING",
      );

      await t.test(
        "deleting an account takes both public paths down and keeps every row",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65200);
          const versionId = await publish(owned.id, csvA);
          const prefixId = await prefixOf(owner.id, owned.id, "203.0.113.0/24");
          // The digit address serves a migrated record's version, so both numbers
          // are aliased the way an import leaves them; the files beside them are
          // never read.
          await legacyFile(65200, csvA);
          await mapNumber(65200, owned.id);
          // A second account on a different number proves the delete does not
          // reach across accounts.
          const other = await account();
          const otherRecord = await record(other.id, 65201);
          await publish(otherRecord.id, csvB);
          await legacyFile(65201, csvB);
          await mapNumber(65201, otherRecord.id);

          assert.equal((await feeds.read(owned.publicId)).status, 200);
          assert.equal((await legacy("65200")).status, 200);
          const before = {
            pointer: await pointerOf(owned.id),
            versions: await versionCount(owned.id),
            prefix: await prefixRow(prefixId),
          };
          assert.equal(before.pointer, versionId);

          const response = await deleteAccount(owner.id, {
            token: adminApiToken,
          });
          assert.equal(response.status, 200);
          noStore(response);
          const body = await response.json();
          assert.equal(body.code, 0);
          assert.equal(
            body.message,
            "Account deleted. Its public links and AS number addresses no longer work, and every session was signed out. After 30 days the account and everything in it is erased; it cannot be restored.",
          );
          assert.equal(body.data.userId, owner.id);
          assert.equal(body.data.authVersion, 2);

          // The very next request on either shape is a miss. The `f_` body is
          // byte-identical to an unknown id; the digit address answers its own
          // frozen 404 body.
          const link = await feeds.read(owned.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          const alias = await legacy("65200");
          assert.equal(alias.status, 404);
          assert.deepEqual(await alias.json(), {
            message: "CSV file not found, please build the geofeed first",
          });

          // Nothing was deleted, moved or republished: the pointer, every version
          // row, the file bytes, the annotation and the record row are unchanged,
          // and the account kept its status.
          assert.equal(await pointerOf(owned.id), before.pointer);
          assert.equal(await versionCount(owned.id), before.versions);
          assert.equal(
            (
              await readFile(join(storage, versionId, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          assert.deepEqual(await prefixRow(prefixId), before.prefix);
          const recordRow = await asnRow(owned.id);
          assert.equal(recordRow.deleted_at, null);
          assert.equal(Number(recordRow.revision), 1);
          assert.equal(recordRow.status, "active");
          assert.equal(recordRow.public_id, owned.publicId);

          // The account next door is untouched on both shapes.
          assert.equal((await feeds.read(otherRecord.publicId)).status, 200);
          assert.equal((await legacy("65201")).status, 200);

          // Only the account row moved: `deleted_at` set, version bumped, status
          // and role kept, every session revoked rather than removed.
          const row = await userRow(owner.id);
          assert.ok(row.deleted_at instanceof Date);
          assert.equal(row.status, "active");
          assert.equal(row.role, "user");
          assert.equal(row.auth_version, 2);
          assert.equal(await liveSessions(owner.id), 0);
          assert.equal(await store.currentSession(ownerToken), null);
          await expectUnauthenticated(
            await ownerApi.list(get(ownerToken, asnPath)),
          );

          // The directory hides the deleted account, which is the only trace of it
          // left on this surface.
          assert.deepEqual(await directory(owner.email), []);
        },
      );

      await t.test(
        "deleting one ASN record takes only that record down",
        async () => {
          const owner = await account();
          const other = await account();
          // The same AS number under two accounts: each has its own record, its
          // own link and its own published bytes.
          const mine = await record(owner.id, 65210);
          const kept = await record(owner.id, 65211);
          const theirs = await record(other.id, 65210);
          const myVersion = await publish(mine.id, csvA);
          const keptVersion = await publish(kept.id, csvB);
          await publish(theirs.id, csvA);
          const myPrefix = await prefixOf(owner.id, mine.id, "203.0.113.0/24");
          const keptPrefix = await prefixOf(
            owner.id,
            kept.id,
            "198.51.100.0/24",
          );
          await legacyFile(65210, csvB);
          // The import aliased the number to the other account's record, so the
          // digit address follows that record and serves its version (csvA),
          // never the file (csvB).
          await mapNumber(65210, theirs.id);

          assert.equal((await feeds.read(mine.publicId)).status, 200);
          assert.equal(await (await legacy("65210")).text(), csvA);

          const response = await deleteAsn(owner.id, mine.id, {
            token: adminApiToken,
          });
          assert.equal(response.status, 200);
          noStore(response);
          const body = await response.json();
          assert.equal(body.code, 0);
          assert.equal(body.data.userId, owner.id);
          assert.equal(body.data.asnId, mine.id);
          assert.equal(typeof body.data.deletedAt, "string");

          // That link is a miss, byte-identical to an unknown id; the same number
          // under the other account and the owner's other record keep serving, on
          // both shapes.
          const link = await feeds.read(mine.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          assert.equal((await feeds.read(theirs.publicId)).status, 200);
          assert.equal((await feeds.read(kept.publicId)).status, 200);
          assert.equal((await legacy("65210")).status, 200);

          // Only that row is marked: its id, revision, status and public id stay,
          // and its prefix, version row, pointer and file are untouched.
          const row = await asnRow(mine.id);
          assert.ok(row.deleted_at instanceof Date);
          assert.equal(Number(row.revision), 1);
          assert.equal(row.status, "active");
          assert.equal(row.public_id, mine.publicId);
          assert.equal(await pointerOf(mine.id), myVersion);
          assert.equal(await versionCount(mine.id), 1);
          assert.equal(
            (
              await readFile(join(storage, myVersion, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          // A prefix under the deleted record is no longer an editable resource:
          // the administrative annotation refuses it exactly like the owner path,
          // so the deleted record's revision cannot move either.
          const annotate = await putLocation(
            owner.id,
            myPrefix,
            {},
            {
              token: adminApiToken,
            },
          );
          assert.equal(annotate.status, 404);
          noStore(annotate);
          assert.equal((await annotate.json()).code, "not_found");
          assert.equal(Number((await asnRow(mine.id)).revision), 1);
          assert.deepEqual(await prefixRow(myPrefix), {
            country_code: "US",
            subdivision_code: null,
            city_id: null,
            zipcode_id: null,
          });
          // Neither the owner's other record nor the other account's row moved.
          assert.equal((await asnRow(kept.id)).deleted_at, null);
          assert.equal(await pointerOf(kept.id), keptVersion);
          assert.equal((await asnRow(theirs.id)).deleted_at, null);
          assert.deepEqual(await prefixRow(keptPrefix), {
            country_code: "US",
            subdivision_code: null,
            city_id: null,
            zipcode_id: null,
          });

          // A number aliased to the deleted record goes dark on the digit shape
          // too, while the number aliased to another account's record keeps
          // serving.
          const solo = await record(owner.id, 65212);
          await publish(solo.id, csvB);
          await legacyFile(65212, csvA);
          await mapNumber(65212, solo.id);
          assert.equal(await (await legacy("65212")).text(), csvB);
          assert.equal(
            (await deleteAsn(owner.id, solo.id, { token: adminApiToken }))
              .status,
            200,
          );
          const soloAlias = await legacy("65212");
          assert.equal(soloAlias.status, 404);
          assert.deepEqual(await soloAlias.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal((await legacy("65210")).status, 200);

          // The owner's own list drops the deleted record; the other account still
          // lists the same number.
          const ownerToken = await full(owner.id);
          const listed = await ownerApi.list(get(ownerToken, asnPath));
          assert.equal(listed.status, 200);
          assert.deepEqual(
            ((await listed.json()).data.asns as { asNumber: number }[]).map(
              (row) => row.asNumber,
            ),
            [65211],
          );
          const otherListed = await ownerApi.list(
            get(await full(other.id), asnPath),
          );
          assert.deepEqual(
            (
              (await otherListed.json()).data.asns as {
                asNumber: number;
              }[]
            ).map((row) => row.asNumber),
            [65210],
          );

          // The administrator sees the deleted record marked as such, and the
          // prefixes under it are joined out of the live resources.
          const resources = await adminApi.resources(
            get(adminApiToken, `${api}/users/${owner.id}/resources`),
            owner.id,
          );
          assert.equal(resources.status, 200);
          const data = (await resources.json()).data as {
            asns: { id: string; deletedAt: string | null }[];
            prefixes: { id: string; userAsnId: string }[];
          };
          assert.deepEqual(
            data.asns.map((row) => row.id),
            [mine.id, kept.id, solo.id],
          );
          assert.equal(typeof data.asns[0].deletedAt, "string");
          assert.equal(data.asns[1].deletedAt, null);
          assert.equal(typeof data.asns[2].deletedAt, "string");
          assert.deepEqual(
            data.prefixes.map((row) => row.userAsnId),
            [kept.id],
          );
        },
      );

      await t.test(
        "a migrated number goes dark when its record or its account is deleted",
        async () => {
          const recordOwner = await account();
          const accountOwner = await account();
          const siblingOwner = await account();

          // One alias for a record the administrator deletes, one for a record
          // whose whole account is deleted.
          const migratedRecord = await record(recordOwner.id, 65230);
          await publish(migratedRecord.id, csvA);
          const migratedAccountRecord = await record(accountOwner.id, 65231);
          await publish(migratedAccountRecord.id, csvB);
          // The same number under a third, active account, plus the legacy files:
          // under the per-number rule both addresses would keep serving.
          const sibling = await record(siblingOwner.id, 65230);
          await publish(sibling.id, csvB);
          await legacyFile(65230, csvB);
          await legacyFile(65231, csvB);
          await mapNumber(65230, migratedRecord.id);
          await mapNumber(65231, migratedAccountRecord.id);

          // Aliased and alive: each address serves its own record's bytes.
          assert.equal(await (await legacy("65230")).text(), csvA);

          assert.equal(
            (
              await deleteAsn(recordOwner.id, migratedRecord.id, {
                token: adminApiToken,
              })
            ).status,
            200,
          );
          // The frozen legacy 404, with no cache header — not the file, not the
          // sibling's bytes, and the sibling's own link still works.
          const recordDark = await legacy("65230");
          assert.equal(recordDark.status, 404);
          assert.deepEqual(await recordDark.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal(recordDark.headers.get("cache-control"), "no-store");
          assert.equal((await feeds.read(sibling.publicId)).status, 200);

          assert.equal(
            (await deleteAccount(accountOwner.id, { token: adminApiToken }))
              .status,
            200,
          );
          const accountDark = await legacy("65231");
          assert.equal(accountDark.status, 404);
          assert.deepEqual(await accountDark.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal(accountDark.headers.get("cache-control"), "no-store");

          // Both aliases are still there and unmoved: the delete took the record
          // down through the shared gate, it did not delete the mapping.
          assert.equal(
            (
              await admin.query(
                "SELECT count(*)::int AS n FROM legacy_feed_aliases WHERE as_number IN (65230, 65231)",
              )
            ).rows[0].n,
            2,
          );
        },
      );

      await t.test(
        "a repeat delete and a foreign record write nothing",
        async () => {
          const owner = await account();
          const other = await account();
          const owned = await record(owner.id, 65220);
          const foreign = await record(other.id, 65221);
          const before = await auditCount();

          assert.equal(
            (await deleteAsn(owner.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
          const marked = await asnRow(owned.id);
          const afterFirst = await auditCount();
          assert.equal(afterFirst, before + 1);

          // Delete twice: the same shared 404, one audit row, no rewrite.
          const repeat = await deleteAsn(owner.id, owned.id, {
            token: adminApiToken,
          });
          assert.equal(repeat.status, 404);
          noStore(repeat);
          assert.equal((await repeat.json()).code, "not_found");
          assert.equal(await auditCount(), afterFirst);
          const unchanged = await asnRow(owned.id);
          assert.equal(
            unchanged.deleted_at.getTime(),
            marked.deleted_at.getTime(),
          );

          // A foreign record is not deletable through another owner's scope.
          const crossed = await deleteAsn(owner.id, foreign.id, {
            token: adminApiToken,
          });
          assert.equal(crossed.status, 404);
          assert.equal((await crossed.json()).code, "not_found");
          assert.equal(await auditCount(), afterFirst);
          assert.equal((await asnRow(foreign.id)).deleted_at, null);

          // An unknown record and an unknown account are the same 404.
          const unknownRecord = await deleteAsn(owner.id, randomUUID(), {
            token: adminApiToken,
          });
          assert.equal(unknownRecord.status, 404);
          assert.equal((await unknownRecord.json()).code, "not_found");
          assert.equal(await auditCount(), afterFirst);

          // The account delete is guarded the same way.
          const target = await account();
          await full(target.id);
          assert.equal(
            (await deleteAccount(target.id, { token: adminApiToken })).status,
            200,
          );
          const accountMarked = await userRow(target.id);
          const afterAccount = await auditCount();
          assert.equal(afterAccount, afterFirst + 1);
          const accountRepeat = await deleteAccount(target.id, {
            token: adminApiToken,
          });
          assert.equal(accountRepeat.status, 404);
          assert.equal((await accountRepeat.json()).code, "not_found");
          assert.equal(await auditCount(), afterAccount);
          assert.equal(
            (await userRow(target.id)).deleted_at?.getTime(),
            accountMarked.deleted_at?.getTime(),
          );
        },
      );

      await t.test(
        "a disabled account can still be deleted, and the delete is not a state change",
        async () => {
          const target = await account();
          const owned = await record(target.id, 65225);
          const disabled = await adminApi.disable(
            post(`${api}/users/${target.id}/disable`, { token: adminApiToken }),
            target.id,
          );
          assert.equal(disabled.status, 200);
          assert.equal((await userRow(target.id)).status, "disabled");

          const deleted = await deleteAccount(target.id, {
            token: adminApiToken,
          });
          assert.equal(deleted.status, 200);
          // `status` is left as the disable left it: the deletion records that the
          // account was disabled, it does not pretend the account became active or
          // pending on its way out.
          const row = await userRow(target.id);
          assert.equal(row.status, "disabled");
          assert.ok(row.deleted_at instanceof Date);
          // Deleting the disabled account still does not cascade onto its records.
          assert.equal((await asnRow(owned.id)).deleted_at, null);
        },
      );

      await t.test(
        "non-admins, limited sessions and an operator's own account never write",
        async () => {
          const target = await account();
          const targetToken = await full(target.id);
          const owned = await record(target.id, 65230);
          const before = await auditCount();
          const expectBlocked = async (response: Response) => {
            assert.equal(response.status, 403);
            noStore(response);
            assert.equal((await response.json()).code, "forbidden");
            assert.equal(await auditCount(), before);
            assert.equal((await asnRow(owned.id)).deleted_at, null);
            assert.equal((await userRow(target.id)).deleted_at, null);
          };

          // An ordinary full session is not an administrator session.
          await expectBlocked(
            await deleteAccount(target.id, { token: targetToken }),
          );
          await expectBlocked(
            await deleteAsn(target.id, owned.id, { token: targetToken }),
          );
          // A restricted administrator session is not a full one.
          const limitedAccount = await account("platform_admin");
          const limited = await store.issueSession(
            limitedAccount.id,
            "password_verified",
            fixture,
          );
          await expectBlocked(
            await deleteAccount(target.id, { token: limited.token }),
          );
          // A revoked role denies the very next call.
          const revoked = await account("platform_admin");
          const revokedToken = await full(revoked.id);
          await admin.query("UPDATE users SET role='user' WHERE id=$1", [
            revoked.id,
          ]);
          await expectBlocked(
            await deleteAsn(target.id, owned.id, { token: revokedToken }),
          );

          // An operator may not delete their own account.
          const self = await account("platform_admin");
          const selfToken = await full(self.id);
          const selfDelete = await deleteAccount(self.id, {
            token: selfToken,
          });
          assert.equal(selfDelete.status, 403);
          assert.equal((await selfDelete.json()).code, "forbidden");
          assert.equal((await userRow(self.id)).deleted_at, null);
          assert.equal(await liveSessions(self.id), 1);
          assert.equal(await auditCount(), before);

          // The same request with an exact Origin and a real target lands, which
          // proves the refusals above were the authority rule.
          assert.equal(
            (await deleteAsn(target.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
        },
      );

      await t.test(
        "the audit row names the actor, the target, the action and the time",
        async () => {
          const target = await account();
          const owned = await record(target.id, 65240);
          const other = await record(target.id, 65241);
          assert.equal(
            (await deleteAccount(target.id, { token: adminApiToken })).status,
            200,
          );
          // Deleting the account does not cascade `deleted_at` onto its records:
          // they stay exactly as they were until the clean-up of stale accounts
          // erases all of it.
          assert.equal((await asnRow(owned.id)).deleted_at, null);
          const rows = await audits(target.id);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].actor_user_id, adminAccount.id);
          assert.equal(rows[0].target_user_id, target.id);
          assert.equal(rows[0].action, "soft_delete");
          assert.equal(rows[0].metadata, null);
          assert.ok(rows[0].created_at instanceof Date);
          // Database time, not process time: the audit row and the account row are
          // written by the same transaction.
          const drift = Math.abs(
            rows[0].created_at.getTime() -
              (await userRow(target.id)).updated_at.getTime(),
          );
          assert.ok(drift < 60_000, `audit and update differ by ${drift}ms`);

          // The record delete names the record it marked, in the same transaction.
          const live = await account();
          const mine = await record(live.id, 65242);
          assert.equal(
            (await deleteAsn(live.id, mine.id, { token: adminApiToken }))
              .status,
            200,
          );
          const asnAudits = await audits(live.id);
          assert.equal(asnAudits.length, 1);
          assert.equal(asnAudits[0].actor_user_id, adminAccount.id);
          assert.equal(asnAudits[0].target_user_id, live.id);
          assert.equal(asnAudits[0].action, "soft_delete_asn");
          assert.deepEqual(asnAudits[0].metadata, { asnId: mine.id });
          assert.ok(asnAudits[0].created_at instanceof Date);
          // The account's own record was not touched by the sibling's delete.
          assert.equal(
            (await asnRow(other.id)).deleted_at,
            null,
            "the sibling record stays live",
          );
        },
      );

      await t.test(
        "re-adding a deleted number is a recoverable conflict, never a second row",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65250);
          const kept = await record(owner.id, 65251);
          const deleted = await deleteAsn(owner.id, owned.id, {
            token: adminApiToken,
          });
          assert.equal(deleted.status, 200);

          const readd = await ownerApi.add(
            new Request(asnPath, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${ownerToken}`,
              },
              body: JSON.stringify({ asNumber: 65250 }),
            }),
          );
          assert.equal(readd.status, 409);
          noStore(readd);
          const body = await readd.json();
          assert.equal(body.code, "conflict");
          assert.equal(body.message, deletedAsnConflictMessage);
          // Still one row, still deleted: the conflict neither duplicates nor
          // restores anything.
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM user_asns WHERE user_id=$1 AND as_number=65250",
                  [owner.id],
                )
              ).rows[0].n,
            ),
            1,
          );
          const row = await asnRow(owned.id);
          assert.ok(row.deleted_at instanceof Date);
          assert.equal(Number(row.revision), 1);

          // A live duplicate keeps the plain copy: only the deleted row changes the
          // wording, and the code and status are the same for both.
          const duplicate = await ownerApi.add(
            new Request(asnPath, {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/json",
                cookie: `geofeed_pg_session=${ownerToken}`,
              },
              body: JSON.stringify({ asNumber: 65251 }),
            }),
          );
          assert.equal(duplicate.status, 409);
          const duplicateBody = await duplicate.json();
          assert.equal(duplicateBody.code, "conflict");
          assert.equal(
            duplicateBody.message,
            "This ASN is already recorded for your account.",
          );
          assert.equal((await asnRow(kept.id)).deleted_at, null);
        },
      );

      await t.test(
        "request abuse is rejected before anything is written",
        async () => {
          const accountTarget = await account();
          const asnTarget = await account();
          const recordTarget = await record(asnTarget.id, 65260);
          const before = await auditCount();
          const expectClean = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await userRow(accountTarget.id)).deleted_at, null);
            assert.equal((await asnRow(recordTarget.id)).deleted_at, null);
            assert.ok(await store.currentSession(adminApiToken));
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
              await deleteAccount(accountTarget.id, {
                token: adminApiToken,
                origin: wrong,
              }),
              403,
            );
          for (const wrong of [null, "https://evil.example"])
            await expectClean(
              await deleteAsn(asnTarget.id, recordTarget.id, {
                token: adminApiToken,
                origin: wrong,
              }),
              403,
            );
          // Cookie presence precedes the body, so an anonymous caller learns
          // nothing about the payload.
          await expectClean(await deleteAccount(accountTarget.id), 401);
          await expectClean(
            await deleteAsn(asnTarget.id, recordTarget.id),
            401,
          );
          // The body must be JSON, an object, empty and within 8 KiB; the ids must
          // be strict lower-case UUIDs.
          for (const body of [
            "{not json",
            "",
            '{"userId":"x"}',
            '{"asnId":"x"}',
            "[]",
            "null",
          ])
            await expectClean(
              await deleteAccount(accountTarget.id, {
                token: adminApiToken,
                body,
              }),
              400,
            );
          await expectClean(
            await deleteAsn(asnTarget.id, recordTarget.id, {
              token: adminApiToken,
              body: '{"deletedAt":null}',
            }),
            400,
          );
          await expectClean(
            await deleteAsn(asnTarget.id, "not-a-uuid", {
              token: adminApiToken,
            }),
            400,
          );
          await expectClean(
            await deleteAsn(asnTarget.id, recordTarget.id, {
              token: adminApiToken,
              contentType: "text/plain",
            }),
            400,
          );
          await expectClean(
            await deleteAsn(asnTarget.id, recordTarget.id, {
              token: adminApiToken,
              body: JSON.stringify({ pad: "x".repeat(9000) }),
            }),
            413,
          );
          // The identical requests with an exact Origin and the empty object land,
          // which proves the rejections above were the gates.
          assert.equal(
            (
              await deleteAsn(asnTarget.id, recordTarget.id, {
                token: adminApiToken,
              })
            ).status,
            200,
          );
          assert.equal(
            (await deleteAccount(accountTarget.id, { token: adminApiToken }))
              .status,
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
