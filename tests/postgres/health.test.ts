import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  buildNewestMigration,
  healthReport,
  schemaStatus,
} from "../../src/infra/db/health";
import { quoteSchema } from "../../src/infra/db/migrate";
import { testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");

/*
 * `/api/health` is up only when PostgreSQL answers and its schema is at least
 * as new as the newest migration this build was built with. One subtest per row
 * of the plan's I/O matrix that PostgreSQL can answer, each against its own
 * scratch schema reached through `search_path`, the way production reaches
 * `public`. The "behind" rows are the deploy's rollback trigger.
 */
test("PostgreSQL health: schema status", { timeout: 120_000 }, async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const schemas: string[] = [];
  let pool: Pool | undefined;

  // A bare schema: no journal table unless the caller makes one.
  async function bareSchema(label: string): Promise<string> {
    const name = `${label}_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${quoteSchema(name)}`);
    schemas.push(name);
    return name;
  }
  async function on(name: string): Promise<PoolClient> {
    await admin.query(`SET search_path TO ${quoteSchema(name)}`);
    return admin;
  }

  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    const migrated = await testSchema(admin, "health_run");
    schemas.push(migrated);

    await t.test("the build's newest migration is the journal's last entry", () => {
      const journal = JSON.parse(
        readFileSync(resolve(process.cwd(), "drizzle/meta/_journal.json"), "utf8"),
      ) as { entries: { when: number }[] };
      assert.equal(buildNewestMigration, journal.entries.at(-1)?.when);
      assert.ok(Number.isSafeInteger(buildNewestMigration));
    });

    await t.test("healthy: newest applied equals the build's newest", async () => {
      assert.equal(await schemaStatus(await on(migrated)), "current");
      assert.equal(
        await schemaStatus(await on(migrated), buildNewestMigration),
        "current",
      );
    });

    await t.test("a pool on the schema answers the same as a client", async () => {
      pool = createPostgresPool(
        readPostgresConfig(process.env, "test", { searchPath: migrated }),
      );
      assert.equal(await schemaStatus(pool), "current");
    });

    await t.test("schema ahead of the build counts as current", async () => {
      assert.equal(
        await schemaStatus(await on(migrated), buildNewestMigration - 1),
        "current",
      );
    });

    await t.test("schema behind the build is behind", async () => {
      assert.equal(
        await schemaStatus(await on(migrated), buildNewestMigration + 1),
        "behind",
      );
    });

    await t.test("an empty journal table is behind", async () => {
      const name = await bareSchema("health_empty");
      await admin.query(`CREATE TABLE ${quoteSchema(name)}."__drizzle_migrations" (
        id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE
      )`);
      assert.equal(await schemaStatus(await on(name)), "behind");
    });

    await t.test("a database never migrated is behind", async () => {
      const name = await bareSchema("health_never");
      assert.equal(await schemaStatus(await on(name)), "behind");
    });

    await t.test("any other failure propagates", async () => {
      const refused = Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      });
      const down = {
        query: async () => {
          throw refused;
        },
      } as unknown as Pick<PoolClient, "query">;
      await assert.rejects(schemaStatus(down), (error) => error === refused);
    });

    // The route's answer, row by row of the matrix: `healthReport` is what
    // `GET /api/health` returns. The probes run `schemaStatus` on the single
    // admin client switched to each scratch schema (`on()`); that a `Pool`, the
    // shape the route passes, answers the same is the "a pool on the schema"
    // subtest above.
    const uptime = () => 42;
    // A config check that passes, as `getConfig()` does on a valid config.
    const validConfig = () => {};
    const up = (name: string, expected?: number) => async () =>
      schemaStatus(await on(name), expected);
    const behindBody = { ok: false, db: "up", schema: "behind", uptime: 42 };
    const downBody = { ok: false, db: "down", uptime: 42 };

    await t.test("route: healthy answers 200, schema current", async () => {
      const report = await healthReport(up(migrated), uptime, validConfig);
      assert.deepEqual(report, {
        status: 200,
        body: { ok: true, db: "up", schema: "current", uptime: 42 },
      });
    });

    await t.test("route: schema ahead answers 200, schema current", async () => {
      const report = await healthReport(
        up(migrated, buildNewestMigration - 1),
        uptime,
        validConfig,
      );
      assert.equal(report.status, 200);
      assert.deepEqual(report.body, {
        ok: true,
        db: "up",
        schema: "current",
        uptime: 42,
      });
      assert.equal(report.event, undefined);
    });

    await t.test("route: schema behind answers 503 schema_behind", async () => {
      const report = await healthReport(
        up(migrated, buildNewestMigration + 1),
        uptime,
        validConfig,
      );
      assert.deepEqual(report, {
        status: 503,
        body: behindBody,
        event: "schema_behind",
      });
    });

    await t.test("route: an empty journal answers 503 schema_behind", async () => {
      const name = await bareSchema("health_route_empty");
      await admin.query(`CREATE TABLE ${quoteSchema(name)}."__drizzle_migrations" (
        id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE
      )`);
      assert.deepEqual(await healthReport(up(name), uptime, validConfig), {
        status: 503,
        body: behindBody,
        event: "schema_behind",
      });
    });

    await t.test("route: never migrated answers 503 schema_behind", async () => {
      const name = await bareSchema("health_route_never");
      assert.deepEqual(await healthReport(up(name), uptime, validConfig), {
        status: 503,
        body: behindBody,
        event: "schema_behind",
      });
    });

    // The route passes `getConfig()` as the config check. It throws on a
    // missing or short `SESSION_SECRET`; the stand-in throws the same way
    // without importing the server-only module.
    const badConfig = () => {
      throw new Error(
        "[config] SESSION_SECRET is required and must be at least 32 characters.",
      );
    };

    await t.test(
      "route: invalid config answers 503 config invalid without probing",
      async () => {
        let probed = false;
        const report = await healthReport(
          async () => {
            probed = true;
            return schemaStatus(await on(migrated));
          },
          uptime,
          badConfig,
        );
        assert.deepEqual(report, {
          status: 503,
          body: { ok: false, config: "invalid", uptime: 42 },
          event: "config_invalid",
        });
        assert.equal(probed, false);
        // The config error's text is in neither the body nor the report.
        assert.doesNotMatch(JSON.stringify(report), /SESSION_SECRET|config\]/);
      },
    );

    await t.test(
      "route: valid config passes through to the probe's answer",
      async () => {
        assert.deepEqual(await healthReport(up(migrated), uptime, validConfig), {
          status: 200,
          body: { ok: true, db: "up", schema: "current", uptime: 42 },
        });
        assert.deepEqual(
          await healthReport(
            up(migrated, buildNewestMigration + 1),
            uptime,
            validConfig,
          ),
          { status: 503, body: behindBody, event: "schema_behind" },
        );
        const refused = Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        });
        assert.deepEqual(
          await healthReport(
            async () => {
              throw refused;
            },
            uptime,
            validConfig,
          ),
          {
            status: 503,
            body: downBody,
            event: "db_check_failed",
            error: refused,
          },
        );
      },
    );

    await t.test("route: PostgreSQL unreachable answers 503 down", async () => {
      // Nothing listens on port 1: the pool's connect is refused.
      const unreachable = createPostgresPool({
        ...readPostgresConfig(process.env, "test"),
        host: "127.0.0.1",
        port: 1,
      });
      try {
        const report = await healthReport(
          () => schemaStatus(unreachable),
          uptime,
          validConfig,
        );
        assert.equal(report.status, 503);
        assert.deepEqual(report.body, downBody);
        assert.equal("schema" in report.body, false);
        assert.equal(report.event, "db_check_failed");
        assert.ok(report.event === "db_check_failed" && report.error);
      } finally {
        await unreachable.end();
      }
    });

    await t.test("route: a pool that can't be built answers 503 down", async () => {
      // The route's probe is `() => schemaStatus(getPool())`: on bad config
      // `getPool()` throws synchronously, before any promise exists.
      let thrown: unknown;
      const report = await healthReport(() => {
        try {
          return schemaStatus(createPostgresPool(readPostgresConfig({}, "test")));
        } catch (error) {
          thrown = error;
          throw error;
        }
      }, uptime, validConfig);
      assert.ok(thrown instanceof Error);
      assert.deepEqual(report, {
        status: 503,
        body: downBody,
        event: "db_check_failed",
        error: thrown,
      });
      assert.equal("schema" in report.body, false);
    });
  } finally {
    await pool?.end();
    await admin.query("SET search_path TO DEFAULT").catch(() => {});
    for (const name of schemas)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
