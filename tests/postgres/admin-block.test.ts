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
import { PostgresFeedHistory } from "../../src/infra/db/feed-history";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import {
  PublicationFailure,
  feedNotFound,
} from "../../src/modules/publication/domain/feed";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import { catalogHandlers } from "../../src/server/catalog/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://block.example";
const api = `${origin}/api/admin`;
const asnPath = `${origin}/api/manage/asns`;

// Two distinct payloads: a crossed pointer or a leaked file is visible as the
// wrong bytes, not merely as an unexpected status.
const csvA =
  "203.0.113.0/24,US,US-CA,San Francisco,94107\n198.51.100.0/24,US,US-NY,New York,10001\n";
const csvB = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\n";

const get = (token: string, url: string) =>
  new Request(url, { headers: { cookie: `geofeed_pg_session=${token}` } });

// Story 5.4 (FR20): the independent takedown is now reachable. One administrator
// can block a single record and lift that block again, neither action publishes
// anything by itself, a generation accepted before the takedown can never publish
// through it, and both public address shapes answer the shared 404 while the
// record is blocked. This suite walks the whole I/O matrix of
// `plan-5-4-takedown-bypass.md` against one real schema.
test(
  "PostgreSQL administrator record block and unblock",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const dataDir = await mkdtemp(join(tmpdir(), "geofeed-block-data-"));
    const storage = await mkdtemp(join(tmpdir(), "geofeed-block-storage-"));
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
      name = await testSchema(admin, "admin_block_run");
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
      const jobs = new PostgresFeedJobs(store);
      const queue = new PostgresFeedQueue(pool);
      const history = new PostgresFeedHistory(store);
      const files = new FileFeedStore(storage);
      const publication = new PostgresPublication(pool);
      const feeds = publicationHandlers(() => ({ feeds: publication, files }));
      const { record, full } = catalogRows(admin, store);

      // A verified, active account. The directory is never needed here, so the
      // email only has to be unique.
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

      // Seeds the rows a successful generation writes: an immutable file, the
      // version row and the pointer that makes it current.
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
      const block = (
        userId: string,
        asnId: string,
        options?: Parameters<typeof post>[1],
      ) =>
        adminApi.blockAsn(
          post(`${api}/users/${userId}/asns/${asnId}/block`, options),
          userId,
          asnId,
        );
      const unblock = (
        userId: string,
        asnId: string,
        options?: Parameters<typeof post>[1],
      ) =>
        adminApi.unblockAsn(
          post(`${api}/users/${userId}/asns/${asnId}/unblock`, options),
          userId,
          asnId,
        );

      const asnRow = async (id: string) =>
        (
          await admin.query(
            `SELECT as_number, public_id, revision, status, deleted_at,
                    moderation_block, updated_at
               FROM user_asns WHERE id=$1`,
            [id],
          )
        ).rows[0] as {
          as_number: string;
          public_id: string;
          revision: number;
          status: string;
          deleted_at: Date | null;
          moderation_block: boolean;
          updated_at: Date;
        };
      const audits = async (target: string) =>
        (
          await admin.query(
            `SELECT actor_user_id, target_user_id, action, metadata, created_at
               FROM identity_audit_events WHERE target_user_id=$1 ORDER BY created_at, action`,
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
      const jobCount = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1",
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

      // One administrator session serves the whole suite.
      const adminAccount = await account("platform_admin");
      const adminApiToken = await full(adminAccount.id);

      // One country is enough for the prefix rows: the gate under test is the
      // record, not the dictionary.
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States') ON CONFLICT (code) DO NOTHING",
      );

      await t.test(
        "blocking one record takes it down on both shapes and unblocking restores the pointer's version",
        async () => {
          const owner = await account();
          const mine = await record(owner.id, 65300);
          const myVersion = await publish(mine.id, csvA);
          const myPrefix = await prefixOf(owner.id, mine.id, "203.0.113.0/24");
          // The digit address serves a migrated record's version, so the number is
          // aliased the way an import leaves it; the file beside it is never read.
          await legacyFile(65300, csvA);
          await mapNumber(65300, mine.id);

          assert.equal((await feeds.read(mine.publicId)).status, 200);
          assert.equal((await legacy("65300")).status, 200);
          const before = {
            pointer: await pointerOf(mine.id),
            versions: await versionCount(mine.id),
            prefix: await prefixRow(myPrefix),
          };
          assert.equal(before.pointer, myVersion);

          const response = await block(owner.id, mine.id, {
            token: adminApiToken,
          });
          assert.equal(response.status, 200);
          noStore(response);
          const body = await response.json();
          assert.equal(body.code, 0);
          assert.deepEqual(body.data, {
            userId: owner.id,
            asnId: mine.id,
            blocked: true,
            revision: 2,
          });

          // The very next request on either shape is a miss: the `f_` body is
          // byte-identical to an unknown id, and the digit address answers its own
          // frozen 404 — the same body an AS number PostgreSQL has never seen
          // answers, so the address cannot be used to probe the takedown.
          const link = await feeds.read(mine.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          const alias = await legacy("65300");
          assert.equal(alias.status, 404);
          const unlisted = await legacy("65399");
          assert.equal(unlisted.status, 404);
          assert.deepEqual(await alias.json(), await unlisted.json());

          // Nothing was deleted, moved or republished: the pointer, every version
          // row, the file bytes and the annotation are unchanged, and the record
          // only gained the flag and, with it, a revision.
          assert.equal(await pointerOf(mine.id), before.pointer);
          assert.equal(await versionCount(mine.id), before.versions);
          assert.equal(
            (
              await readFile(join(storage, myVersion, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          assert.deepEqual(await prefixRow(myPrefix), before.prefix);
          const blocked = await asnRow(mine.id);
          assert.equal(blocked.moderation_block, true);
          assert.equal(blocked.deleted_at, null);
          assert.equal(Number(blocked.revision), 2);
          assert.equal(blocked.status, "active");
          assert.equal(blocked.public_id, mine.publicId);

          // Lifting the block publishes nothing of its own: the pointer never
          // moved, so the pre-block version is served again on both shapes and no
          // new version exists.
          const lifted = await unblock(owner.id, mine.id, {
            token: adminApiToken,
          });
          assert.equal(lifted.status, 200);
          noStore(lifted);
          const liftedBody = await lifted.json();
          assert.equal(liftedBody.code, 0);
          assert.deepEqual(liftedBody.data, {
            userId: owner.id,
            asnId: mine.id,
            blocked: false,
            revision: 3,
          });
          assert.equal(await pointerOf(mine.id), myVersion);
          assert.equal(await versionCount(mine.id), 1);
          const served = await feeds.read(mine.publicId);
          assert.equal(served.status, 200);
          assert.equal(await served.text(), csvA);
          const servedAlias = await legacy("65300");
          assert.equal(servedAlias.status, 200);
          assert.equal(await servedAlias.text(), csvA);
          const live = await asnRow(mine.id);
          assert.equal(live.moderation_block, false);
          assert.equal(Number(live.revision), 3);
        },
      );

      await t.test(
        "a blocked record that never published stays dark after the block is lifted",
        async () => {
          const owner = await account();
          const owned = await record(owner.id, 65310);
          // No legacy file either: PostgreSQL manages this number, so the digit
          // address is the reader's own 404 rather than a file.
          const missing = `f_${randomUUID()}`;
          const unknownBody = await (await feeds.read(missing)).text();

          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
          assert.equal((await feeds.read(owned.publicId)).status, 404);
          assert.equal((await legacy("65310")).status, 404);

          const lifted = await unblock(owner.id, owned.id, {
            token: adminApiToken,
          });
          assert.equal(lifted.status, 200);
          assert.deepEqual((await lifted.json()).data, {
            userId: owner.id,
            asnId: owned.id,
            blocked: false,
            revision: 3,
          });

          // Nothing was generated, pointed at or created: both shapes are still the
          // shared miss and the record has no pointer, no version and no job.
          const link = await feeds.read(owned.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), unknownBody);
          const alias = await legacy("65310");
          assert.equal(alias.status, 404);
          assert.deepEqual(await alias.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal(await pointerOf(owned.id), null);
          assert.equal(await versionCount(owned.id), 0);
          assert.equal(await jobCount(owned.id), 0);
        },
      );

      await t.test(
        "a block is per record: the same number under another account keeps serving",
        async () => {
          const owner = await account();
          const other = await account();
          const mine = await record(owner.id, 65315);
          const theirs = await record(other.id, 65315);
          const myVersion = await publish(mine.id, csvA);
          const theirVersion = await publish(theirs.id, csvB);
          await legacyFile(65315, csvB);

          assert.equal(
            (await block(owner.id, mine.id, { token: adminApiToken })).status,
            200,
          );

          // Only the blocked record is dark. The sibling record on the same number
          // keeps its own link and its own bytes. The number still has a usable
          // owner, but with no migration alias the digit address serves nothing:
          // the legacy file on disk is not read any more (retired 2026-11-21).
          const link = await feeds.read(mine.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          const sibling = await feeds.read(theirs.publicId);
          assert.equal(sibling.status, 200);
          assert.equal(await sibling.text(), csvB);
          assert.deepEqual(await publication.legacyAddress(65315), {
            kind: "file",
          });
          const alias = await legacy("65315");
          assert.equal(alias.status, 404);
          assert.deepEqual(await alias.json(), {
            message: "CSV file not found, please build the geofeed first",
          });

          // Neither record was rewritten beyond the flag: the blocked one kept its
          // pointer, and the sibling was not touched at all.
          assert.equal(await pointerOf(mine.id), myVersion);
          assert.equal(await pointerOf(theirs.id), theirVersion);
          const siblingRow = await asnRow(theirs.id);
          assert.equal(siblingRow.moderation_block, false);
          assert.equal(Number(siblingRow.revision), 1);
        },
      );

      await t.test(
        "an aliased number follows the migrated record, not the file",
        async () => {
          const owner = await account();
          const other = await account();
          const mine = await record(owner.id, 65325);
          const theirs = await record(other.id, 65325);
          await publish(mine.id, csvA);
          await publish(theirs.id, csvB);
          // The file the old app left behind holds the *other* account's bytes, so
          // serving it instead of the record is visible as the wrong payload.
          await legacyFile(65325, csvB);
          await mapNumber(65325, mine.id);

          // The alias decides: the migrated record's bytes, not the file.
          const before = await legacy("65325");
          assert.equal(before.status, 200);
          assert.equal(await before.text(), csvA);

          assert.equal(
            (await block(owner.id, mine.id, { token: adminApiToken })).status,
            200,
          );

          // Blocked: the digit address is dark even though a sibling record on the
          // same number is still active and the file is still on disk.
          const blocked = await legacy("65325");
          assert.equal(blocked.status, 404);
          assert.deepEqual(await blocked.json(), {
            message: "CSV file not found, please build the geofeed first",
          });
          assert.equal(blocked.headers.get("cache-control"), "no-store");
          // The sibling keeps its own link, and nothing moved.
          assert.equal((await feeds.read(theirs.publicId)).status, 200);

          assert.equal(
            (await unblock(owner.id, mine.id, { token: adminApiToken })).status,
            200,
          );
          // Unblocking restores the pointer's version on the old address too,
          // still not the file.
          assert.equal(await (await legacy("65325")).text(), csvA);
        },
      );

      await t.test(
        "a blocked record refuses the owner's restore and keeps the pointer",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65320);
          const first = await publish(owned.id, csvA);
          const second = await publish(owned.id, csvB);
          assert.equal(await pointerOf(owned.id), second);

          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
          // Only an administrator can lift the block, so the owner's restore is the
          // same miss as an evicted version, and it must not move the pointer.
          await assert.rejects(
            history.restore(ownerToken, owned.id, first),
            (error: unknown) =>
              error instanceof PublicationFailure && error.code === "not_found",
          );
          assert.equal(await pointerOf(owned.id), second);
          assert.equal(await versionCount(owned.id), 2);
          assert.equal((await feeds.read(owned.publicId)).status, 404);
          // The restore was refused, so the record's revision is the block's +1
          // only; the block itself is still in place.
          assert.equal(Number((await asnRow(owned.id)).revision), 2);

          assert.equal(
            (await unblock(owner.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
          assert.equal(await pointerOf(owned.id), second);
          const served = await feeds.read(owned.publicId);
          assert.equal(served.status, 200);
          assert.equal(await served.text(), csvB);
        },
      );

      await t.test(
        "a repeat, an unknown, a foreign and a deleted record are one 400 with nothing written",
        async () => {
          const owner = await account();
          const other = await account();
          const owned = await record(owner.id, 65330);
          const foreign = await record(other.id, 65331);
          const deleted = await record(owner.id, 65332);
          await publish(owned.id, csvA);
          assert.equal(
            (
              await adminApi.deleteAsn(
                post(`${api}/users/${owner.id}/asns/${deleted.id}/delete`, {
                  token: adminApiToken,
                }),
                owner.id,
                deleted.id,
              )
            ).status,
            200,
          );

          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
          const marked = await asnRow(owned.id);
          const afterBlock = await auditCount();

          // Blocking a blocked record is a client error, not a silent no-op.
          for (const [label, response] of [
            [
              "repeat block",
              await block(owner.id, owned.id, { token: adminApiToken }),
            ],
            [
              "unknown record",
              await block(owner.id, randomUUID(), { token: adminApiToken }),
            ],
            [
              "foreign record",
              await block(owner.id, foreign.id, { token: adminApiToken }),
            ],
            [
              "deleted record",
              await block(owner.id, deleted.id, { token: adminApiToken }),
            ],
          ] as const) {
            assert.equal(response.status, 400, label);
            noStore(response);
            assert.equal(
              (await response.json()).code,
              "invalid_request",
              label,
            );
          }
          const unchanged = await asnRow(owned.id);
          assert.equal(Number(unchanged.revision), Number(marked.revision));
          assert.equal(
            unchanged.updated_at.getTime(),
            marked.updated_at.getTime(),
          );
          assert.equal(await auditCount(), afterBlock);
          assert.equal((await asnRow(foreign.id)).moderation_block, false);
          assert.equal((await asnRow(deleted.id)).moderation_block, false);

          assert.equal(
            (await unblock(owner.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
          const afterUnblock = await auditCount();
          const repeat = await unblock(owner.id, owned.id, {
            token: adminApiToken,
          });
          assert.equal(repeat.status, 400);
          assert.equal((await repeat.json()).code, "invalid_request");
          assert.equal(await auditCount(), afterUnblock);
          // The id that was never blocked cannot be unblocked either.
          const never = await unblock(owner.id, foreign.id, {
            token: adminApiToken,
          });
          assert.equal(never.status, 400);
          assert.equal(await auditCount(), afterUnblock);
        },
      );

      await t.test(
        "non-admins, limited sessions and a revoked role never write",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65340);
          const before = await auditCount();
          const expectBlocked = async (response: Response, label: string) => {
            assert.equal(response.status, 403, label);
            noStore(response);
            assert.equal((await response.json()).code, "forbidden", label);
            assert.equal(await auditCount(), before, label);
            assert.equal(
              (await asnRow(owned.id)).moderation_block,
              false,
              label,
            );
            assert.equal(Number((await asnRow(owned.id)).revision), 1, label);
          };

          // An ordinary full session is not an administrator session.
          await expectBlocked(
            await block(owner.id, owned.id, { token: ownerToken }),
            "role user, block",
          );
          await expectBlocked(
            await unblock(owner.id, owned.id, { token: ownerToken }),
            "role user, unblock",
          );
          // A restricted administrator session is not a full one.
          const limitedAccount = await account("platform_admin");
          const limited = await store.issueSession(
            limitedAccount.id,
            "password_verified",
            fixture,
          );
          await expectBlocked(
            await block(owner.id, owned.id, { token: limited.token }),
            "limited session",
          );
          // A revoked role denies the very next call.
          const revoked = await account("platform_admin");
          const revokedToken = await full(revoked.id);
          await admin.query("UPDATE users SET role='user' WHERE id=$1", [
            revoked.id,
          ]);
          await expectBlocked(
            await block(owner.id, owned.id, { token: revokedToken }),
            "revoked role",
          );

          // The same request with an exact Origin and a real administrator lands,
          // which proves the refusals above were the authority rule.
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
        },
      );

      await t.test(
        "an unknown, deleted, disabled or unverified target answers 404/403 and writes nothing",
        async () => {
          const disabled = await account();
          const disabledRecord = await record(disabled.id, 65345);
          assert.equal(
            (
              await adminApi.disable(
                post(`${api}/users/${disabled.id}/disable`, {
                  token: adminApiToken,
                }),
                disabled.id,
              )
            ).status,
            200,
          );

          const unverified = (
            await admin.query(
              `INSERT INTO users (email,password_hash,credential_scheme,status)
               VALUES ($1,'test-only','argon2id','pending') RETURNING id`,
              [`${randomUUID()}@example.test`],
            )
          ).rows[0].id as string;
          const unverifiedRecord = await record(unverified, 65346);

          const deleted = await account();
          const deletedRecord = await record(deleted.id, 65347);
          assert.equal(
            (
              await adminApi.deleteAccount(
                post(`${api}/users/${deleted.id}/delete`, {
                  token: adminApiToken,
                }),
                deleted.id,
              )
            ).status,
            200,
          );

          const before = await auditCount();
          const expectMiss = async (response: Response, label: string) => {
            assert.equal(response.status, 404, label);
            noStore(response);
            assert.equal((await response.json()).code, "not_found", label);
          };
          // The target is resolved under the administrative scope first, so an id
          // that never existed and one that is already soft-deleted are the same
          // shared 404 — and the record it names is never touched.
          await expectMiss(
            await block(randomUUID(), disabledRecord.id, {
              token: adminApiToken,
            }),
            "unknown target, block",
          );
          await expectMiss(
            await unblock(randomUUID(), disabledRecord.id, {
              token: adminApiToken,
            }),
            "unknown target, unblock",
          );
          await expectMiss(
            await block(deleted.id, deletedRecord.id, { token: adminApiToken }),
            "soft-deleted target",
          );
          // An administrative write requires an active, verified target, so a
          // disabled or never-verified one is refused before anything is written.
          for (const [label, userId, asnId] of [
            ["disabled target", disabled.id, disabledRecord.id],
            ["unverified target", unverified, unverifiedRecord.id],
          ] as const) {
            for (const response of [
              await block(userId, asnId, { token: adminApiToken }),
              await unblock(userId, asnId, { token: adminApiToken }),
            ]) {
              assert.equal(response.status, 403, label);
              noStore(response);
              assert.equal((await response.json()).code, "forbidden", label);
            }
          }
          // Every refusal above is a refusal: no flag, no revision, no audit.
          for (const id of [
            disabledRecord.id,
            unverifiedRecord.id,
            deletedRecord.id,
          ]) {
            const row = await asnRow(id);
            assert.equal(row.moderation_block, false);
            assert.equal(Number(row.revision), 1);
          }
          assert.equal(await auditCount(), before);
        },
      );

      await t.test(
        "the audit row names the actor, the target, the action and the database time",
        async () => {
          const owner = await account();
          const owned = await record(owner.id, 65350);
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
          const blockedAt = (await asnRow(owned.id)).updated_at;
          assert.equal(
            (await unblock(owner.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
          const liftedAt = (await asnRow(owned.id)).updated_at;

          const rows = await audits(owner.id);
          assert.deepEqual(
            rows.map((row) => row.action),
            ["moderation_block", "moderation_unblock"],
          );
          for (const row of rows) {
            assert.equal(row.actor_user_id, adminAccount.id);
            assert.equal(row.target_user_id, owner.id);
            assert.deepEqual(row.metadata, { asnId: owned.id });
            assert.ok(row.created_at instanceof Date);
          }
          // Database time, not process time: each audit row and the record row it
          // describes are written by the same transaction.
          const blockDrift = Math.abs(
            rows[0].created_at.getTime() - blockedAt.getTime(),
          );
          const unblockDrift = Math.abs(
            rows[1].created_at.getTime() - liftedAt.getTime(),
          );
          assert.ok(
            blockDrift < 60_000,
            `block audit differs by ${blockDrift}ms`,
          );
          assert.ok(
            unblockDrift < 60_000,
            `unblock audit differs by ${unblockDrift}ms`,
          );
        },
      );

      await t.test(
        "request abuse is rejected before anything is written",
        async () => {
          const owner = await account();
          const owned = await record(owner.id, 65360);
          const before = await auditCount();
          const expectClean = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await asnRow(owned.id)).moderation_block, false);
            assert.equal(Number((await asnRow(owned.id)).revision), 1);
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
          ]) {
            await expectClean(
              await block(owner.id, owned.id, {
                token: adminApiToken,
                origin: wrong,
              }),
              403,
            );
            await expectClean(
              await unblock(owner.id, owned.id, {
                token: adminApiToken,
                origin: wrong,
              }),
              403,
            );
          }
          // Cookie presence precedes the body, so an anonymous caller learns
          // nothing about the payload.
          await expectClean(await block(owner.id, owned.id), 401);
          await expectClean(await unblock(owner.id, owned.id), 401);
          // The body must be JSON, an object, empty and within 8 KiB; the ids must
          // be strict lower-case UUIDs.
          for (const body of [
            "{not json",
            "",
            '{"asnId":"x"}',
            '{"blocked":true}',
            "[]",
            "null",
          ]) {
            await expectClean(
              await block(owner.id, owned.id, { token: adminApiToken, body }),
              400,
            );
            await expectClean(
              await unblock(owner.id, owned.id, { token: adminApiToken, body }),
              400,
            );
          }
          await expectClean(
            await block(owner.id, "not-a-uuid", { token: adminApiToken }),
            400,
          );
          await expectClean(
            await block("not-a-user", owned.id, { token: adminApiToken }),
            400,
          );
          await expectClean(
            await block(owner.id, owned.id, {
              token: adminApiToken,
              contentType: "text/plain",
            }),
            400,
          );
          await expectClean(
            await block(owner.id, owned.id, {
              token: adminApiToken,
              body: JSON.stringify({ pad: "x".repeat(9000) }),
            }),
            413,
          );
          // The identical request with an exact Origin and the empty object lands,
          // which proves the rejections above were the gates.
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
        },
      );

      await t.test(
        "a job accepted before a block cannot publish through it",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65370);
          const published = await publish(owned.id, csvA);

          // A generation starts under the authority the click was accepted with.
          const queued = await jobs.enqueue(ownerToken, owned.id, randomUUID());
          const claim = await queue.claim();
          assert.ok(claim);
          assert.equal(claim.id, queued.job.id);

          // Blocked and lifted again while that job is in flight: the result is
          // stale because the revision moved, and the link still serves the
          // version the pointer held before the block.
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );
          assert.equal(
            (await unblock(owner.id, owned.id, { token: adminApiToken }))
              .status,
            200,
          );
          const attemptId = randomUUID();
          assert.equal(
            await queue.complete(claim, {
              id: attemptId,
              contentSha256: "0".repeat(64),
              byteSize: 1,
              lineCount: 1,
            }),
            "stale",
          );
          assert.equal(await pointerOf(owned.id), published);
          assert.equal(await versionCount(owned.id), 1);
          assert.equal(
            Number(
              (
                await admin.query(
                  "SELECT count(*)::int AS n FROM feed_versions WHERE id=$1",
                  [attemptId],
                )
              ).rows[0].n,
            ),
            0,
          );
          const served = await feeds.read(owned.publicId);
          assert.equal(served.status, 200);
          assert.equal(await served.text(), csvA);
          assert.equal(await queue.fail(claim, "stale"), true);
          const refused = (
            await admin.query(
              "SELECT state, failure_code, version_id FROM feed_jobs WHERE id=$1",
              [queued.job.id],
            )
          ).rows[0];
          assert.equal(refused.state, "failed");
          assert.equal(refused.failure_code, "stale");

          // The record is not broken by the block: a fresh generation accepted
          // after it completes normally and publishes its own bytes.
          const fresh = await jobs.enqueue(ownerToken, owned.id, randomUUID());
          const nextClaim = await queue.claim();
          assert.ok(nextClaim);
          assert.equal(nextClaim.id, fresh.job.id);
          const bytes = Buffer.from(csvB, "utf8");
          const freshVersion = randomUUID();
          await files.writeFeedVersion(freshVersion, bytes);
          assert.equal(
            await queue.complete(nextClaim, {
              id: freshVersion,
              contentSha256: createHash("sha256").update(bytes).digest("hex"),
              byteSize: bytes.byteLength,
              lineCount: 1,
            }),
            "ok",
          );
          assert.equal(await pointerOf(owned.id), freshVersion);
          const freshServed = await feeds.read(owned.publicId);
          assert.equal(freshServed.status, 200);
          assert.equal(await freshServed.text(), csvB);
        },
      );

      await t.test(
        "a job that finishes while the record is still blocked is stale and stayed dark",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65380);
          const published = await publish(owned.id, csvA);
          await legacyFile(65380, csvA);

          const queued = await jobs.enqueue(ownerToken, owned.id, randomUUID());
          const claim = await queue.claim();
          assert.ok(claim);
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );

          const attemptId = randomUUID();
          assert.equal(
            await queue.complete(claim, {
              id: attemptId,
              contentSha256: "0".repeat(64),
              byteSize: 1,
              lineCount: 1,
            }),
            "stale",
          );
          assert.equal(await pointerOf(owned.id), published);
          assert.equal(await versionCount(owned.id), 1);
          // Both shapes keep answering the shared miss while the block stands.
          assert.equal((await feeds.read(owned.publicId)).status, 404);
          assert.equal((await legacy("65380")).status, 404);
          assert.equal(await queue.fail(claim, "stale"), true);
          assert.deepEqual(
            (
              await admin.query(
                "SELECT state, failure_code FROM feed_jobs WHERE id=$1",
                [queued.job.id],
              )
            ).rows[0],
            { state: "failed", failure_code: "stale" },
          );
        },
      );

      await t.test(
        "the owner's list and the administrator's resources carry the flag",
        async () => {
          const owner = await account();
          const ownerToken = await full(owner.id);
          const owned = await record(owner.id, 65390);
          assert.equal(
            (await block(owner.id, owned.id, { token: adminApiToken })).status,
            200,
          );

          // Blocking is not deleting: the owner's own list still shows the record,
          // because only a takedown stands between it and being served.
          const listed = await ownerApi.list(get(ownerToken, asnPath));
          assert.equal(listed.status, 200);
          const rows = (await listed.json()).data.asns as {
            id: string;
            revision: number;
          }[];
          assert.deepEqual(
            rows.map((row) => row.id),
            [owned.id],
          );
          assert.equal(Number(rows[0].revision), 2);

          // The page needs the flag to render the Blocked marker and the matching
          // action, so it travels with the row.
          const resources = await adminApi.resources(
            get(adminApiToken, `${api}/users/${owner.id}/resources`),
            owner.id,
          );
          assert.equal(resources.status, 200);
          const data = (await resources.json()).data as {
            asns: {
              id: string;
              moderationBlock: boolean;
              deletedAt: unknown;
            }[];
          };
          assert.equal(data.asns.length, 1);
          assert.equal(data.asns[0].id, owned.id);
          assert.equal(data.asns[0].moderationBlock, true);
          assert.equal(data.asns[0].deletedAt, null);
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
