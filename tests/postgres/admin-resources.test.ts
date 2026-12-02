import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresAdmin } from "../../src/infra/db/admin";
import {
  parseTargetUserId,
  parseUserListQuery,
} from "../../src/modules/catalog/domain/admin";
import { adminHandlers } from "../../src/server/catalog/admin-http";
import {
  locationInvalidMessage,
  locationRetiredMessage,
} from "../../src/modules/catalog/messages";
import {
  fixture,
  invalid,
  noStore,
  waitsForApply,
} from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const origin = "https://admin.example";
const api = "https://admin.example/api/admin";
// Anything that could carry a credential, a factor seed, a recovery code, a
// session digest or a token must be absent from every admin response.
const forbiddenTerms = [
  "password",
  "ciphertext",
  "token",
  "recovery",
  "digest",
  "credential",
  "totp",
];
function assertNoSecrets(text: string) {
  for (const term of forbiddenTerms)
    assert.ok(
      !text.toLowerCase().includes(term),
      `admin response leaked "${term}"`,
    );
}

type Location = {
  countryCode: string | null;
  subdivisionCode: string | null;
  cityId: string | null;
  zipcodeId: string | null;
};

const noLocation: Location = {
  countryCode: null,
  subdivisionCode: null,
  cityId: null,
  zipcodeId: null,
};

type UserOptions = {
  email?: string;
  role?: "user" | "platform_admin";
  status?: "pending" | "active" | "disabled";
  verified?: boolean;
  deleted?: boolean;
  passwordHash?: string;
};

