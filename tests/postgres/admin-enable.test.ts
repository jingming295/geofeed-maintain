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
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";
import { feedNotFound } from "../../src/modules/publication/domain/feed";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import { catalogHandlers } from "../../src/server/catalog/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, fixture, noStore, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://enable.example";
const api = `${origin}/api/admin`;
const asnPath = `${origin}/api/manage/asns`;

// Two distinct payloads: a crossed pointer or a rebuilt file is visible as the
// wrong bytes, not merely as an unexpected status.
const csvA =
  "203.0.113.0/24,US,US-CA,San Francisco,94107\n198.51.100.0/24,US,US-NY,New York,10001\n";
const csvB = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\n";

const legacyNotFound = {
  message: "CSV file not found, please build the geofeed first",
};

const get = (token: string, url: string) =>
  new Request(url, { headers: { cookie: `geofeed_pg_session=${token}` } });

// The password step on its own: it proves possession of the password and nothing
// about a second factor, so a `full` session must not be minted from it.
const passwordOnly: TrustedSessionVerifier = {
  async verify(_context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0]
      .now as Date;
    return { passwordVerifiedAt: now };
  },
};

// Every denial is a small JSON answer with `no-store`, so a refused call cannot
// leave a cacheable success behind it.

// Story 5.2: re-enabling an account is an administrator action that restores the
// state and nothing else. The suite walks the whole I/O matrix of
// `plan-5-2-enable-restore.md` against one real schema: the pre-disable bytes
// come back on both public shapes, the pointer, versions, files and annotations
// are untouched, a never-published account stays dark, and no session is issued.
test(
  "PostgreSQL administrator enable restores the published version",
  { timeout: 240_000 },
  async (t) => {
    const root = createPostgresPool(config);
    const admin = await root.connect();
    const dataDir = await mkdtemp(join(tmpdir(), "geofeed-enable-data-"));
    const storage = await mkdtemp(join(tmpdir(), "geofeed-enable-storage-"));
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
      name = await testSchema(admin, "admin_enable_run");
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
        action: "enable" | "disable",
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
        return new Request(`${api}/users/${userId}/${action}`, {
          method: "POST",
          headers,
          body: options.body ?? "{}",
        });
      };
      const enable = (userId: string, options?: Parameters<typeof post>[2]) =>
        adminApi.enable(post(userId, "enable", options), userId);
      const disable = (userId: string, options?: Parameters<typeof post>[2]) =>
        adminApi.disable(post(userId, "disable", options), userId);

      const userRow = async (id: string) =>
        (
          await admin.query(
            `SELECT status, role, deleted_at, email_verified_at, auth_version, updated_at
               FROM users WHERE id=$1`,
            [id],
          )
        ).rows[0] as {
          status: string;
          role: string;
          deleted_at: Date | null;
          email_verified_at: Date | null;
          auth_version: number;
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
      const jobCount = async (asnId: string) =>
        Number(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM feed_jobs WHERE user_asn_id=$1",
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
      // A verified owner with one published record, one annotated prefix and the
      // SQLite-era file for the digit address — the shape 5.1 was allowed to take
      // down and 5.2 has to bring back unchanged.
      const publishedOwner = async (asNumber: number) => {
        const owner = await user();
        const owned = await record(owner, asNumber);
        const versionId = await publish(owned.id, csvA);
        const prefixId = (
          await admin.query(
            `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code)
             VALUES ($1,$2,'203.0.113.0/24','US') RETURNING id`,
            [owner, owned.id],
          )
        ).rows[0].id as string;
        await legacyFile(asNumber, csvA);
        return { owner, owned, versionId, prefixId };
      };

      // The two countries the annotation rewrite below moves between.
      await admin.query(
        "INSERT INTO countries (code, name) VALUES ('US','United States'),('CA','Canada') ON CONFLICT (code) DO NOTHING",
      );

      await t.test(
        "enabling a publisher serves the pre-disable bytes again on both public paths",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const { owner, owned, versionId, prefixId } =
            await publishedOwner(65200);
          // The digit address serves a migrated record's version, so both numbers
          // are aliased the way an import leaves them.
          await mapNumber(65200, owned.id);
          const ownerSession = await full(owner);
          // A second account proves the restore does not reach across accounts.
          const other = await user();
          const otherRecord = await record(other, 65201);
          await publish(otherRecord.id, csvB);
          await legacyFile(65201, csvB);
          await mapNumber(65201, otherRecord.id);

          assert.equal((await feeds.read(owned.publicId)).status, 200);
          assert.equal((await legacy("65200")).status, 200);

          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          assert.equal((await feeds.read(owned.publicId)).status, 404);
          assert.equal((await legacy("65200")).status, 404);
          // The disable revoked the owner's only session and left nothing live.
          assert.equal(await liveSessions(owner), 0);
          assert.equal(await store.currentSession(ownerSession), null);

          const before = {
            pointer: await pointerOf(owned.id),
            versions: await versionCount(owned.id),
            revision: (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                owned.id,
              ])
            ).rows[0].revision as number,
            prefix: await prefixOf(prefixId),
          };
          assert.equal(before.pointer, versionId);

          const response = await enable(owner, { token: adminSession });
          assert.equal(response.status, 200);
          noStore(response);
          const body = await response.json();
          assert.equal(body.code, 0);
          assert.equal(body.data.userId, owner);
          assert.equal(body.data.status, "active");
          // 1 at seed, 2 for the disable, 3 for this restore.
          assert.equal(body.data.authVersion, 3);
          // The action reports no session count because it revokes and issues
          // none: the disable already took every session with it.
          assert.equal("revokedSessions" in body.data, false);

          // The very next request on either shape serves the pre-disable bytes,
          // revalidated, and the `f_` body is not the shared miss.
          const link = await feeds.read(owned.publicId);
          assert.equal(link.status, 200);
          assert.equal(
            link.headers.get("cache-control"),
            "no-cache, must-revalidate",
          );
          assert.equal(await link.text(), csvA);
          const alias = await legacy("65200");
          assert.equal(alias.status, 200);
          assert.equal(
            alias.headers.get("content-type"),
            "application/geofeed+csv",
          );
          assert.equal(
            alias.headers.get("cache-control"),
            "public, max-age=0, must-revalidate",
          );
          assert.equal(await alias.text(), csvA);

          // Nothing was regenerated, republished or deleted: same pointer, same
          // version rows, same file bytes, same annotation, same legacy file.
          assert.equal(await pointerOf(owned.id), before.pointer);
          assert.equal(await versionCount(owned.id), before.versions);
          assert.equal(await jobCount(owned.id), 0);
          // The record's revision is generation input, not feed state: the
          // restore must not bump it, or a task enqueued before the enable would
          // be rejected for a change nobody made.
          assert.equal(
            (
              await admin.query("SELECT revision FROM user_asns WHERE id=$1", [
                owned.id,
              ])
            ).rows[0].revision,
            before.revision,
          );
          assert.deepEqual(await prefixOf(prefixId), before.prefix);
          assert.equal(
            (
              await readFile(join(storage, versionId, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          assert.equal(
            (
              await readFile(join(dataDir, "geofeed", "65200", "geofeed.csv"))
            ).toString(),
            csvA,
          );

          // The account next door is untouched on both shapes.
          assert.equal((await feeds.read(otherRecord.publicId)).status, 200);
          assert.equal((await legacy("65201")).status, 200);
          // Only the account row moved: status restored, version advanced,
          // nothing soft-deleted, and the restore issued no session.
          const row = await userRow(owner);
          assert.equal(row.status, "active");
          assert.equal(row.auth_version, 3);
          assert.equal(row.deleted_at, null);
          assert.equal(await liveSessions(owner), 0);
          assert.equal(await store.currentSession(ownerSession), null);
        },
      );

      await t.test(
        "an account that never published stays dark and gains no version",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const owned = await record(owner, 65210);
          assert.equal(await pointerOf(owned.id), null);
          assert.equal((await feeds.read(owned.publicId)).status, 404);

          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          const response = await enable(owner, { token: adminSession });
          assert.equal(response.status, 200);
          const body = await response.json();
          assert.equal(body.data.status, "active");

          // Enabled is a state, not a publication: both addresses still answer
          // the same miss they answered before, and no work was created.
          const link = await feeds.read(owned.publicId);
          assert.equal(link.status, 404);
          assert.equal(await link.text(), JSON.stringify(feedNotFound()));
          const alias = await legacy("65210");
          assert.equal(alias.status, 404);
          assert.deepEqual(await alias.json(), legacyNotFound);
          assert.equal(await pointerOf(owned.id), null);
          assert.equal(await versionCount(owned.id), 0);
          assert.equal(await jobCount(owned.id), 0);
        },
      );

      await t.test(
        "an annotation rewritten while disabled does not change the served bytes",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const { owner, owned, versionId, prefixId } =
            await publishedOwner(65220);
          await mapNumber(65220, owned.id);
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          // The admin annotation surface refuses a disabled target, so the
          // closest thing to "annotations changed while disabled" is the same
          // pair of writes applied directly: the location and the record
          // revision a generation would have been based on.
          await admin.query(
            `UPDATE prefixes SET country_code='CA', updated_at=clock_timestamp() WHERE id=$1`,
            [prefixId],
          );
          await admin.query(
            "UPDATE user_asns SET revision = revision + 1 WHERE id=$1",
            [owned.id],
          );
          assert.deepEqual(await prefixOf(prefixId), {
            country_code: "CA",
            subdivision_code: null,
            city_id: null,
            zipcode_id: null,
          });

          const response = await enable(owner, { token: adminSession });
          assert.equal(response.status, 200);

          // The published artefact is the pre-disable one: no regeneration, no
          // new version, and the pointer never moved.
          assert.equal(await (await feeds.read(owned.publicId)).text(), csvA);
          assert.equal(await (await legacy("65220")).text(), csvA);
          assert.equal(await versionCount(owned.id), 1);
          assert.equal(await jobCount(owned.id), 0);
          assert.equal(
            (
              await readFile(join(storage, versionId, "geofeed.csv"))
            ).toString(),
            csvA,
          );
          // The annotation that changed is still there, untouched by the enable.
          assert.equal((await prefixOf(prefixId)).country_code, "CA");
          assert.equal((await userRow(owner)).auth_version, 3);
        },
      );

      await t.test(
        "the audit row names the actor, the target, enable and the database time",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const target = await user();
          assert.equal(
            (await disable(target, { token: adminSession })).status,
            200,
          );
          const before = await auditCount();
          const response = await enable(target, { token: adminSession });
          assert.equal(response.status, 200);
          assert.equal(await auditCount(), before + 1);

          const rows = await audits(target);
          assert.deepEqual(
            rows.map((row) => row.action),
            ["disable", "enable"],
          );
          const [row] = rows.filter((entry) => entry.action === "enable");
          assert.equal(row.actor_user_id, adminId);
          assert.equal(row.target_user_id, target);
          assert.equal(row.metadata, null);
          assert.ok(row.created_at instanceof Date);
          // Database time, not process time: the audit row and the account row
          // are written by the same transaction.
          const drift = Math.abs(
            row.created_at.getTime() -
              (await userRow(target)).updated_at.getTime(),
          );
          assert.ok(drift < 60_000, `audit and update differ by ${drift}ms`);
        },
      );

      await t.test("only a disabled account can be enabled", async () => {
        const adminId = await adminAccount();
        const adminSession = await full(adminId);
        const before = await auditCount();

        // Already active: the guarded write finds no row, so the answer is a
        // client error and no second audit row is written.
        const active = await user();
        const activeResponse = await enable(active, {
          token: adminSession,
        });
        assert.equal(activeResponse.status, 400);
        noStore(activeResponse);
        assert.equal((await activeResponse.json()).code, "invalid_request");
        assert.equal((await userRow(active)).status, "active");
        assert.equal((await userRow(active)).auth_version, 1);

        // Never verified and never disabled: `pending` is not a state this
        // action may move either.
        const pending = (
          await admin.query(
            `INSERT INTO users (email,password_hash,credential_scheme,status)
               VALUES ($1,'test-only','argon2id','pending') RETURNING id`,
            [`${randomUUID()}@example.test`],
          )
        ).rows[0].id as string;
        const pendingResponse = await enable(pending, {
          token: adminSession,
        });
        assert.equal(pendingResponse.status, 400);
        noStore(pendingResponse);
        assert.equal((await userRow(pending)).status, "pending");
        assert.equal((await userRow(pending)).auth_version, 1);

        assert.equal(await auditCount(), before);
      });

      await t.test(
        "an unverified account returns to pending, never to active",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          // Disabled before it ever verified its email: an administrative
          // restore must not be a shortcut past verification.
          const target = (
            await admin.query(
              `INSERT INTO users (email,password_hash,credential_scheme,status)
               VALUES ($1,'test-only','argon2id','disabled') RETURNING id`,
              [`${randomUUID()}@example.test`],
            )
          ).rows[0].id as string;
          const response = await enable(target, { token: adminSession });
          assert.equal(response.status, 200);
          const body = await response.json();
          assert.equal(body.data.status, "pending");
          assert.equal(body.data.authVersion, 2);

          const row = await userRow(target);
          assert.equal(row.status, "pending");
          assert.equal(row.email_verified_at, null);
          assert.equal(row.auth_version, 2);

          // And `pending` is not usable: nothing past the verification step can
          // be issued for it.
          await assert.rejects(
            store.issueSession(target, "password_verified", fixture),
            (error: unknown) =>
              error instanceof IdentityFailure && error.code === "forbidden",
          );
          const rows = await audits(target);
          assert.deepEqual(
            rows.map((entry) => entry.action),
            ["enable"],
          );
        },
      );

      await t.test(
        "unknown, malformed and soft-deleted targets never write",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);

          const first = await enable(randomUUID(), { token: adminSession });
          const second = await enable(randomUUID(), { token: adminSession });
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
            (await enable("not-a-uuid", { token: adminSession })).status,
            400,
          );
          assert.equal((await enable("not-a-uuid")).status, 401);

          // A soft-deleted account is gone from the directory and is 5.3's to
          // restore, so even a disabled one stays deleted and unaudited here.
          const deleted = await user();
          const deletedSession = await full(deleted);
          assert.equal(
            (await disable(deleted, { token: adminSession })).status,
            200,
          );
          const afterDisable = await auditCount();
          await admin.query(
            "UPDATE users SET deleted_at = clock_timestamp() WHERE id=$1",
            [deleted],
          );
          const gone = await enable(deleted, { token: adminSession });
          assert.equal(gone.status, 404);
          noStore(gone);
          const row = await userRow(deleted);
          assert.ok(row.deleted_at instanceof Date);
          assert.equal(row.status, "disabled");
          assert.equal(row.auth_version, 2);
          assert.equal(await liveSessions(deleted), 0);
          assert.equal(await store.currentSession(deletedSession), null);
          assert.equal(await auditCount(), afterDisable);
          assert.deepEqual(
            (await audits(deleted)).map((entry) => entry.action),
            ["disable"],
          );
        },
      );

      await t.test(
        "non-admins, limited sessions and revoked roles never write",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          // The ordinary caller must hold a live session of its own: the target's
          // sessions were taken by the disable, so reusing them would prove only
          // that a revoked cookie is a 401.
          const bystander = await user();
          const bystanderSession = await full(bystander);
          const target = await user();
          assert.equal(
            (await disable(target, { token: adminSession })).status,
            200,
          );
          const before = await auditCount();
          const expectBlocked = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await userRow(target)).auth_version, 2);
            assert.equal((await userRow(target)).status, "disabled");
            assert.equal(await auditCount(), before);
          };

          // An ordinary full session is not an administrator session.
          await expectBlocked(
            await enable(target, { token: bystanderSession }),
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
            await enable(target, { token: limited.token }),
            403,
          );
          // A revoked role denies the very next call, and comes back with it.
          const revokedAdmin = await adminAccount();
          const revokedSession = await full(revokedAdmin);
          await admin.query("UPDATE users SET role='user' WHERE id=$1", [
            revokedAdmin,
          ]);
          await expectBlocked(
            await enable(target, { token: revokedSession }),
            403,
          );
          await admin.query(
            "UPDATE users SET role='platform_admin' WHERE id=$1",
            [revokedAdmin],
          );
          const restored = await enable(target, { token: revokedSession });
          assert.equal(restored.status, 200);
          assert.equal((await userRow(target)).status, "active");
          assert.equal(await auditCount(), before + 1);
        },
      );

      await t.test(
        "request abuse is rejected before anything is written",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const target = await user();
          assert.equal(
            (await disable(target, { token: adminSession })).status,
            200,
          );
          const before = await auditCount();
          const expectClean = async (response: Response, status: number) => {
            assert.equal(response.status, status);
            noStore(response);
            assert.equal((await userRow(target)).auth_version, 2);
            assert.equal((await userRow(target)).status, "disabled");
            assert.equal(await liveSessions(adminId), 1);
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
              await enable(target, { token: adminSession, origin: wrong }),
              403,
            );
          await expectClean(await enable(target, { origin: "" }), 403);
          // Cookie presence precedes the body, so an anonymous caller learns
          // nothing about the payload.
          await expectClean(await enable(target), 401);
          // The body must be JSON, an object, empty, and within 8 KiB.
          await expectClean(
            await enable(target, {
              token: adminSession,
              contentType: "text/plain",
            }),
            400,
          );
          await expectClean(
            await enable(target, { token: adminSession, body: "{not json" }),
            400,
          );
          await expectClean(
            await enable(target, { token: adminSession, body: "" }),
            400,
          );
          // A body may not choose the restored state: only the stored row may.
          for (const body of [
            '{"status":"active"}',
            '{"userId":"x"}',
            "[]",
            "null",
          ])
            await expectClean(
              await enable(target, { token: adminSession, body }),
              400,
            );
          await expectClean(
            await enable(target, {
              token: adminSession,
              body: JSON.stringify({ pad: "x".repeat(9000) }),
            }),
            413,
          );
          // The identical request with an exact Origin and the empty object
          // lands, which proves the rejections above were the gates.
          assert.equal(
            (await enable(target, { token: adminSession })).status,
            200,
          );
          assert.equal(await auditCount(), before + 1);
        },
      );

      await t.test(
        "a number with no migration alias stays the legacy 404 across a restore",
        async () => {
          // Nothing in PostgreSQL carries 65299, and 65298 has a record but no
          // alias. The SQLite-era files on disk are not served any more (retired
          // 2026-11-21), so both are the frozen 404 before, during and after.
          await legacyFile(65299, csvB);
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const { owner } = await publishedOwner(65298);
          for (const asnumber of ["65298", "65299"])
            assert.deepEqual(
              await (await legacy(asnumber)).json(),
              legacyNotFound,
            );
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          assert.equal((await legacy("65298")).status, 404);
          assert.equal(
            (await enable(owner, { token: adminSession })).status,
            200,
          );
          for (const asnumber of ["65298", "65299"]) {
            const dark = await legacy(asnumber);
            assert.equal(dark.status, 404, asnumber);
            assert.deepEqual(await dark.json(), legacyNotFound);
          }
          // No record and no file is the reader's own frozen 404.
          assert.deepEqual(
            await (await legacy("65297")).json(),
            legacyNotFound,
          );
          assert.deepEqual(await publication.legacyAddress(65299), {
            kind: "unknown",
          });
          assert.deepEqual(await publication.legacyAddress(65298), {
            kind: "file",
          });
        },
      );

      await t.test(
        "an aliased number serves the record's version across a takedown",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const migrated = await record(owner, 65210);
          const versionId = await publish(migrated.id, csvA);
          // The file the old app left behind, still different from the record's
          // version: the alias must never fall back to it.
          await legacyFile(65210, csvB);
          await mapNumber(65210, migrated.id);

          assert.equal(await (await legacy("65210")).text(), csvA);
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          assert.equal((await legacy("65210")).status, 404);
          assert.equal(
            (await enable(owner, { token: adminSession })).status,
            200,
          );

          // Enabled: the pointer's version comes back on the digit address, with
          // the frozen header, and nothing was regenerated.
          const restored = await legacy("65210");
          assert.equal(restored.status, 200);
          assert.equal(
            restored.headers.get("content-type"),
            "application/geofeed+csv",
          );
          assert.equal(
            restored.headers.get("cache-control"),
            "public, max-age=0, must-revalidate",
          );
          assert.equal(await restored.text(), csvA);
          assert.equal(await pointerOf(migrated.id), versionId);
          assert.equal(await versionCount(migrated.id), 1);
        },
      );

      await t.test(
        "signing in after an enable still needs the second factor",
        async () => {
          const adminId = await adminAccount();
          const adminSession = await full(adminId);
          const owner = await user();
          const owned = await record(owner, 65230);
          await publish(owned.id, csvA);
          assert.equal(
            (await disable(owner, { token: adminSession })).status,
            200,
          );
          const response = await enable(owner, { token: adminSession });
          assert.equal(response.status, 200);
          // The enable itself handed out nothing.
          assert.equal(await liveSessions(owner), 0);

          // The password step alone yields a restricted session that no private
          // surface accepts.
          const limited = await store.issueSession(
            owner,
            "password_verified",
            fixture,
          );
          const read = await asnApi.list(get(limited.token, asnPath));
          assert.equal(read.status, 403);
          noStore(read);
          assert.equal((await read.json()).code, "forbidden");

          // And that session cannot be stepped up without a factor: a password
          // re-verification with no MFA evidence is refused and writes nothing.
          await assert.rejects(
            store.rotateSession(limited.token, "full", passwordOnly),
            (error: unknown) =>
              error instanceof IdentityFailure && error.code === "forbidden",
          );
          assert.equal(await liveSessions(owner), 1);
          // A `full` session is never issued directly, by any path.
          await assert.rejects(
            store.issueSession(owner, "full", fixture),
            (error: unknown) =>
              error instanceof IdentityFailure && error.code === "forbidden",
          );
          // The feed is live again while sign-in still requires both factors.
          assert.equal(await (await feeds.read(owned.publicId)).text(), csvA);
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
