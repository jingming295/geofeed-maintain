import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPublication } from "../../src/infra/db/publication";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { publicationHandlers } from "../../src/server/publication/http";
import { catalogRows, testSchema } from "./catalog-fixture";

const config = readPostgresConfig(process.env, "test");
const csv = "203.0.113.0/24,US,US-CA,San Francisco,94107\n";

// The one route that may serve feed bytes. Both address shapes reach it: the
// `f_` ids through the publication handler and every other segment through the
// legacy reader, which serves only a migrated record's version.
const feedRoute = "src/app/geofeed/[id]/geofeed.csv/route.ts";

/** Every file below `dir`, relative to it, symlinks included. */
async function walk(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await walk(dir, path)));
    else found.push(path);
  }
  return found;
}

// Story 5.4 (FR20), the bypass half: whatever the application does, no path may
// hand out a feed file while skipping the visibility gate, and every 200 on
// either address shape must force a cache to revalidate. The static half needs no
// database — it reads the repository itself — so a new `public/` copy or a
// rewrite fails here rather than in production.
test("no ungated path serves a feed file", async () => {
  // 1. Nothing under `public/` is a feed. Next serves that directory verbatim,
  // so a copied CSV or a `geofeed` tree there would be an ungated address.
  for (const path of await walk("public"))
    assert.doesNotMatch(
      path,
      /(^|\/)(geofeed|feed)(\/|\.|$)|\.csv$/i,
      `public/${path} would be served without the gate`,
    );

  // 2. No Next rewrite or redirect maps a path to storage: every request reaches
  // the one route below, which applies the gate.
  const configs = (await readdir(".")).filter((path) =>
    /^next\.config\.(ts|mjs|js)$/.test(path),
  );
  assert.ok(configs.length > 0, "the Next config must be present");
  for (const file of configs) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(
      source,
      /rewrites\s*[:(]|redirects\s*[:(]|exportPathMap/,
      `${file} must not map a path to storage`,
    );
  }

  // 3. Exactly one application route touches feed content, and it is the gated
  // one: no second handler can serve a version file or fall back to a file tree.
  const routes = (await walk("src/app")).filter((path) =>
    path.endsWith("route.ts"),
  );
  const serving: string[] = [];
  for (const path of routes) {
    const source = await readFile(join("src/app", path), "utf8");
    if (/publicationHandlers|legacyGeofeedResponse/.test(source))
      serving.push(join("src/app", path));
  }
  assert.deepEqual(serving, [feedRoute]);
});

// The header policy decided for this story: `no-cache, must-revalidate` on the
// `f_` link and the frozen `public, max-age=0, must-revalidate` on the digit
// address. `max-age=0` plus `must-revalidate` is the same requirement — a cache
// may store the bytes but must ask again before reuse — so a takedown is never
// outlived by a copy of either shape.
test("both public address shapes are cacheable only with revalidation", async (t) => {
  const root = createPostgresPool(config);
  const admin = await root.connect();
  const dataDir = await mkdtemp(join(tmpdir(), "geofeed-bypass-data-"));
  const storage = await mkdtemp(join(tmpdir(), "geofeed-bypass-storage-"));
  const previousDataDir = process.env.DATA_DIR;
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
    name = await testSchema(admin, "public_bypass_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    pool.on("error", () => {});
    pool.on("connect", (client) => client.on("error", () => {}));

    const store = new PostgresIdentityStore(pool);
    const publication = new PostgresPublication(pool);
    const files = new FileFeedStore(storage);
    const feeds = publicationHandlers(() => ({ feeds: publication, files }));
    const { record } = catalogRows(admin, store);

    const owner = (
      await admin.query(
        `INSERT INTO users (email,password_hash,credential_scheme,status,email_verified_at,verification_source)
         VALUES ($1,'test-only','argon2id','active',$2,'email') RETURNING id`,
        [`${randomUUID()}@example.test`, new Date()],
      )
    ).rows[0].id as string;
    const owned = await record(owner, 65400);

    // The rows a successful generation leaves behind, plus a SQLite-era file the
    // digit address used to read for this number.
    const bytes = Buffer.from(csv, "utf8");
    const versionId = (
      await admin.query(
        `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count)
         VALUES ($1,1,'successful',$2,$3,$4) RETURNING id`,
        [
          owned.id,
          createHash("sha256").update(bytes).digest("hex"),
          bytes.byteLength,
          1,
        ],
      )
    ).rows[0].id as string;
    await mkdir(join(storage, versionId));
    await writeFile(join(storage, versionId, "geofeed.csv"), bytes);
    await admin.query(
      "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1,$2)",
      [owned.id, versionId],
    );
    const staleFile = "10.0.0.0/8,FR,FR-75,Paris,75001\r\n";
    await mkdir(join(dataDir, "geofeed", "65400"), { recursive: true });
    await writeFile(
      join(dataDir, "geofeed", "65400", "geofeed.csv"),
      staleFile,
    );
    const legacy = () =>
      legacyGeofeedResponse(
        "65400",
        (asNumber) => publication.legacyAddress(asNumber),
        (versionId) => files.readFeedVersion(versionId),
      );

    // The disk fallback is gone (2026-11-21): a number with no migration alias is
    // the legacy 404 even with a file on disk, so no file tree is ever served.
    const unaliased = await legacy();
    assert.equal(unaliased.status, 404);
    assert.equal(unaliased.headers.get("cache-control"), "no-store");

    // FR22: once an import has aliased this number, the digit address serves that
    // record's pointer, with the header it has always published.
    const run = (
      await admin.query(
        `INSERT INTO migration_runs (source_sha256, state, counts, finished_at)
         VALUES (repeat('0', 64), 'succeeded', '{}'::jsonb, clock_timestamp())
         RETURNING id`,
      )
    ).rows[0].id as string;
    await admin.query(
      `INSERT INTO legacy_feed_aliases (as_number, user_asn_id, run_id)
       VALUES (65400, $1, $2)`,
      [owned.id, run],
    );

    const link = await feeds.read(owned.publicId);
    assert.equal(link.status, 200);
    const alias = await legacy();
    assert.equal(alias.status, 200);

    // Exact strings: the new shape's policy is `no-cache` + `must-revalidate`, and
    // the legacy shape keeps the header it has always published.
    assert.equal(
      link.headers.get("cache-control"),
      "no-cache, must-revalidate",
    );
    assert.equal(
      alias.headers.get("cache-control"),
      "public, max-age=0, must-revalidate",
    );
    // Both mean the same thing for this criterion: a stored copy must be
    // revalidated before it is reused, so no cache can outlive a takedown.
    for (const [shape, response] of [
      ["f_ link", link],
      ["AS number address", alias],
    ] as const) {
      const header = response.headers.get("cache-control") ?? "";
      assert.match(header, /must-revalidate/, shape);
      assert.doesNotMatch(header, /immutable|no-store|max-age=[1-9]/, shape);
    }
    // The same bytes on both shapes — the version, never the stale file — so the
    // header comparison is about the policy and not about a different body.
    assert.equal(await link.text(), csv);
    assert.equal(await alias.text(), csv);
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
});
