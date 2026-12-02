import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import {
  CatalogFailure,
  parseAsnInput,
  parseAsNumber,
} from "../../src/modules/catalog/domain/user-asn";
import { deletedAsnConflictMessage } from "../../src/modules/catalog/messages";
import type { TrustedSessionVerifier } from "../../src/modules/identity/ports/verifier";
import { catalogHandlers } from "../../src/server/catalog/http";

const config = readPostgresConfig(process.env, "test");
const origin = "https://catalog.example";
const path = "https://catalog.example/api/manage/asns";
// Test-only verifier, identical to the identity suite: no production adapter is
// involved and no cryptographic material is created here.
const fixture: TrustedSessionVerifier = {
  async verify(context, tx) {
    const now = (await tx.query("SELECT clock_timestamp() AS now")).rows[0].now;
    assert.ok(context.userId && context.authVersion > 0);
    if (context.purpose === "full") assert.ok(context.sessionId);
    return { passwordVerifiedAt: now, mfaVerifiedAt: now };
  },
};
const invalid = (fn: () => unknown) =>
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof CatalogFailure && error.code === "invalid_request",
  );

test("PostgreSQL user-owned ASNs", { timeout: 90_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const name = `catalog_run_${randomUUID().replaceAll("-", "")}`;
  const schema = quoteSchema(name);
  let pool: Pool | undefined;
  let created = false;
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await admin.query("SHOW server_version")).rows[0].server_version}`,
    );
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await admin.query(`SET search_path TO ${schema}`);
    await migrateConnection(admin, name);
    // Built through the production factory: pg-pool stores `password` as a
    // non-enumerable option, so spreading a pool's options would silently drop
    // it and fall back to PGPASSWORD/.pgpass.
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const asns = new PostgresUserAsns(store);
    const handlers = catalogHandlers(() => ({ asns, origin }));

    async function user(): Promise<string> {
      return (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
           VALUES ($1,'test-only','argon2id','active',$2,'email') RETURNING id`,
          [`${randomUUID()}@example.test`, new Date()],
        )
      ).rows[0].id as string;
    }
    async function full(id: string) {
      const limited = await store.issueSession(
        id,
        "password_verified",
        fixture,
      );
      return store.rotateSession(limited.token, "full", fixture);
    }
    const get = (token?: string) =>
      new Request(
        path,
        token
          ? { headers: { cookie: `geofeed_pg_session=${token}` } }
          : undefined,
      );
    const post = (
      body: BodyInit | null,
      options: { token?: string; origin?: string; contentType?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return new Request(path, { method: "POST", headers, body });
    };
    const counted = async (id: string) =>
      Number(
        (
          await admin.query(
            "SELECT count(*)::int AS n FROM user_asns WHERE user_id=$1",
            [id],
          )
        ).rows[0].n,
      );
    const rows = async (id: string) =>
      (
        await admin.query(
          `SELECT as_number, public_id, revision, status, deleted_at
           FROM user_asns WHERE user_id=$1 ORDER BY as_number`,
          [id],
        )
      ).rows;
    const countsByNumber = async (id: string) =>
      new Map<number, number>(
        (
          await admin.query(
            "SELECT as_number, count(*)::int AS n FROM user_asns WHERE user_id=$1 GROUP BY as_number",
            [id],
          )
        ).rows.map((row) => [Number(row.as_number), Number(row.n)]),
      );

    const a = await user();
    const b = await user();
    const sessionA = await full(a);
    const sessionB = await full(b);

    await t.test("domain parsing accepts only JSON integers in range", () => {
      assert.equal(parseAsNumber(1), 1);
      assert.equal(parseAsNumber(4_294_967_295), 4_294_967_295);
      assert.deepEqual(parseAsnInput({ asNumber: 64500 }), { asNumber: 64500 });
      for (const value of [
        0,
        -1,
        4_294_967_296,
        1.5,
        10n ** 20n,
        "64500",
        " 64500",
        "64500abc",
        "",
        true,
        null,
        undefined,
        [],
        {},
      ])
        invalid(() => parseAsNumber(value));
      invalid(() => parseAsnInput({}));
      invalid(() => parseAsnInput({ asNumber: 64500, userId: a }));
      invalid(() => parseAsnInput({ asNumber: 64500, deletedAt: null }));
    });

    await t.test(
      "valid additions create owner-scoped rows that only the owner lists",
      async () => {
        const lower = await handlers.add(
          post(JSON.stringify({ asNumber: 1 }), { token: sessionA.token }),
        );
        assert.equal(lower.status, 201);
        assert.equal(lower.headers.get("cache-control"), "no-store");
        const added = (await lower.json()).data.asn;
        assert.equal(added.asNumber, 1);
        assert.equal(added.revision, 1);
        assert.equal(added.status, "active");
        assert.match(
          added.publicId,
          /^f_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );

        const upper = await handlers.add(
          post(JSON.stringify({ asNumber: 4_294_967_295 }), {
            token: sessionA.token,
          }),
        );
        assert.equal(upper.status, 201);
        assert.equal((await upper.json()).data.asn.asNumber, 4_294_967_295);

        const owned = await rows(a);
        assert.deepEqual(
          owned.map((row) => Number(row.as_number)),
          [1, 4_294_967_295],
        );
        assert.ok(owned.every((row) => row.deleted_at === null));
        assert.equal(await counted(b), 0);

        const listed = await handlers.list(get(sessionA.token));
        assert.equal(listed.status, 200);
        assert.equal(listed.headers.get("cache-control"), "no-store");
        const body = await listed.text();
        assert.ok(!body.includes(sessionA.token));
        assert.ok(!body.includes(sessionA.session.id));
        const listedBody = JSON.parse(body).data.asns as {
          asNumber: number;
          id: string;
          publicId: string;
          revision: number;
          status: string;
        }[];
        assert.deepEqual(
          listedBody.map((row) => row.asNumber),
          [1, 4_294_967_295],
        );
        assert.deepEqual(
          listedBody.map((row) => row.publicId),
          owned.map((row) => row.public_id),
        );
        assert.deepEqual(Object.keys(listedBody[0]).sort(), [
          "asNumber",
          "id",
          "publicId",
          "revision",
          "status",
        ]);
      },
    );

    await t.test(
      "invalid values are rejected without writing, including client-supplied owners",
      async () => {
        const before = await counted(a);
        const bodies = [
          { asNumber: 0 },
          { asNumber: -1 },
          { asNumber: 4_294_967_296 },
          { asNumber: 1.5 },
          { asNumber: "64500" },
          { asNumber: "64500abc" },
          { asNumber: " " },
          { asNumber: true },
          { asNumber: null },
          { asNumber: [] },
          { asNumber: {} },
          {},
          { asNumber: 64500, userId: b },
          { asNumber: 64500, ownerId: b },
        ];
        for (const body of bodies) {
          const response = await handlers.add(
            post(JSON.stringify(body), { token: sessionA.token }),
          );
          assert.equal(response.status, 400, `body ${JSON.stringify(body)}`);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal((await response.json()).code, "invalid_request");
        }
        const notJson = await handlers.add(
          post("{not json", { token: sessionA.token }),
        );
        assert.equal(notJson.status, 400);
        assert.equal(await counted(a), before);
        assert.equal(await counted(b), 0);
      },
    );

    await t.test(
      "an existing ASN conflicts without a second row or restored record",
      async () => {
        const before = await rows(a);
        const duplicate = await handlers.add(
          post(JSON.stringify({ asNumber: 1 }), { token: sessionA.token }),
        );
        assert.equal(duplicate.status, 409);
        assert.equal(duplicate.headers.get("cache-control"), "no-store");
        const activeConflictBody = await duplicate.text();
        assert.equal(JSON.parse(activeConflictBody).code, "conflict");
        assert.equal((await rows(a)).length, before.length);

        // A soft-deleted row still blocks reuse: no restoration, no second row.
        // The wording is the one thing that changes — the status and the code stay
        // `409 conflict` — so the owner learns the record is recoverable instead
        // of being told the number is simply taken.
        await admin.query(
          "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE user_id=$1 AND as_number=1",
          [a],
        );
        assert.equal(
          (await countsByNumber(a)).get(1),
          1,
          "soft delete keeps the row",
        );
        const listedAfterDelete = await handlers.list(get(sessionA.token));
        const visible = JSON.parse(await listedAfterDelete.text()).data
          .asns as { asNumber: number }[];
        assert.deepEqual(
          visible.map((row) => row.asNumber),
          [4_294_967_295],
        );

        const deletedConflict = await handlers.add(
          post(JSON.stringify({ asNumber: 1 }), { token: sessionA.token }),
        );
        assert.equal(deletedConflict.status, 409);
        assert.equal(deletedConflict.headers.get("cache-control"), "no-store");
        const deletedConflictBody = await deletedConflict.text();
        assert.equal(JSON.parse(deletedConflictBody).code, "conflict");
        assert.equal(
          JSON.parse(deletedConflictBody).message,
          deletedAsnConflictMessage,
        );
        assert.notEqual(deletedConflictBody, activeConflictBody);

        const row = (
          await admin.query(
            "SELECT revision, status, deleted_at FROM user_asns WHERE user_id=$1 AND as_number=1",
            [a],
          )
        ).rows[0];
        assert.equal(Number(row.revision), 1);
        assert.equal(row.status, "active");
        assert.ok(row.deleted_at instanceof Date);
      },
    );

    await t.test(
      "the same ASN is independent for another account",
      async () => {
        const mine = await handlers.add(
          post(JSON.stringify({ asNumber: 64500 }), { token: sessionA.token }),
        );
        const theirs = await handlers.add(
          post(JSON.stringify({ asNumber: 64500 }), { token: sessionB.token }),
        );
        assert.equal(mine.status, 201);
        assert.equal(theirs.status, 201);
        const mineAsn = (await mine.json()).data.asn;
        const theirsAsn = (await theirs.json()).data.asn;
        assert.notEqual(mineAsn.id, theirsAsn.id);
        assert.notEqual(mineAsn.publicId, theirsAsn.publicId);
        assert.equal(mineAsn.revision, 1);
        assert.equal(theirsAsn.revision, 1);

        // A later revision on one record must not move the other.
        await admin.query(
          "UPDATE user_asns SET revision = 7 WHERE user_id=$1 AND as_number=64500",
          [b],
        );
        const listedA = JSON.parse(
          await (await handlers.list(get(sessionA.token))).text(),
        ).data.asns as { asNumber: number; revision: number }[];
        assert.equal(
          listedA.find((row) => row.asNumber === 64500)?.revision,
          1,
        );
        const listedB = JSON.parse(
          await (await handlers.list(get(sessionB.token))).text(),
        ).data.asns as { asNumber: number; revision: number }[];
        assert.deepEqual(
          listedB.map((row) => row.asNumber),
          [64500],
        );
        assert.equal(
          listedB.find((row) => row.asNumber === 64500)?.revision,
          7,
        );
      },
    );

    await t.test("each account lists only its own rows", async () => {
      const other = await user();
      const otherSession = await full(other);
      await handlers.add(
        post(JSON.stringify({ asNumber: 64501 }), {
          token: otherSession.token,
        }),
      );
      const listedOther = JSON.parse(
        await (await handlers.list(get(otherSession.token))).text(),
      ).data.asns as { asNumber: number; publicId: string }[];
      assert.deepEqual(
        listedOther.map((row) => row.asNumber),
        [64501],
      );
      const mineIds = (await rows(a)).map((row) => row.public_id);
      const theirIds = (await rows(b)).map((row) => row.public_id);
      const otherIds = (await rows(other)).map((row) => row.public_id);
      for (const publicId of listedOther.map((row) => row.publicId))
        assert.ok(otherIds.includes(publicId));
      for (const publicId of [...mineIds, ...theirIds])
        assert.ok(!otherIds.includes(publicId));
      const listedMine = JSON.parse(
        await (await handlers.list(get(sessionA.token))).text(),
      ).data.asns as { publicId: string }[];
      for (const publicId of listedMine.map((row) => row.publicId))
        assert.ok(mineIds.includes(publicId));
    });

    await t.test(
      "limited, revoked and stale sessions read and write nothing",
      async () => {
        const id = await user();
        const session = await full(id);
        const limited = await store.issueSession(
          id,
          "password_verified",
          fixture,
        );
        const expected = async (token: string) => {
          const before = await counted(id);
          assert.equal((await handlers.list(get(token))).status, 403);
          const write = await handlers.add(
            post(JSON.stringify({ asNumber: 64510 }), { token }),
          );
          assert.equal(write.status, 403);
          assert.equal(write.headers.get("cache-control"), "no-store");
          assert.equal(await counted(id), before);
        };
        await expected(limited.token);

        await handlers.add(
          post(JSON.stringify({ asNumber: 64511 }), { token: session.token }),
        );
        assert.equal(await counted(id), 1);

        // Revoked session.
        assert.equal(await store.revokeCurrentSession(session.token), true);
        const revokedList = await handlers.list(get(session.token));
        assert.equal(revokedList.status, 401);
        assert.equal(revokedList.headers.get("cache-control"), "no-store");
        const revokedWrite = await handlers.add(
          post(JSON.stringify({ asNumber: 64512 }), { token: session.token }),
        );
        assert.equal(revokedWrite.status, 401);
        assert.equal(revokedWrite.headers.get("cache-control"), "no-store");
        assert.equal(await counted(id), 1);

        // Version bump invalidates the cookie without touching this request.
        const fresh = await full(id);
        await admin.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id=$1",
          [id],
        );
        assert.equal((await handlers.list(get(fresh.token))).status, 401);
        assert.equal(
          (
            await handlers.add(
              post(JSON.stringify({ asNumber: 64513 }), {
                token: fresh.token,
              }),
            )
          ).status,
          401,
        );
        const anonymous = await handlers.list(get());
        assert.equal(anonymous.status, 401);
        assert.equal(anonymous.headers.get("cache-control"), "no-store");
        // Authentication precedes body validation, so an anonymous caller gets no
        // validation oracle even for an invalid payload.
        const anonymousPost = await handlers.add(
          post(JSON.stringify({ asNumber: 0 })),
        );
        assert.equal(anonymousPost.status, 401);
        assert.equal(anonymousPost.headers.get("cache-control"), "no-store");
        assert.equal(await counted(id), 1);

        // A disabled account loses access on the next request.
        const disabled = await full(id);
        await admin.query("UPDATE users SET status='disabled' WHERE id=$1", [
          id,
        ]);
        assert.equal((await handlers.list(get(disabled.token))).status, 401);
        await admin.query("UPDATE users SET status='active' WHERE id=$1", [id]);
      },
    );

    await t.test(
      "writes require the exact origin and bounded JSON",
      async () => {
        const id = await user();
        const session = await full(id);
        for (const wrong of [
          "null",
          "https://catalog.example.evil",
          "http://catalog.example",
          "https://other.example",
        ]) {
          const response = await handlers.add(
            post(JSON.stringify({ asNumber: 64520 }), {
              token: session.token,
              origin: wrong,
            }),
          );
          assert.equal(response.status, 403, `origin ${wrong}`);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal((await response.json()).code, "origin_not_allowed");
        }
        const missingOrigin = await handlers.add(
          new Request(path, {
            method: "POST",
            headers: {
              cookie: `geofeed_pg_session=${session.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ asNumber: 64520 }),
          }),
        );
        assert.equal(missingOrigin.status, 403);
        assert.equal(await counted(id), 0);

        // The Origin gate precedes the cookie check on writes: an anonymous
        // request with a wrong or missing Origin is 403, never 401.
        const anonymousWrongOrigin = await handlers.add(
          post(JSON.stringify({ asNumber: 64520 }), {
            origin: "https://evil.example",
          }),
        );
        assert.equal(anonymousWrongOrigin.status, 403);
        assert.equal(
          (await anonymousWrongOrigin.json()).code,
          "origin_not_allowed",
        );
        const anonymousNoOrigin = await handlers.add(
          new Request(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ asNumber: 64520 }),
          }),
        );
        assert.equal(anonymousNoOrigin.status, 403);
        assert.equal(await counted(id), 0);

        const wrongType = await handlers.add(
          post(JSON.stringify({ asNumber: 64520 }), {
            token: session.token,
            contentType: "text/plain",
          }),
        );
        assert.equal(wrongType.status, 400);
        assert.equal(await counted(id), 0);

        const oversized = await handlers.add(
          post(JSON.stringify({ asNumber: 64520, pad: "x".repeat(9000) }), {
            token: session.token,
          }),
        );
        assert.equal(oversized.status, 413);
        assert.equal(oversized.headers.get("cache-control"), "no-store");
        assert.equal((await oversized.json()).code, "body_too_large");
        assert.equal(await counted(id), 0);

        // Reads keep working without an Origin header.
        assert.equal((await handlers.list(get(session.token))).status, 200);
        const malformed = await handlers.list(get("bad"));
        assert.equal(malformed.status, 401);
        assert.equal(malformed.headers.get("cache-control"), "no-store");
      },
    );

    await t.test(
      "infrastructure faults are sanitized and uncached",
      async () => {
        // Connection acquisition fails: the pool is closed before the handler runs.
        const deadPool = createPostgresPool({ ...config, searchPath: name });
        await deadPool.end();
        const deadStore = new PostgresIdentityStore(deadPool);
        const dead = catalogHandlers(() => ({
          asns: new PostgresUserAsns(deadStore),
          origin,
        }));
        const deadResponse = await dead.list(get(sessionA.token));
        assert.equal(deadResponse.status, 503);
        assert.equal(deadResponse.headers.get("cache-control"), "no-store");
        assert.equal((await deadResponse.json()).code, "unavailable");

        const broken = catalogHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        const response = await broken.list(get(sessionA.token));
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const text = await response.text();
        assert.ok(!text.includes("secret"));
        assert.ok(!text.includes("postgres://"));
        assert.equal(JSON.parse(text).code, "unavailable");

        const failingWrite = await broken.add(
          post(JSON.stringify({ asNumber: 64530 }), {
            token: sessionA.token,
          }),
        );
        assert.equal(failingWrite.status, 503);
        assert.ok(!(await failingWrite.text()).includes("secret"));
      },
    );
  } finally {
    await pool?.end();
    await admin.query("ROLLBACK");
    if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    admin.release();
    await root.end();
  }
});