test("PostgreSQL admin resources", { timeout: 180_000 }, async (t) => {
  const root = createPostgresPool(config);
  const owner = await root.connect();
  const name = `admin_run_${randomUUID().replaceAll("-", "")}`;
  const schema = quoteSchema(name);
  let pool: Pool | undefined;
  let created = false;
  try {
    assert.match(
      (await owner.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    t.diagnostic(
      `Actual PostgreSQL: ${(await owner.query("SHOW server_version")).rows[0].server_version}`,
    );
    await owner.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await owner.query(`SET search_path TO ${schema}`);
    await migrateConnection(owner, name);
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const gateway = new PostgresAdmin(store);
    const handlers = adminHandlers(() => ({ admin: gateway, origin }));

    // Only the dictionary rows these cases need.
    await owner.query(
      "INSERT INTO countries VALUES ('US', 'United States'), ('CA', 'Canada'), ('DE', 'Germany')",
    );
    await owner.query(
      `INSERT INTO subdivisions (country_code, code, name) VALUES
           ('US', 'CA', 'California'),
           ('US', 'NY', 'New York'),
           ('CA', 'ON', 'Ontario'),
           ('DE', 'BY', 'Bayern')`,
    );

    async function user(options: UserOptions = {}): Promise<string> {
      const verified = options.verified ?? true;
      return (
        await owner.query(
          `INSERT INTO users
             (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source,deleted_at)
           VALUES ($1,$2,'argon2id',$3,$4,$5,$6,$7) RETURNING id`,
          [
            options.email ?? `${randomUUID()}@example.test`,
            // A distinctive value proves the directory never returns the column.
            options.passwordHash ?? `$argon2id$secret-${randomUUID()}`,
            options.status ?? "active",
            options.role ?? "user",
            verified ? new Date() : null,
            verified ? "email" : null,
            options.deleted ? new Date() : null,
          ],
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
    async function asn(userId: string, asNumber: number): Promise<string> {
      return (
        await owner.query(
          "INSERT INTO user_asns (user_id, as_number) VALUES ($1,$2) RETURNING id",
          [userId, asNumber],
        )
      ).rows[0].id as string;
    }
    async function prefix(
      userId: string,
      asnId: string,
      cidr: string,
    ): Promise<string> {
      return (
        await owner.query(
          `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at)
             VALUES ($1,$2,$3::cidr,false,'2026-01-02T03:04:05Z') RETURNING id`,
          [userId, asnId, cidr],
        )
      ).rows[0].id as string;
    }
    async function city(
      userId: string,
      countryCode: string,
      subdivisionCode: string | null,
      label: string,
    ): Promise<string> {
      return (
        await owner.query(
          `INSERT INTO cities (user_id, country_code, subdivision_code, name)
             VALUES ($1,$2,$3,$4) RETURNING id`,
          [userId, countryCode, subdivisionCode, label],
        )
      ).rows[0].id as string;
    }
    async function zipcode(
      userId: string,
      countryCode: string,
      subdivisionCode: string | null,
      cityId: string | null,
      code: string,
    ): Promise<string> {
      return (
        await owner.query(
          `INSERT INTO zipcodes
               (user_id, country_code, subdivision_code, city_id, code)
             VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [userId, countryCode, subdivisionCode, cityId, code],
        )
      ).rows[0].id as string;
    }
    const prefixRow = async (prefixId: string) => {
      const result = await owner.query(
        `SELECT canonical_cidr::text AS cidr, country_code, subdivision_code,
                city_id, zipcode_id, route_active, last_seen_at::text AS last_seen_at,
                user_id, user_asn_id, created_at::text AS created_at
           FROM prefixes WHERE id = $1`,
        [prefixId],
      );
      return result.rows[0];
    };
    const stored = async (prefixId: string): Promise<Location> => {
      const current = await prefixRow(prefixId);
      return {
        countryCode: current.country_code,
        subdivisionCode: current.subdivision_code,
        cityId: current.city_id,
        zipcodeId: current.zipcode_id,
      };
    };
    // Whole-table assertions: both helpers count every audit row, never only the
    // action under test, so a stray write of another action cannot hide.
    const auditCount = async (): Promise<number> =>
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM identity_audit_events",
        )
      ).rows[0].n;
    const auditsFor = async (prefixId: string) =>
      (
        await owner.query(
          `SELECT actor_user_id, target_user_id, action, metadata
             FROM identity_audit_events
            WHERE metadata->>'prefixId' = $1
            ORDER BY created_at`,
          [prefixId],
        )
      ).rows;

    const get = (url: string, token?: string) =>
      new Request(
        url,
        token
          ? { headers: { cookie: `geofeed_pg_session=${token}` } }
          : undefined,
      );
    const put = (
      userId: string,
      prefixId: string,
      body: unknown,
      options: { token?: string; origin?: string; contentType?: string } = {},
    ) => {
      const headers: Record<string, string> = {
        origin: options.origin ?? origin,
        "content-type": options.contentType ?? "application/json",
      };
      if (options.token) headers.cookie = `geofeed_pg_session=${options.token}`;
      return new Request(
        `${api}/users/${userId}/prefixes/${prefixId}/location`,
        {
          method: "PUT",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        },
      );
    };
    const users = (token?: string, query = "") =>
      handlers.users(get(`${api}/users${query}`, token));
    const resources = (token: string | undefined, userId: string) =>
      handlers.resources(
        get(`${api}/users/${userId}/resources`, token),
        userId,
      );
    const setLocation = (
      userId: string,
      prefixId: string,
      body: unknown,
      options?: Parameters<typeof put>[3],
    ) =>
      handlers.setLocation(
        put(userId, prefixId, body, options),
        userId,
        prefixId,
      );

    const adminId = await user({
      email: "admin@example.test",
      role: "platform_admin",
      passwordHash: "$argon2id$admin-secret-hash",
    });
    const targetId = await user({
      email: "target@example.test",
      passwordHash: "$argon2id$target-secret-hash",
    });
    const otherId = await user({
      email: "other@example.test",
      passwordHash: "$argon2id$other-secret-hash",
    });
    const adminSession = await full(adminId);
    const targetSession = await full(targetId);

    const targetAsn = await asn(targetId, 64500);
    const targetGoneAsn = await asn(targetId, 64501);
    const otherAsn = await asn(otherId, 64500);
    const targetPrefix = await prefix(targetId, targetAsn, "192.0.2.0/24");
    const targetBare = await prefix(targetId, targetAsn, "198.51.100.0/24");
    const targetGonePrefix = await prefix(
      targetId,
      targetGoneAsn,
      "203.0.113.0/24",
    );
    const otherPrefix = await prefix(otherId, otherAsn, "192.0.2.0/24");
    const targetCity = await city(targetId, "US", "CA", "Targetville");
    const targetZip = await zipcode(targetId, "US", "CA", targetCity, "90210");
    const adminCity = await city(adminId, "US", "CA", "Adminville");
    const otherCity = await city(otherId, "US", "CA", "Otherville");
    const fullLocation = {
      countryCode: "US",
      subdivisionCode: "CA",
      cityId: targetCity,
      zipcodeId: targetZip,
    };

    // Credential-adjacent rows that must never reach a directory or resource
    // response. The assertions below search the response text for these values.
    const recoveryDigest = "a".repeat(64);
    const tokenDigest = "b".repeat(64);
    const accountId = (
      await owner.query(
        "INSERT INTO mfa_accounts (user_id) VALUES ($1) RETURNING id",
        [targetId],
      )
    ).rows[0].id as string;
    await owner.query(
      `INSERT INTO mfa_credentials
         (user_id, key_id, ciphertext, enabled, last_verified_time_step)
       VALUES ($1, 'k1', 'secret-totp-ciphertext', true, 7)`,
      [targetId],
    );
    await owner.query(
      `INSERT INTO mfa_recovery_codes (user_id, credential_id, set_version, code_digest)
       VALUES ($1,$2,1,$3)`,
      [targetId, accountId, recoveryDigest],
    );
    await owner.query(
      `INSERT INTO identity_tokens (user_id, purpose, token_digest, auth_version, expires_at)
       VALUES ($1,'verify_email',$2,1,clock_timestamp() + interval '1 hour')`,
      [targetId, tokenDigest],
    );
    await owner.query(
      "UPDATE user_asns SET deleted_at = clock_timestamp() WHERE id = $1",
      [targetGoneAsn],
    );

    await t.test(
      "the directory query and target id accept only strict shapes",
      () => {
        assert.equal(parseTargetUserId(targetId), targetId);
        for (const value of [
          "not-a-uuid",
          targetId.toUpperCase(),
          "",
          42,
          null,
        ])
          invalid(() => parseTargetUserId(value));

        const query = (search: string) =>
          parseUserListQuery(new URL(`${api}/users${search}`));
        assert.deepEqual(query(""), { limit: 50, after: null, search: null });
        assert.deepEqual(query("?limit=0"), {
          limit: 1,
          after: null,
          search: null,
        });
        assert.deepEqual(query("?limit=500"), {
          limit: 200,
          after: null,
          search: null,
        });
        assert.deepEqual(
          query("?after=alice%40example.test&search=Alice%40Example.test"),
          {
            limit: 50,
            after: "alice@example.test",
            search: "alice@example.test",
          },
        );
        // A bare fragment is a valid search term; a cursor must be a whole,
        // already-normalized address.
        assert.deepEqual(query("?search=ali"), {
          limit: 50,
          after: null,
          search: "ali",
        });
        for (const search of [
          "?limit=01",
          "?limit=-1",
          "?limit=1.5",
          "?limit=1&limit=2",
          "?after=alice%40example.test&after=alice%40example.test",
          "?search=ali&search=bob",
          "?after=alice",
          "?after=Alice%40Example.test",
          "?after=" + "a".repeat(250) + "%40example.test",
          "?search=",
          "?search=ali%20ce",
          "?unknown=1",
        ])
          invalid(() => query(search));
      },
    );

    await t.test(
      "the directory is a keyset page of safe account fields and nothing else",
      async () => {
        // Membership: a soft-deleted account is gone from the directory, while a
        // disabled one is still an account an administrator must be able to find.
        const goneId = await user({
          email: "gone@example.test",
          deleted: true,
        });
        const offId = await user({
          email: "off@example.test",
          status: "disabled",
        });
        const response = await users(adminSession.token, "?limit=200");
        assert.equal(response.status, 200);
        noStore(response);
        const text = await response.text();
        assertNoSecrets(text);
        // The seeded credential, factor, recovery and token values are absent
        // as well, not only their column names.
        for (const secret of [
          "admin-secret-hash",
          "target-secret-hash",
          "other-secret-hash",
          "secret-totp-ciphertext",
          recoveryDigest,
          tokenDigest,
        ])
          assert.ok(!text.includes(secret), `leaked ${secret}`);
        const page = JSON.parse(text).data as {
          users: Record<string, unknown>[];
          nextAfter: string | null;
        };
        assert.ok(page.users.length >= 3);
        const directoryIds = page.users.map((row) => String(row.id));
        assert.ok(
          !directoryIds.includes(goneId),
          "soft-deleted account listed",
        );
        assert.ok(directoryIds.includes(offId), "disabled account missing");
        assert.equal(
          page.users.find((row) => row.id === offId)?.status,
          "disabled",
        );
        for (const row of page.users)
          assert.deepEqual(Object.keys(row).sort(), [
            "createdAt",
            "email",
            "emailVerifiedAt",
            "id",
            "role",
            "status",
          ]);
        const target = page.users.find((row) => row.id === targetId);
        assert.deepEqual(target, {
          id: targetId,
          email: "target@example.test",
          role: "user",
          status: "active",
          emailVerifiedAt: target!.emailVerifiedAt,
          createdAt: target!.createdAt,
        });
        assert.match(String(target!.createdAt), /^\d{4}-\d{2}-\d{2}T/);
        // Emails sort the page, which is what makes the cursor meaningful.
        const emails = page.users.map((row) => String(row.email));
        assert.deepEqual(emails, [...emails].sort());
      },
    );

    await t.test(
      "keyset pages walk a filtered directory without gaps or repeats",
      async () => {
        const emails = [
          "page-a@example.test",
          "page-b@example.test",
          "page-c@example.test",
          "page-d@example.test",
        ];
        for (const email of emails) await user({ email });

        const first = await users(adminSession.token, "?search=page-&limit=2");
        assert.equal(first.status, 200);
        noStore(first);
        const page1 = (await first.json()).data as {
          users: { id: string; email: string }[];
          nextAfter: string | null;
        };
        assert.deepEqual(
          page1.users.map((row) => row.email),
          emails.slice(0, 2),
        );
        assert.equal(page1.nextAfter, emails[1]);

        const second = await users(
          adminSession.token,
          `?search=page-&limit=2&after=${encodeURIComponent(page1.nextAfter!)}`,
        );
        assert.equal(second.status, 200);
        const page2 = (await second.json()).data as {
          users: { id: string; email: string }[];
          nextAfter: string | null;
        };
        assert.deepEqual(
          page2.users.map((row) => row.email),
          emails.slice(2),
        );
        assert.equal(page2.nextAfter, null);

        const seen = [...page1.users, ...page2.users].map((row) => row.id);
        assert.equal(new Set(seen).size, emails.length);

        // The search is a prefix test, normalized like a stored address, and it
        // never widens into a full-table read.
        const upper = await users(adminSession.token, "?search=PAGE-B");
        const upperBody = (await upper.json()).data as {
          users: { id: string; email: string }[];
          nextAfter: string | null;
        };
        assert.deepEqual(
          upperBody.users.map((row) => row.email),
          ["page-b@example.test"],
        );
        const wildcard = await users(adminSession.token, "?search=%25");
        // `%` is a legal local-part character and the server compares an exact
        // prefix, so it cannot widen the match the way LIKE would.
        assert.equal(wildcard.status, 200);
        assert.deepEqual((await wildcard.json()).data.users, []);
        const unknown = await users(adminSession.token, "?cursor=page-a");
        assert.equal(unknown.status, 400);
      },
    );

    await t.test(
      "a non-administrator is refused by every admin endpoint",
      async () => {
        for (const response of [
          await users(targetSession.token),
          await resources(targetSession.token, targetId),
          await setLocation(targetId, targetPrefix, fullLocation, {
            token: targetSession.token,
          }),
        ]) {
          assert.equal(response.status, 403);
          noStore(response);
          const text = await response.text();
          assert.equal(JSON.parse(text).code, "forbidden");
          assert.ok(!text.includes("target@example.test"));
        }
        assert.deepEqual(await stored(targetPrefix), noLocation);
        assert.equal(await auditCount(), 0);

        // A limited administrator session is not an administrator session.
        const limited = await store.issueSession(
          adminId,
          "password_verified",
          fixture,
        );
        const limitedResponse = await users(limited.token);
        assert.equal(limitedResponse.status, 403);
        noStore(limitedResponse);
        assert.equal((await limitedResponse.json()).code, "forbidden");
      },
    );

    await t.test("removing the role denies the very next call", async () => {
      assert.equal((await users(adminSession.token)).status, 200);
      assert.equal((await resources(adminSession.token, targetId)).status, 200);
      await owner.query("UPDATE users SET role = 'user' WHERE id = $1", [
        adminId,
      ]);
      const denied = await users(adminSession.token);
      assert.equal(denied.status, 403);
      noStore(denied);
      assert.equal((await denied.json()).code, "forbidden");
      assert.equal((await resources(adminSession.token, targetId)).status, 403);
      assert.equal(
        (
          await setLocation(targetId, targetPrefix, fullLocation, {
            token: adminSession.token,
          })
        ).status,
        403,
      );
      assert.deepEqual(await stored(targetPrefix), noLocation);
      assert.equal(await auditCount(), 0);
      await owner.query(
        "UPDATE users SET role = 'platform_admin' WHERE id = $1",
        [adminId],
      );
      assert.equal((await users(adminSession.token)).status, 200);
    });

    await t.test(
      "a target's resources are exactly that account's, with its own dictionaries",
      async () => {
        const response = await resources(adminSession.token, targetId);
        assert.equal(response.status, 200);
        noStore(response);
        const text = await response.text();
        assertNoSecrets(text);
        for (const secret of ["secret-totp-ciphertext", recoveryDigest])
          assert.ok(!text.includes(secret));
        const data = JSON.parse(text).data as {
          asns: {
            id: string;
            asNumber: number;
            publicId: string;
            revision: number;
            status: string;
            deletedAt: string | null;
          }[];
          prefixes: { id: string; userAsnId: string; cidr: string }[];
          cities: { id: string }[];
          zipcodes: { id: string }[];
        };
        // The soft-deleted ASN record is still listed — the operator has to be able
        // to tell it from the live one — while the prefixes under it are not part
        // of the target's live resources and stay joined out.
        assert.deepEqual(
          data.asns.map((row) => row.id),
          [targetAsn, targetGoneAsn],
        );
        assert.equal(data.asns[0].asNumber, 64500);
        assert.match(data.asns[0].publicId, /^f_/);
        assert.equal(data.asns[0].deletedAt, null);
        assert.equal(data.asns[1].asNumber, 64501);
        assert.equal(typeof data.asns[1].deletedAt, "string");
        assert.deepEqual(
          data.prefixes.map((row) => row.id),
          [targetPrefix, targetBare],
        );
        assert.equal(data.prefixes[0].userAsnId, targetAsn);
        assert.deepEqual(
          data.cities.map((row) => row.id),
          [targetCity],
        );
        assert.deepEqual(
          data.zipcodes.map((row) => row.id),
          [targetZip],
        );
        // Nothing from the other account leaked into the answer.
        for (const foreign of [
          otherId,
          otherAsn,
          otherPrefix,
          otherCity,
          targetGonePrefix,
        ])
          assert.ok(!text.includes(foreign), `leaked ${foreign}`);

        // The administrator's own resources are never substituted for the
        // target's: the admin only owns one city and no ASN.
        const own = await resources(adminSession.token, adminId);
        assert.equal(own.status, 200);
        const ownData = (await own.json()).data as {
          asns: unknown[];
          cities: { id: string }[];
        };
        assert.deepEqual(ownData.asns, []);
        assert.deepEqual(
          ownData.cities.map((row) => row.id),
          [adminCity],
        );
      },
    );

    await t.test(
      "unknown and soft-deleted targets answer one identical 404",
      async () => {
        const unknownId = randomUUID();
        const goneId = await user({ deleted: true });
        const responses = [
          await resources(adminSession.token, unknownId),
          await resources(adminSession.token, goneId),
          await setLocation(unknownId, targetPrefix, fullLocation, {
            token: adminSession.token,
          }),
          await setLocation(goneId, targetPrefix, fullLocation, {
            token: adminSession.token,
          }),
        ];
        for (const response of responses) {
          assert.equal(response.status, 404);
          noStore(response);
        }
        const bodies = await Promise.all(
          responses.map((response) => response.text()),
        );
        assert.equal(new Set(bodies).size, 1);
        assert.equal(JSON.parse(bodies[0]).code, "not_found");
        assert.deepEqual(await stored(targetPrefix), noLocation);
        assert.equal(await auditCount(), 0);
        // A malformed target id is a 400, after the cookie check.
        assert.equal(
          (await resources(adminSession.token, "not-a-uuid")).status,
          400,
        );
      },
    );

    await t.test(
      "a disabled or unverified target stays readable but refuses annotation",
      async () => {
        const disabledId = await user({ status: "disabled" });
        const unverifiedId = await user({ verified: false });
        const disabledAsn = await asn(disabledId, 64510);
        const disabledPrefix = await prefix(
          disabledId,
          disabledAsn,
          "198.18.0.0/24",
        );
        const disabledCity = await city(
          disabledId,
          "US",
          "CA",
          "Disabledville",
        );
        const trail = await auditCount();

        // Inspection is the point of this surface: an account that cannot sign
        // in is exactly the one an operator has to look at, so the read answers
        // with its rows rather than a 403.
        for (const targetUserId of [disabledId, unverifiedId]) {
          const response = await resources(adminSession.token, targetUserId);
          assert.equal(response.status, 200);
          noStore(response);
          assert.equal((await response.json()).code, 0);
        }
        const readable = (await (
          await resources(adminSession.token, disabledId)
        ).json()) as {
          data: { asns: { id: string }[]; cities: { id: string }[] };
        };
        assert.deepEqual(
          readable.data.asns.map((row) => row.id),
          [disabledAsn],
        );
        assert.deepEqual(
          readable.data.cities.map((row) => row.id),
          [disabledCity],
        );

        // The write scope requires an active, verified target, so both answer
        // 403 and leave neither a row nor an audit behind.
        for (const targetUserId of [disabledId, unverifiedId]) {
          const response = await setLocation(
            targetUserId,
            disabledPrefix,
            fullLocation,
            { token: adminSession.token },
          );
          assert.equal(response.status, 403);
          noStore(response);
          assert.equal((await response.json()).code, "forbidden");
        }
        assert.deepEqual(await stored(disabledPrefix), noLocation);
        assert.equal(await auditCount(), trail);
      },
    );

    await t.test(
      "an annotation change stores the row and one audit event together",
      async () => {
        const before = await prefixRow(targetPrefix);
        const asnBefore = (
          await owner.query(
            `SELECT public_id, revision, status, updated_at::text AS updated_at
               FROM user_asns WHERE id = $1`,
            [targetAsn],
          )
        ).rows[0];

        const response = await setLocation(
          targetId,
          targetPrefix,
          fullLocation,
          { token: adminSession.token },
        );
        assert.equal(response.status, 200);
        noStore(response);
        const body = await response.json();
        assert.equal(body.code, 0);
        assert.deepEqual(body.data.prefix, {
          id: targetPrefix,
          userAsnId: targetAsn,
          cidr: "192.0.2.0/24",
          countryCode: "US",
          subdivisionCode: "CA",
          subdivisionRetired: false,
          cityId: targetCity,
          zipcodeId: targetZip,
        });
        assert.deepEqual(await stored(targetPrefix), {
          countryCode: "US",
          subdivisionCode: "CA",
          cityId: targetCity,
          zipcodeId: targetZip,
        });

        // Only the four location columns move in the prefix row: the network, its
        // route state, ownership and creation time stay put. The ASN record moves
        // exactly one field — its revision, the input version a generation
        // compares when it completes — so a job enqueued before this write cannot
        // publish, while nothing else about the record changes.
        const after = await prefixRow(targetPrefix);
        assert.equal(after.cidr, before.cidr);
        assert.equal(after.route_active, before.route_active);
        assert.equal(after.last_seen_at, before.last_seen_at);
        assert.equal(after.user_id, before.user_id);
        assert.equal(after.user_asn_id, before.user_asn_id);
        assert.equal(after.created_at, before.created_at);
        const asnAfter = (
          await owner.query(
            `SELECT public_id, revision, status, updated_at::text AS updated_at
               FROM user_asns WHERE id = $1`,
            [targetAsn],
          )
        ).rows[0];
        assert.equal(asnAfter.public_id, asnBefore.public_id);
        assert.equal(asnAfter.status, asnBefore.status);
        assert.equal(asnAfter.updated_at, asnBefore.updated_at);
        assert.equal(Number(asnAfter.revision), Number(asnBefore.revision) + 1);

        const events = await auditsFor(targetPrefix);
        assert.equal(events.length, 1);
        // Whole-table, not just this action: a second audit row of any other
        // action would fail here.
        assert.equal(await auditCount(), 1);
        assert.equal(events[0].actor_user_id, adminId);
        assert.equal(events[0].target_user_id, targetId);
        assert.equal(events[0].action, "admin_prefix_location");
        assert.deepEqual(events[0].metadata, {
          prefixId: targetPrefix,
          cidr: "192.0.2.0/24",
          changed: true,
          before: noLocation,
          after: fullLocation,
        });

        // A second edit names the first result as the new "before" and an empty
        // body clears the four fields.
        const replaced = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "CA", subdivisionCode: "ON" },
          { token: adminSession.token },
        );
        assert.equal(replaced.status, 200);
        const cleared = await setLocation(
          targetId,
          targetPrefix,
          {},
          {
            token: adminSession.token,
          },
        );
        assert.equal(cleared.status, 200);
        assert.deepEqual((await cleared.json()).data.prefix, {
          id: targetPrefix,
          userAsnId: targetAsn,
          cidr: "192.0.2.0/24",
          ...noLocation,
          subdivisionRetired: false,
        });
        assert.deepEqual(await stored(targetPrefix), noLocation);
        const trail = await auditsFor(targetPrefix);
        assert.equal(trail.length, 3);
        assert.deepEqual(trail[1].metadata, {
          prefixId: targetPrefix,
          cidr: "192.0.2.0/24",
          changed: true,
          before: fullLocation,
          after: {
            countryCode: "CA",
            subdivisionCode: "ON",
            cityId: null,
            zipcodeId: null,
          },
        });
        assert.deepEqual(trail[2].metadata, {
          prefixId: targetPrefix,
          cidr: "192.0.2.0/24",
          changed: true,
          before: {
            countryCode: "CA",
            subdivisionCode: "ON",
            cityId: null,
            zipcodeId: null,
          },
          after: noLocation,
        });

        // Repeating the same location writes nothing new but is still audited;
        // `changed: false` says so instead of leaving the reader to diff the
        // snapshots.
        assert.equal(
          (
            await setLocation(
              targetId,
              targetPrefix,
              {},
              {
                token: adminSession.token,
              },
            )
          ).status,
          200,
        );
        const repeated = await auditsFor(targetPrefix);
        assert.equal(repeated.length, 4);
        assert.deepEqual(repeated[3].metadata, {
          prefixId: targetPrefix,
          cidr: "192.0.2.0/24",
          changed: false,
          before: noLocation,
          after: noLocation,
        });
      },
    );

    await t.test(
      "invalid or foreign annotations write no row and no audit event",
      async () => {
        assert.equal(
          (
            await setLocation(targetId, targetPrefix, fullLocation, {
              token: adminSession.token,
            })
          ).status,
          200,
        );
        const current = await stored(targetPrefix);
        const trail = await auditCount();

        // A field without a country mirrors the database CHECK: 400, no write.
        for (const body of [
          { cityId: targetCity },
          { subdivisionCode: "CA" },
          { zipcodeId: targetZip },
        ]) {
          const response = await setLocation(targetId, targetPrefix, body, {
            token: adminSession.token,
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          assert.equal((await response.json()).code, "invalid_request");
        }

        // The administrator may only compose the TARGET's private entries; the
        // admin's own city is as foreign as another account's.
        const foreignCity = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US", subdivisionCode: "CA", cityId: adminCity },
          { token: adminSession.token },
        );
        const unknownCity = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US", subdivisionCode: "CA", cityId: randomUUID() },
          { token: adminSession.token },
        );
        assert.equal(foreignCity.status, 404);
        assert.equal(unknownCity.status, 404);
        noStore(foreignCity);
        noStore(unknownCity);
        const foreignBody = await foreignCity.text();
        assert.equal(foreignBody, await unknownCity.text());
        assert.equal(JSON.parse(foreignBody).code, "not_found");
        assert.ok(!foreignBody.includes(adminCity));
        assert.ok(!foreignBody.includes(adminId));

        const foreignZipcode = await setLocation(
          targetId,
          targetPrefix,
          {
            countryCode: "US",
            subdivisionCode: "CA",
            cityId: targetCity,
            zipcodeId: randomUUID(),
          },
          { token: adminSession.token },
        );
        assert.equal(foreignZipcode.status, 404);
        // A mismatched hierarchy is a 400, not an ownership answer, and it
        // carries no reason: only the retired refusal has one.
        const mismatch = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US", subdivisionCode: "NY", cityId: targetCity },
          { token: adminSession.token },
        );
        assert.equal(mismatch.status, 400);
        assert.deepEqual(await mismatch.json(), {
          code: "invalid_request",
          message: locationInvalidMessage,
        });

        // Unknown and foreign prefixes are one identical 404, and a malformed id
        // is a 400 after authentication.
        const foreignPrefix = await setLocation(
          targetId,
          otherPrefix,
          fullLocation,
          { token: adminSession.token },
        );
        const unknownPrefix = await setLocation(
          targetId,
          randomUUID(),
          fullLocation,
          { token: adminSession.token },
        );
        assert.equal(foreignPrefix.status, 404);
        assert.equal(unknownPrefix.status, 404);
        const prefixBody = await foreignPrefix.text();
        assert.equal(prefixBody, await unknownPrefix.text());
        assert.ok(!prefixBody.includes(otherPrefix));
        assert.equal(
          (
            await setLocation(targetId, "not-a-uuid", fullLocation, {
              token: adminSession.token,
            })
          ).status,
          400,
        );

        assert.deepEqual(await stored(targetPrefix), current);
        assert.deepEqual(await stored(otherPrefix), noLocation);
        assert.equal(await auditCount(), trail);
      },
    );

    await t.test(
      "the business write and its audit commit or roll back together",
      async () => {
        const before = await stored(targetPrefix);
        const trail = await auditCount();
        await owner.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT admin_audit_failure CHECK (action <> 'admin_prefix_location') NOT VALID",
        );
        try {
          const response = await setLocation(
            targetId,
            targetPrefix,
            { countryCode: "US", subdivisionCode: "NY" },
            { token: adminSession.token },
          );
          // The audit insert fails inside the transaction; the fault is
          // sanitized and the business write must not survive it.
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.equal(JSON.parse(text).code, "unavailable");
          assert.ok(!text.includes("admin_audit_failure"));
          assert.deepEqual(await stored(targetPrefix), before);
          assert.equal(await auditCount(), trail);
        } finally {
          await owner.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT admin_audit_failure",
          );
        }
        // The same write succeeds once the audit table accepts the action.
        assert.equal(
          (
            await setLocation(
              targetId,
              targetPrefix,
              { countryCode: "US", subdivisionCode: "NY" },
              { token: adminSession.token },
            )
          ).status,
          200,
        );
        assert.equal(await auditCount(), trail + 1);
      },
    );

    await t.test(
      "weak sessions, foreign origins and oversized bodies never write",
      async () => {
        const before = await stored(targetPrefix);
        const trail = await auditCount();
        const expectBlocked = async (response: Response, status: number) => {
          assert.equal(response.status, status);
          noStore(response);
          assert.deepEqual(await stored(targetPrefix), before);
          assert.equal(await auditCount(), trail);
        };

        await expectBlocked(await users(undefined), 401);
        await expectBlocked(await users("bad"), 401);
        // Authentication precedes validation: an anonymous caller with a bad
        // query still gets 401, never a 400 shape oracle.
        await expectBlocked(await users(undefined, "?cursor=1"), 401);

        // Each weak-session case owns its administrator so the fixtures used by
        // the later cases keep a valid session.
        const staleAdminId = await user({ role: "platform_admin" });
        const fresh = await full(staleAdminId);
        await owner.query(
          "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1",
          [staleAdminId],
        );
        await expectBlocked(await users(fresh.token), 401);
        await expectBlocked(
          await setLocation(
            targetId,
            targetPrefix,
            { countryCode: "US" },
            { token: fresh.token },
          ),
          401,
        );

        const disabledAdminId = await user({ role: "platform_admin" });
        const disabled = await full(disabledAdminId);
        await owner.query(
          "UPDATE users SET status = 'disabled' WHERE id = $1",
          [disabledAdminId],
        );
        await expectBlocked(await users(disabled.token), 401);

        const deletedAdminId = await user({ role: "platform_admin" });
        const deleted = await full(deletedAdminId);
        await owner.query(
          "UPDATE users SET deleted_at = clock_timestamp() WHERE id = $1",
          [deletedAdminId],
        );
        await expectBlocked(await users(deleted.token), 401);

        const revokedAdminId = await user({ role: "platform_admin" });
        const revoked = await full(revokedAdminId);
        assert.equal(await store.revokeCurrentSession(revoked.token), true);
        await expectBlocked(await users(revoked.token), 401);

        // Origin is checked before the cookie, so an anonymous browser write
        // from an unexpected site is a 403 and not a 401.
        const wrongOrigin = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US" },
          { origin: "https://evil.example" },
        );
        await expectBlocked(wrongOrigin, 403);
        assert.equal((await wrongOrigin.json()).code, "origin_not_allowed");
        const missingOrigin = await handlers.setLocation(
          new Request(
            `${api}/users/${targetId}/prefixes/${targetPrefix}/location`,
            {
              method: "PUT",
              headers: {
                cookie: `geofeed_pg_session=${adminSession.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ countryCode: "US" }),
            },
          ),
          targetId,
          targetPrefix,
        );
        assert.equal(missingOrigin.status, 403);

        const wrongType = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US" },
          { token: adminSession.token, contentType: "text/plain" },
        );
        await expectBlocked(wrongType, 400);
        const notJson = await setLocation(targetId, targetPrefix, "{not json", {
          token: adminSession.token,
        });
        await expectBlocked(notJson, 400);
        const oversize = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US", pad: "x".repeat(9000) },
          { token: adminSession.token },
        );
        await expectBlocked(oversize, 413);
        assert.equal((await oversize.json()).code, "body_too_large");
        const extraField = await setLocation(
          targetId,
          targetPrefix,
          { countryCode: "US", userId: otherId },
          { token: adminSession.token },
        );
        await expectBlocked(extraField, 400);

        // The same write with the exact origin and a valid body succeeds, which
        // proves the rejections above were the gates and not the payload.
        assert.equal(
          (
            await setLocation(
              targetId,
              targetPrefix,
              { countryCode: "US", subdivisionCode: "CA" },
              { token: adminSession.token },
            )
          ).status,
          200,
        );
      },
    );

    await t.test(
      "an administrator keeps a stored retired code and cannot choose one",
      async () => {
        // Epic 10 story 3 on the administrator's surface: the same save rule as
        // the owner's, and the same marks in the target's resources. HK-NKT and
        // the whole of AN are retired; the target's rows hold them from before.
        await owner.query(
          `INSERT INTO countries (code, name, retired_at) VALUES
             ('HK', 'Hong Kong', NULL),
             ('AN', 'Netherlands Antilles', clock_timestamp())`,
        );
        await owner.query(
          `INSERT INTO subdivisions (country_code, code, name, retired_at) VALUES
             ('HK', 'KKC', 'Kowloon City', NULL),
             ('HK', 'NKT', 'Kwai Tsing District', clock_timestamp()),
             ('AN', 'CU', 'Curaçao', NULL)`,
        );
        const holder = await user();
        const record = await asn(holder, 64520);
        const onNkt = await prefix(holder, record, "100.64.1.0/24");
        const inAn = await prefix(holder, record, "100.64.2.0/24");
        const plain = await prefix(holder, record, "100.64.3.0/24");
        await owner.query(
          "UPDATE prefixes SET country_code = 'HK', subdivision_code = 'NKT' WHERE id = $1",
          [onNkt],
        );
        await owner.query(
          "UPDATE prefixes SET country_code = 'AN', subdivision_code = 'CU' WHERE id = $1",
          [inAn],
        );
        const kwaiChung = await city(holder, "HK", "NKT", "Kwai Chung");
        const kwaiChungZip = await zipcode(
          holder,
          "HK",
          "NKT",
          kwaiChung,
          "999077",
        );
        const kowloon = await city(holder, "HK", "KKC", "Kowloon");

        // The resources mark every stored retired subdivision, and only those.
        const read = async () =>
          (await (await resources(adminSession.token, holder)).json()).data as {
            prefixes: { id: string; subdivisionRetired: boolean }[];
            cities: { id: string; subdivisionRetired: boolean }[];
            zipcodes: { id: string; subdivisionRetired: boolean }[];
          };
        const marks = (rows: { id: string; subdivisionRetired: boolean }[]) =>
          Object.fromEntries(
            rows.map((row) => [row.id, row.subdivisionRetired]),
          );
        const first = await read();
        assert.deepEqual(marks(first.prefixes), {
          [onNkt]: true,
          [inAn]: false,
          [plain]: false,
        });
        assert.deepEqual(marks(first.cities), {
          [kwaiChung]: true,
          [kowloon]: false,
        });
        assert.deepEqual(marks(first.zipcodes), { [kwaiChungZip]: true });

        // Keeping the stored code while the city changes is an ordinary,
        // audited save, and the answer keeps the mark.
        const trail = await auditCount();
        const kept = await setLocation(
          holder,
          onNkt,
          {
            countryCode: "HK",
            subdivisionCode: "NKT",
            cityId: kwaiChung,
            zipcodeId: kwaiChungZip,
          },
          { token: adminSession.token },
        );
        assert.equal(kept.status, 200);
        assert.deepEqual((await kept.json()).data.prefix, {
          id: onNkt,
          userAsnId: record,
          cidr: "100.64.1.0/24",
          countryCode: "HK",
          subdivisionCode: "NKT",
          subdivisionRetired: true,
          cityId: kwaiChung,
          zipcodeId: kwaiChungZip,
        });
        const keptCountry = await setLocation(
          holder,
          inAn,
          { countryCode: "AN" },
          { token: adminSession.token },
        );
        assert.equal(keptCountry.status, 200);
        assert.equal(await auditCount(), trail + 2);

        // Newly choosing one is a 400 with its own reason and sentence: no
        // write, no audit.
        for (const [prefixId, body] of [
          [plain, { countryCode: "HK", subdivisionCode: "NKT" }],
          [plain, { countryCode: "AN", subdivisionCode: "CU" }],
          [onNkt, { countryCode: "AN" }],
          [inAn, { countryCode: "HK", subdivisionCode: "NKT" }],
        ] as [string, Record<string, unknown>][]) {
          const location = await stored(prefixId);
          const response = await setLocation(holder, prefixId, body, {
            token: adminSession.token,
          });
          assert.equal(response.status, 400, JSON.stringify(body));
          noStore(response);
          assert.deepEqual(await response.json(), {
            code: "invalid_request",
            reason: "retired_code",
            message: locationRetiredMessage,
          });
          assert.deepEqual(await stored(prefixId), location);
        }
        assert.equal(await auditCount(), trail + 2);

        // Changing the subdivision takes the mark away, and the code cannot be
        // chosen again afterwards.
        const changed = await setLocation(
          holder,
          onNkt,
          { countryCode: "HK", subdivisionCode: "KKC", cityId: kowloon },
          { token: adminSession.token },
        );
        assert.equal(changed.status, 200);
        assert.equal(
          (await changed.json()).data.prefix.subdivisionRetired,
          false,
        );
        const back = await setLocation(
          holder,
          onNkt,
          { countryCode: "HK", subdivisionCode: "NKT" },
          { token: adminSession.token },
        );
        assert.equal(back.status, 400);
        assert.deepEqual(await back.json(), {
          code: "invalid_request",
          reason: "retired_code",
          message: locationRetiredMessage,
        });
        assert.deepEqual(marks((await read()).prefixes), {
          [onNkt]: false,
          [inAn]: false,
          [plain]: false,
        });
        assert.equal(await auditCount(), trail + 3);
      },
    );

    await t.test(
      "a change waits for a dictionary apply to commit, then saves",
      async () => {
        // An apply holds the dictionary lock exclusive: the administrator's
        // change queues on it like the owner's save, and lands once it is gone.
        const holder = await user();
        const record = await asn(holder, 64521);
        const prefixId = await prefix(holder, record, "100.64.4.0/24");
        const trail = await auditCount();
        const saved = await waitsForApply(owner, () =>
          setLocation(
            holder,
            prefixId,
            { countryCode: "US", subdivisionCode: "NY" },
            { token: adminSession.token },
          ),
        );
        assert.equal(saved.status, 200);
        assert.deepEqual(await stored(prefixId), {
          countryCode: "US",
          subdivisionCode: "NY",
          cityId: null,
          zipcodeId: null,
        });
        assert.equal(await auditCount(), trail + 1);
      },
    );

    await t.test(
      "infrastructure faults are sanitized and uncached",
      async () => {
        const deadPool = createPostgresPool({ ...config, searchPath: name });
        await deadPool.end();
        const dead = adminHandlers(() => ({
          admin: new PostgresAdmin(new PostgresIdentityStore(deadPool)),
          origin,
        }));
        for (const response of [
          await dead.users(
            new Request(`${api}/users`, {
              headers: { cookie: `geofeed_pg_session=${adminSession.token}` },
            }),
          ),
          await dead.resources(
            new Request(`${api}/users/${targetId}/resources`, {
              headers: { cookie: `geofeed_pg_session=${adminSession.token}` },
            }),
            targetId,
          ),
        ]) {
          assert.equal(response.status, 503);
          noStore(response);
          assert.equal((await response.json()).code, "unavailable");
        }

        const broken = adminHandlers(() => {
          throw new Error("postgres://secret-password@private-host");
        });
        for (const response of [
          await broken.users(new Request(`${api}/users`)),
          await broken.resources(new Request(`${api}/users/x`), targetId),
          await broken.setLocation(
            put(targetId, targetPrefix, fullLocation),
            targetId,
            targetPrefix,
          ),
        ]) {
          assert.equal(response.status, 503);
          noStore(response);
          const text = await response.text();
          assert.ok(!text.includes("secret"));
          assert.ok(!text.includes("postgres://"));
          assert.equal(JSON.parse(text).code, "unavailable");
        }
      },
    );
  } finally {
    await pool?.end();
    await owner.query("ROLLBACK");
    if (created) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    owner.release();
    await root.end();
  }
});
