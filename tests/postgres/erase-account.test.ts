import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generate } from "otplib";
import type { Pool, PoolClient, QueryResult } from "pg";
import { runFeedGc } from "../../src/infra/backup/collect";
import { PostgresAdmin } from "../../src/infra/db/admin";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import {
  PostgresFeedJobs,
  PostgresFeedQueue,
} from "../../src/infra/db/feed-jobs";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresMfa } from "../../src/infra/db/identity-mfa";
import { PostgresPasskey } from "../../src/infra/db/identity-passkey";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresLocations } from "../../src/infra/db/locations";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresPrefixes } from "../../src/infra/db/prefixes";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import { MailOutbox } from "../../src/infra/mail/outbox";
import { CatalogFailure } from "../../src/modules/catalog/domain/user-asn";
import type { MfaBegin } from "../../src/modules/identity/application/mfa";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { identityHandlers } from "../../src/server/identity/http";
import { mfaHandlers } from "../../src/server/identity/mfa-http";
import { prefixSyncHandlers } from "../../src/server/catalog/prefix-sync-http";
import { passkeyHandlers } from "../../src/server/identity/passkey-http";
import { publicationHandlers } from "../../src/server/publication/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { catalogRows, testSchema, waitsForApply } from "./catalog-fixture";
import { authenticator } from "./passkey-fixture";

/*
 * Ticket 10: a user erases their own account for good. One row of the plan's I/O
 * matrix per subtest, through the routes the application mounts and with real
 * second factors: what goes and what stays, every refusal, a failure at every
 * statement, a commit nobody answered, the races with a publish, a refresh, a
 * sign-up and a dictionary sync, and an account big enough to take its time.
 */

const rootConfig = readPostgresConfig(process.env, "test");
const origin = "https://identity.example.test";
const passkeyConfig = { origin, rpId: "identity.example.test" };
const password = "Erase account test password";
const keys = { active: "test", keys: { test: randomBytes(32) } };

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Kind = "passkey" | "totp";
type Account = {
  kind: Kind;
  id: string;
  email: string;
  /** The full session its two-step setup issued. */
  token: string;
  codes: string[];
  login(): Promise<{ token: string }>;
  /** The second factor's answer to a challenge, as the page would send it. */
  sign(begun: MfaBegin): Promise<{ response: unknown } | { code: string }>;
};
type Body = Record<string, unknown>;
type Limiter = Pick<PostgresCredentials, "throttle">;
type Rows = Map<string, string[]>;

/**
 * `pool`, with a hand on everything its clients do: `query` runs a statement, or
 * something else in its place, and `release` hands the client back. `client` is
 * the connection and tells one transaction from the next.
 */
function watched(
  pool: Pool,
  hooks: {
    query?: (
      sql: string,
      run: () => Promise<QueryResult>,
      client: PoolClient | Pool,
    ) => Promise<QueryResult>;
    release?: (run: () => void, client: PoolClient) => void;
  },
): Pool {
  const through = <T extends object>(
    target: T,
    own: Record<string, unknown>,
  ): T =>
    new Proxy(target, {
      get(object, key) {
        if (typeof key === "string" && key in own) return own[key];
        const value = Reflect.get(object, key, object);
        return typeof value === "function" ? value.bind(object) : value;
      },
    });
  const query = (client: PoolClient | Pool) => (sql: string, values?: []) => {
    const run = () => client.query(sql, values) as Promise<QueryResult>;
    return hooks.query ? hooks.query(sql, run, client) : run();
  };
  return through(pool, {
    query: query(pool),
    connect: async () => {
      const client = await pool.connect();
      return through(client, {
        query: query(client),
        release: (error?: Error | boolean) => {
          const run = () => client.release(error);
          if (hooks.release) hooks.release(run, client);
          else run();
        },
      });
    },
  });
}

/** Whether this statement is the erase's first: it marks the transaction. */
const erases = (sql: string) => sql.includes("'erased:'");

/** One schema with the application's own services and routes over it. */
async function openWorld(label: string) {
  const root = createPostgresPool(rootConfig);
  const admin = await root.connect();
  const storage = await mkdtemp(join(tmpdir(), "geofeed-erase-"));
  let schema: string | undefined;
  let opened: Pool | undefined;
  // What a failed test still holds, which would keep its connection for ever.
  const holding: Array<() => void> = [];
  const close = async () => {
    for (const letGo of holding) letGo();
    await opened?.end();
    if (schema) await admin.query(`DROP SCHEMA ${quoteSchema(schema)} CASCADE`);
    admin.release();
    await root.end();
    await rm(storage, { recursive: true, force: true });
  };
  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    const name = (schema = await testSchema(admin, label));
    // The application's own pool: four connections for everything it does.
    const pool = (opened = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    ));
    const store = new PostgresIdentityStore(pool);
    const credentials = new PostgresCredentials(pool, store, { keys, origin });
    const asns = new PostgresUserAsns(store);
    const jobs = new PostgresFeedJobs(store);
    const queue = new PostgresFeedQueue(pool);
    const publication = new PostgresPublication(pool);
    const files = new FileFeedStore(storage);
    const seeds = catalogRows(admin, store);
    const hash = await hashPlainPassword(password);
    await admin.query(
      `INSERT INTO countries (code, name)
       VALUES ('HK','Hong Kong'),('US','United States')`,
    );
    await admin.query(
      `INSERT INTO subdivisions (country_code, code, name)
       VALUES ('HK','NKT','Kwai Tsing District')`,
    );

    const rows = async <T = Body>(sql: string, ...values: unknown[]) =>
      (await admin.query(sql, values)).rows as T[];
    const count = async (sql: string, ...values: unknown[]) =>
      Number((await rows<{ n: number }>(sql, ...values))[0].n);

    /** The identity routes over one pool, and what they logged. */
    function routes(servicePool: Pool = pool, limiter: Limiter = credentials) {
      const lines: string[] = [];
      const shared = {
        origin,
        secure: true,
        source: { mode: "shared" as const },
        logRateLimit: (line: string) => void lines.push(line),
        logFailure: (line: string) => void lines.push(line),
      };
      const mfa = new PostgresMfa(servicePool, store, keys, limiter);
      const passkey = new PostgresPasskey(
        servicePool,
        store,
        keys,
        limiter,
        passkeyConfig,
      );
      const services = { totp: mfa, passkey };
      const handlers = {
        totp: mfaHandlers(() => ({ ...shared, mfa })),
        passkey: passkeyHandlers(() => ({ ...shared, mfa: passkey })),
      };
      const call = (
        kind: Kind,
        action: Parameters<typeof handlers.totp>[0],
        token: string,
        body: Body,
        headers: Record<string, string> = {},
      ) =>
        handlers[kind](action)(
          new Request(`${origin}/api/identity/${kind}/${action}`, {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/json",
              ...(token ? { cookie: `geofeed_pg_session=${token}` } : {}),
              ...headers,
            },
            body: JSON.stringify(body),
          }),
        );
      return { call, lines, services };
    }
    type Routes = ReturnType<typeof routes>;
    const http = routes();

    /** What the page sends to finish `purpose`: a fresh challenge and its proof. */
    async function proof(
      account: Account,
      {
        token = account.token,
        purpose = "delete",
        via = http,
      }: { token?: string; purpose?: string; via?: Routes } = {},
    ) {
      const response = await via.call(account.kind, "begin", token, {
        purpose,
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.data.action, purpose);
      return {
        challenge: body.data.challenge as string,
        password,
        ...(await account.sign(body.data)),
      };
    }
    const erase = async (account: Account, via: Routes = http) =>
      via.call(
        account.kind,
        "delete",
        account.token,
        await proof(account, { via }),
      );

    /** An active account, before it has any second factor. */
    async function person(role: "user" | "platform_admin" = "user") {
      const email = `${randomUUID()}@example.test`;
      const [{ id }] = await rows<{ id: string }>(
        `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
         VALUES ($1,$2,'argon2id','active',$3,clock_timestamp(),'email') RETURNING id`,
        email,
        hash,
        role,
      );
      const login = () =>
        credentials.login(email, password, randomUUID(), "Chrome · Windows");
      return { id, email, login };
    }

    /** An account with its second factor set up through the real services. */
    async function account(
      kind: Kind,
      role?: "user" | "platform_admin",
    ): Promise<Account> {
      const owner = await person(role);
      const first = await owner.login();
      const service = kind === "passkey" ? "passkey" : "totp";
      const begun = (
        await (
          await http.call(service, "begin", first.token, {
            purpose: "authenticate",
          })
        ).json()
      ).data as MfaBegin;
      assert.equal(begun.action, "setup");
      let sign: Account["sign"];
      if (kind === "passkey") {
        const device = authenticator();
        let counter = 0;
        sign = async (challenge) => ({
          response: device(challenge, owner.id, {
            counter: challenge.action === "setup" ? 0 : ++counter,
          }),
        });
      } else {
        const secret = new URL(begun.uri!).searchParams.get("secret")!;
        sign = async () => {
          // A code is good once per half minute; forgetting the last one lets a
          // test use the next right away.
          await admin.query(
            `UPDATE mfa_credentials SET last_verified_time_step = 0
              WHERE user_id = $1 AND enabled`,
            [owner.id],
          );
          const [{ epoch }] = await rows<{ epoch: number }>(
            "SELECT extract(epoch FROM clock_timestamp())::double precision AS epoch",
          );
          return {
            code: await generate({
              secret,
              epoch: Math.floor(epoch),
              digits: 6,
              period: 30,
              algorithm: "sha1",
            }),
          };
        };
      }
      const response = await http.call(service, "setup", first.token, {
        challenge: begun.challenge,
        ...(await sign(begun)),
      });
      const done = await response.json();
      assert.equal(response.status, 200, JSON.stringify(done));
      return {
        ...owner,
        kind,
        token: /geofeed_pg_session=([^;]+)/.exec(
          response.headers.get("set-cookie")!,
        )![1],
        codes: begun.recoveryCodes ?? done.data.recoveryCodes,
        sign,
      };
    }

    /** One more whole sign-in: the password, then the second factor. */
    async function signIn(owner: Account, via: Routes = http): Promise<string> {
      const { token } = await owner.login();
      const begun = (
        await (
          await via.call(owner.kind, "begin", token, {
            purpose: "authenticate",
          })
        ).json()
      ).data as MfaBegin;
      const response = await via.call(owner.kind, "login", token, {
        challenge: begun.challenge,
        ...(await owner.sign(begun)),
      });
      assert.equal(response.status, 200);
      return /geofeed_pg_session=([^;]+)/.exec(
        response.headers.get("set-cookie")!,
      )![1];
    }

    /** The same with a recovery code instead, which the sign-in page takes. */
    async function recoverySignIn(
      owner: Account,
      code: string,
    ): Promise<string> {
      const { token } = await owner.login();
      const begun = (
        await (
          await http.call("totp", "begin", token, { purpose: "recovery" })
        ).json()
      ).data as MfaBegin;
      const response = await http.call("totp", "recovery", token, {
        challenge: begun.challenge,
        recoveryCode: code,
      });
      assert.equal(response.status, 200);
      return /geofeed_pg_session=([^;]+)/.exec(
        response.headers.get("set-cookie")!,
      )![1];
    }

    /** One publish as the worker does it, with these bytes. */
    async function publish(token: string, asnId: string, bytes: Buffer) {
      await jobs.enqueue(token, asnId, randomUUID().replaceAll("-", ""));
      const claim = await queue.claim();
      assert.equal(claim?.userAsnId, asnId);
      const id = randomUUID();
      await files.writeFeedVersion(id, bytes);
      assert.equal(
        await queue.complete(claim, {
          id,
          contentSha256: sha256(bytes),
          byteSize: bytes.byteLength,
          lineCount: 1,
        }),
        "ok",
      );
      return id;
    }

    /** Every row of every table as text, so two instants compare byte for byte. */
    async function everything(): Promise<Rows> {
      const tables = await rows<{ table: string }>(
        `SELECT table_name AS table FROM information_schema.tables
          WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1`,
        name,
      );
      const all: Rows = new Map();
      for (const { table } of tables)
        all.set(
          table,
          (
            await rows<{ row: string }>(
              `SELECT to_jsonb(t)::text AS row FROM "${table}" t ORDER BY 1`,
            )
          ).map(({ row }) => row),
        );
      return all;
    }
    /** The same without the rate counters, which every try moves. */
    async function state(): Promise<Rows> {
      const all = await everything();
      all.delete("identity_rate_counters");
      return all;
    }

    const link = (publicId: string) =>
      publicationHandlers(() => ({ feeds: publication, files })).read(publicId);
    const digits = (asNumber: number) =>
      legacyGeofeedResponse(
        String(asNumber),
        (number) => publication.legacyAddress(number),
        (versionId) => files.readFeedVersion(versionId),
      );
    const session = (token: string) =>
      identityHandlers(() => ({ store, origin, secure: true })).session(
        new Request(`${origin}/api/identity/session`, {
          headers: { cookie: `geofeed_pg_session=${token}` },
        }),
      );

    return {
      admin,
      root,
      pool,
      name,
      storage,
      holding,
      store,
      credentials,
      asns,
      jobs,
      queue,
      files,
      seeds,
      locations: new PostgresLocations(store, pool),
      prefixes: new PostgresPrefixes(store),
      moderation: new PostgresAdmin(store),
      rows,
      count,
      routes,
      http,
      proof,
      erase,
      person,
      account,
      signIn,
      recoverySignIn,
      publish,
      everything,
      state,
      link,
      digits,
      session,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
type World = Awaited<ReturnType<typeof openWorld>>;

/** For the tests that try more often than any person could. */
const unlimited: Limiter = { throttle: async () => 0 };

/**
 * A delete that has done everything but COMMIT, or everything before the
 * statement `at`, and waits there for `finish`; with `fail` that statement then
 * fails.
 */
async function held(
  w: World,
  a: Account,
  { at = "COMMIT", fail = false } = {},
) {
  let reached!: (pid: number) => void, finish!: () => void;
  const there = new Promise<number>((resolve) => (reached = resolve));
  const go = new Promise<void>((resolve) => (finish = resolve));
  w.holding.push(finish);
  let erasing: unknown;
  const via = w.routes(
    watched(w.pool, {
      query: async (sql, run, client) => {
        if (erases(sql)) erasing = client;
        if (client !== erasing || !sql.startsWith(at)) return run();
        reached(
          (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
        );
        await go;
        return fail
          ? (client.query("SELECT 1/0") as Promise<QueryResult>)
          : run();
      },
    }),
    unlimited,
  );
  const response = w.erase(a, via);
  const pid = await Promise.race([there, response.then(() => undefined)]);
  assert.ok(pid, `the delete ended before it reached ${at}`);
  return { pid, finish, response };
}

/** The one answer that says the account is gone, and the browser's cookie with it. */
async function assertErased(response: Response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body, {
    code: 0,
    message: "Your account was deleted.",
    data: { recoveryEvidence: false, deleted: true },
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(
    response.headers.get("set-cookie"),
    "geofeed_pg_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure",
  );
}
/** A refusal or a failure: its status and code, never cached, cookie untouched. */
async function assertAnswer(response: Response, status: number, code: string) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.code, code);
  assert.equal(body.data, undefined);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
}

/** The rows of `after` that `before` did not have, table by table. */
const added = (before: Rows, after: Rows): Rows =>
  new Map(
    [...after].map(([table, list]) => {
      const known = new Set(before.get(table));
      return [table, list.filter((row) => !known.has(row))];
    }),
  );

/*
 * The tables no account has a row in. Every other table must show a trace of the
 * account the first test fills before it is erased, so a table added later fails
 * there until somebody decides: seed it below and let `eraseAccount` clear it,
 * or say here why it holds nothing about anybody.
 */
const holdsNoAccount: Record<string, string> = {
  __drizzle_migrations: "the schema's own history",
  backup_barrier: "the one lock of the backups",
  backup_runs: "counts and digests of whole backups",
  bootstrap_state: "that the first administrator was made",
  countries: "ISO 3166",
  subdivisions: "ISO 3166",
  email_settings: "the site's mail gateway, saved by an administrator",
  identity_rate_counters: "hashes, gone within 15 minutes",
  migration_runs: "how many rows an import moved",
  prefix_overviews: "the registry's public answers, which have no owner",
};

/** What the first account and its neighbour share, and what only it has. */
const numbers = (base: number) => ({
  // Ten digits, so no timestamp or counter can look like one.
  shared: base,
  digit: base + 1,
  blocked: base + 2,
  removed: base + 3,
  earlier: base + 4,
});
const network = { shared: "198.51.100.0/24", own: "2001:db8:4242::/48" };

/** A line per place, so each record's bytes are its own. */
const feed = (cidr: string, place: string) =>
  Buffer.from(`${cidr},HK,HK-NKT,${place},999077\r\n`);

test("an owner erases their account", { timeout: 300_000 }, async (t) => {
  const w = await openWorld("erase_run");
  try {
    t.diagnostic(
      `Actual PostgreSQL: ${(await w.admin.query("SHOW server_version")).rows[0].server_version}`,
    );
    const boss = await w.account("passkey", "platform_admin");

    /** A place, its zipcode, and one prefix annotated with both. */
    async function annotated(owner: Account, asnId: string, cidr: string) {
      const have = (await w.locations.listCities(owner.token))[0];
      const city =
        have ??
        (await w.locations.addCity(owner.token, {
          countryCode: "HK",
          subdivisionCode: "NKT",
          name: "Kwai Chung",
        }));
      const zipcode =
        (await w.locations.listZipcodes(owner.token, { cityId: city.id }))[0] ??
        (await w.locations.addZipcode(owner.token, {
          countryCode: "HK",
          subdivisionCode: "NKT",
          cityId: city.id,
          code: "999077",
        }));
      const prefix = await w.seeds.prefix(owner.id, asnId, cidr);
      await w.prefixes.setLocation(owner.token, asnId, prefix.id, {
        countryCode: "HK",
        subdivisionCode: "NKT",
        cityId: city.id,
        zipcodeId: zipcode.id,
      });
      return { prefix, city, zipcode };
    }

    for (const kind of ["passkey", "totp"] as const)
      await t.test(
        `${kind}: everything goes, the neighbour and the audit trail stay`,
        async () => {
          const as = numbers(kind === "passkey" ? 4200000100 : 4200000200);
          // Somebody else has the same number, the same network, the same city
          // and the digit address of that number; the erased account has the
          // digit address of a number the neighbour also has.
          const other = await w.account("totp");
          const theirs = await w.asns.add(other.token, {
            asNumber: as.shared,
          });
          const theirSecond = await w.asns.add(other.token, {
            asNumber: as.digit,
          });
          await annotated(other, theirs.id, network.shared);
          await w.publish(
            other.token,
            theirs.id,
            feed(network.shared, "Neighbour"),
          );
          const [{ id: runId }] = await w.rows<{ id: string }>(
            `INSERT INTO migration_runs (source_sha256) VALUES ($1) RETURNING id`,
            sha256(randomUUID()),
          );
          const alias = (asNumber: number, asnId: string) =>
            w.admin.query(
              "INSERT INTO legacy_feed_aliases (as_number, user_asn_id, run_id) VALUES ($1,$2,$3)",
              [asNumber, asnId, runId],
            );
          await alias(as.shared, theirs.id);
          await w.admin.query(
            `INSERT INTO prefix_overviews (prefix, origin_asn, related_prefixes)
             VALUES ($1,$2,'{}') ON CONFLICT DO NOTHING`,
            [network.shared, String(as.shared)],
          );
          const [{ id: syncId }] = await w.rows<{ id: string }>(
            `INSERT INTO location_dictionary_syncs
               (version, synced_by, countries_added, countries_renamed, subdivisions_added, bumped_record_ids)
             VALUES ('4.20.1',$1,0,0,1,$2) RETURNING id`,
            boss.id,
            [theirs.id, theirSecond.id],
          );
          const neighbour = {
            link: await (await w.link(theirs.publicId)).text(),
            digits: await (await w.digits(as.shared)).text(),
          };
          assert.equal(neighbour.link, neighbour.digits);
          // The world without the account: what must be left afterwards.
          const without = await w.everything();

          const a = await w.account(kind);
          const live = await w.asns.add(a.token, { asNumber: as.shared });
          const digit = await w.asns.add(a.token, { asNumber: as.digit });
          const blocked = await w.asns.add(a.token, { asNumber: as.blocked });
          const removed = await w.asns.add(a.token, { asNumber: as.removed });
          const earlier = await w.asns.add(a.token, { asNumber: as.earlier });
          const place = await annotated(a, live.id, network.shared);
          await annotated(a, digit.id, network.own);
          await annotated(a, blocked.id, network.shared);
          const versions: string[] = [];
          for (const [record, cidr] of [
            [live, network.shared],
            [live, network.own],
            [digit, network.own],
            [blocked, network.shared],
            [removed, network.shared],
          ] as const)
            versions.push(
              await w.publish(
                a.token,
                record.id,
                feed(cidr, `Mine ${versions.length}`),
              ),
            );
          await alias(as.digit, digit.id);
          for (const [table, legacyId, target] of [
            ["Users", 1, a.id],
            ["ASNs", 2, live.id],
            ["Prefixes", 3, place.prefix.id],
            ["Cities", 4, place.city.id],
            ["Zipcodes", 5, place.zipcode.id],
            ["Feeds", 6, versions[0]],
          ] as const)
            await w.admin.query(
              "INSERT INTO legacy_id_map (legacy_table, legacy_id, user_id, target_id, run_id) VALUES ($1,$2,$3,$4,$5)",
              [table, legacyId, a.id, target, runId],
            );
          // One record an administrator took down, one an administrator deleted,
          // one the owner deleted, and one of its networks moved by hand.
          await w.moderation.setPrefixLocation(
            boss.token,
            a.id,
            place.prefix.id,
            {
              countryCode: "HK",
              subdivisionCode: "NKT",
              cityId: place.city.id,
              zipcodeId: null,
            },
          );
          await w.moderation.setAsnBlock(
            boss.token,
            a.id,
            blocked.id,
            true,
            {},
          );
          await w.moderation.deleteAsn(boss.token, a.id, removed.id, {});
          await w.asns.delete(a.token, earlier.id, {});
          assert.equal(
            await w.count(
              "SELECT count(*)::int AS n FROM retired_as_numbers WHERE retired_by_user_id = $1",
              a.id,
            ),
            1,
          );
          await w.admin.query(
            "UPDATE location_dictionary_syncs SET bumped_record_ids = $2 WHERE id = $1",
            [
              syncId,
              [theirs.id, earlier.id, live.id, theirSecond.id, digit.id],
            ],
          );
          await w.admin.query(
            `INSERT INTO prefix_sync_candidates
               (user_asn_id, record_revision, input_digest, affected_prefix_ids, expires_at)
             VALUES ($1, 1, $2, ARRAY[$3]::uuid[], clock_timestamp() + interval '15 minutes')`,
            [live.id, sha256(randomUUID()), place.prefix.id],
          );
          // The table of the factor it does not use, as a change of factor in an
          // older build could leave it.
          await w.admin.query(
            kind === "passkey"
              ? `INSERT INTO mfa_credentials (id, user_id, key_id, ciphertext)
                 SELECT id, user_id, 'test', 'left over' FROM mfa_accounts WHERE user_id = $1`
              : `INSERT INTO passkey_credentials (id, user_id, account_id, public_key, counter, backup_eligible, backed_up)
                 SELECT 'left-over-' || id, user_id, id, 'left over', 0, false, false FROM mfa_accounts WHERE user_id = $1`,
            [a.id],
          );
          // Work and mail still waiting, another browser, a sign-in that stopped
          // at two-step, and an unfinished reset.
          await w.jobs.enqueue(
            a.token,
            live.id,
            randomUUID().replaceAll("-", ""),
          );
          await w.credentials.requestMail(
            a.email,
            "reset_password",
            randomUUID(),
          );
          const elsewhere = await w.signIn(a);
          const waiting = (await a.login()).token;
          await w.proof(a, { purpose: "reset" });

          for (const [url, status] of [
            [() => w.link(live.publicId), 200],
            [() => w.link(digit.publicId), 200],
            [() => w.digits(as.digit), 200],
            [() => w.link(blocked.publicId), 404],
            [() => w.link(removed.publicId), 404],
          ] as const)
            assert.equal((await url()).status, status);
          const onDisk = (await readdir(w.storage)).sort();

          const evidence = await w.proof(a);
          const before = await w.everything();
          const trace = added(without, before);
          // The counters do move, but only under hashes; they are searched below.
          trace.delete("identity_rate_counters");
          for (const [table, list] of trace)
            assert.equal(
              list.length > 0,
              !(table in holdsNoAccount),
              `${table}: seed a row of the account here and make eraseAccount clear it, or add the table to holdsNoAccount`,
            );

          await assertErased(
            await w.http.call(kind, "delete", a.token, evidence),
          );

          // Everything the account owned is gone and nothing else moved: what is
          // left is the world without it, plus its audit rows, nameless.
          const after = await w.everything();
          const events = (list: string[]) =>
            list.map((row) => JSON.parse(row) as Body);
          const own = events(trace.get("identity_audit_events")!);
          assert.ok(own.length > 10, "the trail it left was a real one");
          const actions = new Set(own.map((row) => row.action));
          for (const action of [
            "publish_feed",
            "admin_prefix_location",
            "moderation_block",
            "soft_delete_asn",
            "hard_delete_asn",
            "mfa_login",
          ])
            assert.ok(actions.has(action), action);
          const left = added(without, after);
          const kept = events(left.get("identity_audit_events")!);
          const fresh = kept.filter((row) => row.action === "delete_account");
          assert.deepEqual(
            fresh.map(({ actor_user_id, target_user_id, metadata }) => ({
              actor_user_id,
              target_user_id,
              metadata,
            })),
            [
              {
                actor_user_id: null,
                target_user_id: null,
                metadata: { by: "owner" },
              },
            ],
          );
          const byId = (one: Body, two: Body) =>
            String(one.id).localeCompare(String(two.id));
          assert.deepEqual(
            kept.filter((row) => row.action !== "delete_account").sort(byId),
            own
              .map((row): Body => ({
                ...row,
                // The administrator stays, the owner does not.
                actor_user_id:
                  row.actor_user_id === a.id ? null : row.actor_user_id,
                target_user_id: null,
                metadata: row.metadata === null ? null : {},
              }))
              .sort(byId),
          );
          assert.ok(
            kept.some((row) => row.actor_user_id === boss.id),
            "who took the record down is still on record",
          );
          for (const [table, list] of after)
            if (
              table !== "identity_audit_events" &&
              table !== "identity_rate_counters"
            )
              assert.deepEqual(list, without.get(table), table);

          // The plain reading of requirement 3: search every table for the
          // address, every id and digest, the AS numbers and the networks. Only
          // rows that were there without the account may match.
          const known = [...without.values()].flat().join("\n");
          const audits = new Set(own.map((row) => String(row.id)));
          const text = [...trace.values()].flat().join("\n");
          const needles = new Set(
            [
              a.email,
              ...(text.match(
                /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{64}\b/g,
              ) ?? []),
            ].filter((value) => !known.includes(value) && !audits.has(value)),
          );
          for (const id of [a.id, live.id, earlier.id, place.city.id])
            assert.ok(needles.has(id));
          for (const value of [
            ...Object.values(as).map(String),
            ...Object.values(network),
            "Kwai Chung",
            "999077",
          ])
            needles.add(value);
          for (const [table, list] of left)
            for (const row of list)
              for (const needle of needles)
                assert.ok(
                  !row.includes(needle),
                  `${table} still holds ${needle}: ${row}`,
                );

          // Its links answer 404 at once; the neighbour's bytes are the same.
          for (const record of [live, digit, blocked, removed, earlier])
            assert.equal((await w.link(record.publicId)).status, 404);
          assert.equal((await w.digits(as.digit)).status, 404);
          assert.equal((await w.digits(as.earlier)).status, 404);
          assert.equal(
            await (await w.link(theirs.publicId)).text(),
            neighbour.link,
          );
          assert.equal(
            await (await w.digits(as.shared)).text(),
            neighbour.digits,
          );

          // Every browser is signed out, and pressing the button again, from this
          // one or another tab, only ever says so.
          for (const token of [a.token, elsewhere, waiting]) {
            assert.equal(await w.store.currentSession(token), null);
            await assertAnswer(await w.session(token), 401, "unauthenticated");
            await assertAnswer(
              await w.http.call(kind, "begin", token, { purpose: "delete" }),
              401,
              "unauthenticated",
            );
            await assertAnswer(
              await w.http.call(kind, "delete", token, evidence),
              401,
              "unauthenticated",
            );
          }
          await assert.rejects(a.login(), IdentityFailure);

          // The queued email is not sent; somebody else's still is.
          await w.credentials.requestMail(
            other.email,
            "reset_password",
            randomUUID(),
          );
          const sent: string[] = [];
          await new MailOutbox(w.pool, keys, async (message) => {
            sent.push(message.to);
          }).run();
          assert.ok(sent.includes(other.email));
          assert.ok(!sent.includes(a.email));

          // The request removed no file. The collector does, an hour or more
          // after they were written, and leaves everybody else's.
          assert.deepEqual((await readdir(w.storage)).sort(), onDisk);
          const yesterday = new Date(Date.now() - 25 * 3_600_000);
          for (const directory of onDisk)
            await utimes(join(w.storage, directory), yesterday, yesterday);
          const collected = await runFeedGc(process.env, {
            pool: w.pool,
            storageRoot: w.storage,
          });
          assert.equal(collected.state, "collected");
          assert.deepEqual(
            collected.orphans.deleted.map((item) => item.versionId).sort(),
            [...versions].sort(),
          );
          assert.equal(
            await (await w.link(theirs.publicId)).text(),
            neighbour.link,
          );

          // Somebody adds the number and publishes: the old links stay dark.
          const next = await w.account("passkey");
          const again = await w.asns.add(next.token, { asNumber: as.digit });
          await w.publish(next.token, again.id, feed(network.own, "Next"));
          assert.notEqual(again.publicId, digit.publicId);
          assert.equal((await w.link(again.publicId)).status, 200);
          assert.equal((await w.link(digit.publicId)).status, 404);
          assert.equal((await w.digits(as.digit)).status, 404);

          // The same address registers again: a new account with nothing in it.
          await w.credentials.register(a.email, password, randomUUID());
          const [reborn] = await w.rows<{ id: string; status: string }>(
            "SELECT id, status FROM users WHERE email = $1",
            a.email,
          );
          assert.notEqual(reborn.id, a.id);
          assert.equal(reborn.status, "pending");
          const theirRows = [...(await w.everything())].filter(
            ([table, list]) =>
              table !== "users" && list.some((row) => row.includes(reborn.id)),
          );
          assert.deepEqual(
            theirRows.map(([table]) => table),
            ["identity_tokens"],
            "only the email to verify it with",
          );
        },
      );

    await t.test(
      "after a recovery code: the password alone, once, for ten minutes",
      async () => {
        const verified = (token: string, ago: string) =>
          w.admin.query(
            `UPDATE sessions SET recovery_verified_at = clock_timestamp() - $2::interval
              WHERE token_digest = $1`,
            [sha256(token), ago],
          );
        for (const kind of ["passkey", "totp"] as const) {
          const a = await w.account(kind);
          const token = await w.recoverySignIn(a, a.codes[0]);
          const bare = async () => {
            const begun = await w.http.call(kind, "begin", token, {
              purpose: "delete",
            });
            assert.equal(begun.status, 200);
            const { data } = await begun.json();
            return { data, body: { challenge: data.challenge, password } };
          };
          // Over ten minutes ago: the factor is needed again.
          await verified(token, "601 seconds");
          let { data, body } = await bare();
          assert.equal(data.recoveryEvidence, false);
          await assertAnswer(
            await w.http.call(kind, "delete", token, body),
            401,
            "unauthenticated",
          );
          // Another action takes the one use: it is spent for this one too.
          await verified(token, "0 seconds");
          const codes = await w.http.call(kind, "begin", token, {
            purpose: "regenerate",
          });
          assert.equal(
            (
              await w.http.call(kind, "regenerate", token, {
                challenge: (await codes.json()).data.challenge,
                password,
              })
            ).status,
            200,
          );
          ({ data, body } = await bare());
          assert.equal(data.recoveryEvidence, false);
          await assertAnswer(
            await w.http.call(kind, "delete", token, body),
            401,
            "unauthenticated",
          );
          // A wrong password does not use it up; the right one then does it.
          await verified(token, "0 seconds");
          ({ data, body } = await bare());
          assert.equal(data.recoveryEvidence, true);
          const before = await w.state();
          await assertAnswer(
            await w.http.call(kind, "delete", token, {
              ...body,
              password: "not my password",
            }),
            401,
            "unauthenticated",
          );
          assert.deepEqual(await w.state(), before);
          await assertErased(await w.http.call(kind, "delete", token, body));
          assert.equal(
            await w.count(
              "SELECT count(*)::int AS n FROM users WHERE id = $1",
              a.id,
            ),
            0,
          );
        }
      },
    );

    await t.test(
      "bad proof: nothing is erased, and the right one still works",
      async () => {
        for (const kind of ["passkey", "totp"] as const) {
          const a = await w.account(kind);
          await w.asns.add(a.token, { asNumber: 4200000301 });
          // One challenge for all of them: a refused try does not use it up.
          const begun = (
            await (
              await w.http.call(kind, "begin", a.token, { purpose: "delete" })
            ).json()
          ).data as MfaBegin;
          const { challenge } = begun;
          const answer = await a.sign(begun);
          const good = { challenge, password, ...answer };
          const factors: Array<[string, Body]> =
            kind === "passkey"
              ? [
                  [
                    "somebody else's passkey",
                    { response: authenticator()(begun, a.id) },
                  ],
                  [
                    "an answer to another challenge",
                    await a.sign({
                      ...begun,
                      options: {
                        ...begun.options!,
                        challenge: randomBytes(32).toString("base64url"),
                      },
                    }),
                  ],
                  ["a code where a passkey is asked for", { code: "123456" }],
                ]
              : [
                  [
                    "a wrong code",
                    {
                      code: String(
                        (Number((answer as { code: string }).code) + 1) % 1e6,
                      ).padStart(6, "0"),
                    },
                  ],
                  ["a blank code", { code: "" }],
                ];
          const before = await w.state();
          for (const [label, body, status, code] of [
            [
              "a wrong password",
              { ...good, password: "not my password" },
              401,
              "unauthenticated",
            ],
            ["no password", { challenge, ...answer }, 400, "invalid_request"],
            [
              "an empty password",
              { ...good, password: "" },
              400,
              "invalid_request",
            ],
            [
              "no second factor",
              { challenge, password },
              401,
              "unauthenticated",
            ],
            ...factors.map(
              ([name, factor]) =>
                [
                  name,
                  { challenge, password, ...factor },
                  401,
                  "unauthenticated",
                ] as const,
            ),
          ] as const) {
            const response = await w.http.call(kind, "delete", a.token, body);
            assert.equal(response.status, status, label);
            await assertAnswer(response, status, code);
          }
          // The route takes no recovery code; the service would not either.
          await assert.rejects(
            w.http.services[kind].complete(
              a.token,
              challenge,
              "delete",
              { password, recoveryCode: a.codes[0] },
              "test",
            ),
            IdentityFailure,
          );
          assert.deepEqual(await w.state(), before);
          await assertErased(await w.http.call(kind, "delete", a.token, good));
        }
      },
    );

    await t.test(
      "too many tries: 429 with the minutes, even for the right proof",
      async () => {
        const a = await w.account("passkey");
        const good = await w.proof(a);
        const before = await w.state();
        w.http.lines.length = 0;
        // Setting the factor up was the first of the ten this account has.
        for (let attempt = 1; attempt < 10; attempt += 1)
          await assertAnswer(
            await w.http.call("passkey", "delete", a.token, {
              ...good,
              password: "not my password",
            }),
            401,
            "unauthenticated",
          );
        const response = await w.http.call("passkey", "delete", a.token, good);
        const seconds = Number(response.headers.get("retry-after"));
        assert.ok(seconds >= 1 && seconds <= 900, String(seconds));
        await assertAnswer(response, 429, "rate_limited");
        assert.deepEqual(await w.state(), before);
        assert.equal(w.http.lines.length, 1);
        assert.equal(JSON.parse(w.http.lines[0]).event, "rate_limited");
        assert.ok(!w.http.lines[0].includes(a.email));
        assert.ok(!w.http.lines[0].includes(a.id));
        // The window over, the same proof is still good.
        await w.admin.query("DELETE FROM identity_rate_counters");
        await assertErased(
          await w.http.call("passkey", "delete", a.token, good),
        );
      },
    );

    await t.test(
      "foreign proof: another action's, another session's, used or expired",
      async () => {
        const plain = w.routes(w.pool, unlimited);
        for (const kind of ["passkey", "totp"] as const) {
          const a = await w.account(kind);
          const neighbour = await w.account(kind);
          const elsewhere = await w.signIn(a);
          const refused = async (action: string, token: string, body: Body) => {
            const before = await w.state();
            await assertAnswer(
              await plain.call(
                kind,
                action as Parameters<typeof plain.call>[1],
                token,
                body,
              ),
              401,
              "unauthenticated",
            );
            assert.deepEqual(await w.state(), before);
          };
          const purposes = [
            "reset",
            "regenerate",
            ...(kind === "passkey" ? ["replace"] : []),
          ];
          for (const purpose of purposes) {
            // Begun for something else, and genuinely signed for it.
            await refused(
              "delete",
              a.token,
              await w.proof(a, { purpose, via: plain }),
            );
            // Begun for the delete, and offered to something else.
            await refused(purpose, a.token, await w.proof(a, { via: plain }));
          }
          // Another browser of the same account, and another account.
          await refused(
            "delete",
            a.token,
            await w.proof(a, { token: elsewhere, via: plain }),
          );
          await refused(
            "delete",
            a.token,
            await w.proof(neighbour, { via: plain }),
          );
          // A second begin ends the first challenge.
          const first = await w.proof(a, { via: plain });
          await w.proof(a, { via: plain });
          await refused("delete", a.token, first);
          // Five minutes are up.
          const late = await w.proof(a, { via: plain });
          await w.admin.query(
            `UPDATE mfa_challenges
                SET created_at = clock_timestamp() - interval '6 minutes',
                    expires_at = clock_timestamp() - interval '1 second'
              WHERE token_digest = $1`,
            [sha256(late.challenge)],
          );
          await refused("delete", a.token, late);
          for (const challenge of [undefined, "", "made-up", 7])
            await refused("delete", a.token, { ...late, challenge });

          // One proof is one delete, however many times it arrives at once.
          const deleted = () =>
            w.count(
              "SELECT count(*)::int AS n FROM identity_audit_events WHERE action = 'delete_account'",
            );
          const already = await deleted();
          const good = await w.proof(a, { via: plain });
          const answers = await Promise.all(
            [1, 2, 3].map(() => plain.call(kind, "delete", a.token, good)),
          );
          assert.deepEqual(
            answers.map((response) => response.status).sort(),
            [200, 401, 401],
          );
          assert.equal((await deleted()) - already, 1);
        }
      },
    );

    await t.test(
      "a proof that runs out while the request is at work",
      async () => {
        // Held up between the check of the proof and the erase.
        const slow = w.routes(
          watched(w.pool, {
            query: async (sql, run) => {
              if (sql.includes("SET consumed_at")) await wait(1_900);
              return run();
            },
          }),
          unlimited,
        );
        const soon = "clock_timestamp() + interval '1500 milliseconds'";
        await Promise.all(
          (["challenge", "session", "recovery"] as const).map(async (what) => {
            const a = await w.account("passkey");
            const token =
              what === "recovery"
                ? await w.recoverySignIn(a, a.codes[0])
                : a.token;
            const { response: signed, ...bare } = (await w.proof(a, {
              token,
              via: slow,
            })) as Body;
            if (what === "challenge")
              await w.admin.query(
                `UPDATE mfa_challenges SET expires_at = ${soon} WHERE token_digest = $1`,
                [sha256(String(bare.challenge))],
              );
            else
              await w.admin.query(
                what === "session"
                  ? `UPDATE sessions SET expires_at = ${soon} WHERE token_digest = $1`
                  : `UPDATE sessions SET recovery_verified_at = ${soon} - interval '10 minutes' WHERE token_digest = $1`,
                [sha256(token)],
              );
            await assertAnswer(
              await slow.call(
                "passkey",
                "delete",
                token,
                what === "recovery" ? bare : { ...bare, response: signed },
              ),
              401,
              "unauthenticated",
            );
            assert.equal(
              await w.count(
                "SELECT count(*)::int AS n FROM mfa_challenges WHERE token_digest = $1 AND consumed_at IS NULL",
                sha256(String(bare.challenge)),
              ),
              1,
              what,
            );
          }),
        );
      },
    );

    await t.test(
      "not allowed: administrators, signed out, before two-step, other sites, extra fields",
      async () => {
        for (const kind of ["passkey", "totp"] as const) {
          const chief = await w.account(kind, "platform_admin");
          const a = await w.account(kind);
          const good = await w.proof(a);
          const before = await w.state();
          const begin = (token: string, body: Body = {}, headers = {}) =>
            w.http.call(
              kind,
              "begin",
              token,
              { purpose: "delete", ...body },
              headers,
            );
          const finish = (token: string, body: Body = {}, headers = {}) =>
            w.http.call(kind, "delete", token, { ...good, ...body }, headers);

          // An administrator is told no, whatever else is right or wrong.
          await assertAnswer(await begin(chief.token), 403, "forbidden");
          for (const body of [{}, { password: "not my password" }])
            await assertAnswer(
              await finish(chief.token, body),
              403,
              "forbidden",
            );
          // Nobody is signed in, or the sign-in has not finished.
          for (const token of ["", "x".repeat(43)]) {
            await assertAnswer(await begin(token), 401, "unauthenticated");
            await assertAnswer(await finish(token), 401, "unauthenticated");
          }
          // Another site, whatever the cookie says.
          for (const headers of [
            { origin: "https://evil.example" },
            { origin: "" },
          ]) {
            await assertAnswer(
              await begin(a.token, {}, headers),
              403,
              "forbidden",
            );
            await assertAnswer(
              await finish(a.token, {}, headers),
              403,
              "forbidden",
            );
          }
          // The account is the session's, so a body that names one is refused,
          // and so is a recovery code: it works by signing in with it first.
          for (const extra of [
            { userId: chief.id },
            { accountId: a.id },
            { email: a.email },
            { by: "owner" },
            { recoveryCode: a.codes[0] },
          ])
            await assertAnswer(
              await finish(a.token, extra),
              400,
              "invalid_request",
            );
          await assertAnswer(
            await begin(a.token, { userId: a.id }),
            400,
            "invalid_request",
          );
          await assertAnswer(
            await finish(a.token, { password: "x".repeat(9000) }),
            413,
            "body_too_large",
          );
          assert.deepEqual(await w.state(), before);

          const restricted = (await a.login()).token;
          await assertAnswer(await begin(restricted), 401, "unauthenticated");
          await assertAnswer(await finish(restricted), 401, "unauthenticated");
          // Made an administrator between the two requests: the second says no.
          const role = (value: string) =>
            w.admin.query("UPDATE users SET role = $2 WHERE id = $1", [
              a.id,
              value,
            ]);
          await role("platform_admin");
          await assertAnswer(await finish(a.token), 403, "forbidden");
          await role("user");
          await assertErased(await finish(a.token));
        }
      },
    );
  } finally {
    await w.close();
  }
});

test("an erase that fails erases nothing", { timeout: 300_000 }, async (t) => {
  const w = await openWorld("erase_faults");
  try {
    /** An account with something of every kind to lose, and its link. */
    async function filled(asNumber: number) {
      const a = await w.account("passkey");
      const record = await w.asns.add(a.token, { asNumber });
      const city = await w.locations.addCity(a.token, {
        countryCode: "HK",
        subdivisionCode: "NKT",
        name: "Kwai Chung",
      });
      const prefix = await w.seeds.prefix(a.id, record.id, network.shared);
      await w.prefixes.setLocation(a.token, record.id, prefix.id, {
        countryCode: "HK",
        subdivisionCode: "NKT",
        cityId: city.id,
        zipcodeId: null,
      });
      await w.publish(a.token, record.id, feed(network.shared, "Mine"));
      return { a, publicId: record.publicId };
    }
    /** The answer to a failure, and the one line the operator gets about it. */
    async function assertFailed(
      response: Response,
      via: { lines: string[] },
      a: Account,
      {
        code = "unavailable",
        event = "delete_failed",
        error,
      }: { code?: string; event?: string; error: string },
    ) {
      await assertAnswer(response, 503, code);
      assert.equal(via.lines.length, 1, via.lines.join("\n"));
      const { at, ...line } = JSON.parse(via.lines[0]);
      assert.ok(Date.parse(at));
      assert.deepEqual(line, { scope: "identity", event, error });
      assert.ok(!via.lines[0].includes(a.email));
      assert.ok(!via.lines[0].includes(a.id));
      via.lines.length = 0;
    }

    await t.test(
      "a database error at any statement, the commit included",
      async () => {
        const { a, publicId } = await filled(4200000401);
        let failing = 0;
        let statement = 0;
        // Every statement of the request, one after another, is replaced by one
        // PostgreSQL itself refuses, which also ruins its transaction.
        const via = w.routes(
          watched(w.pool, {
            query: (sql, run, client) =>
              (statement += 1) === failing
                ? (client.query("SELECT 1/0") as Promise<QueryResult>)
                : run(),
          }),
          unlimited,
        );
        const good = await w.proof(a);
        const before = await w.state();
        for (failing = 1; ; failing += 1) {
          statement = 0;
          const response = await via.call("passkey", "delete", a.token, good);
          if (statement < failing) {
            // Past the last statement nothing failed, and the same proof that
            // was turned away every time erases the account.
            await assertErased(response);
            break;
          }
          await assertFailed(response, via, a, { error: "22012" });
          assert.deepEqual(await w.state(), before, `statement ${failing}`);
          assert.equal((await w.link(publicId)).status, 200);
        }
        t.diagnostic(`Failed at each of ${failing - 1} statements.`);
        assert.ok(failing > 30, `only ${failing - 1} statements`);
        assert.equal((await w.link(publicId)).status, 404);
      },
    );

    await t.test(
      "a commit PostgreSQL refuses, and a table that still names the account",
      async () => {
        const { a, publicId } = await filled(4200000402);
        const via = w.routes(w.pool, unlimited);
        const good = await w.proof(a);
        // A constraint that is only checked at COMMIT.
        await w.admin.query(
          `CREATE FUNCTION refuse_at_commit() RETURNS trigger LANGUAGE plpgsql AS
             $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '23P01'; END $$`,
        );
        await w.admin.query(
          `CREATE CONSTRAINT TRIGGER refuse_erase AFTER DELETE ON users
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
             EXECUTE FUNCTION refuse_at_commit()`,
        );
        const before = await w.state();
        await assertFailed(
          await via.call("passkey", "delete", a.token, good),
          via,
          a,
          { error: "23P01" },
        );
        assert.deepEqual(await w.state(), before);
        await w.admin.query("DROP TRIGGER refuse_erase ON users");

        // What a later table would do if nobody taught the erase about it.
        await w.admin.query(
          "CREATE TABLE added_later (owner uuid NOT NULL REFERENCES users(id))",
        );
        await w.admin.query("INSERT INTO added_later VALUES ($1)", [a.id]);
        await assertFailed(
          await via.call("passkey", "delete", a.token, good),
          via,
          a,
          { error: "23503" },
        );
        await w.admin.query("DROP TABLE added_later");
        assert.deepEqual(await w.state(), before);
        assert.equal((await w.link(publicId)).status, 200);
        await assertErased(await via.call("passkey", "delete", a.token, good));
      },
    );

    await t.test(
      "a commit without a yes: the account itself says what happened",
      async () => {
        const dead = (client: PoolClient | Pool) =>
          (
            client as unknown as {
              connection: { stream: { destroy(): void } };
            }
          ).connection.stream.destroy();
        const lost = () => new Error("Connection terminated unexpectedly");
        let next = 4200000403;
        /** One delete whose COMMIT goes through `commit`, and what came of it. */
        async function attempt(
          commit: (
            run: () => Promise<QueryResult>,
            client: PoolClient,
          ) => Promise<QueryResult>,
          {
            again = (run) => run(),
            release = (run) => run(),
          }: {
            /** The statement that reads the account again afterwards. */
            again?: (run: () => Promise<QueryResult>) => Promise<QueryResult>;
            release?: (run: () => void) => void;
          } = {},
        ) {
          const { a, publicId } = await filled(next++);
          let erasing: unknown;
          const via = w.routes(
            watched(w.pool, {
              query: (sql, run, client) => {
                if (erases(sql)) erasing = client;
                if (client === erasing && sql === "COMMIT")
                  return commit(run, client as PoolClient);
                if (erasing && client !== erasing && sql.includes("FROM users"))
                  return again(run);
                return run();
              },
              release: (run, client) =>
                client === erasing ? release(run) : run(),
            }),
            unlimited,
          );
          const good = await w.proof(a);
          const before = await w.state();
          const response = await via.call("passkey", "delete", a.token, good);
          const gone =
            (await w.count(
              "SELECT count(*)::int AS n FROM users WHERE id = $1",
              a.id,
            )) === 0;
          assert.equal((await w.link(publicId)).status, gone ? 404 : 200);
          return { a, via, good, before, response, gone };
        }

        // Committed, and the connection died with the answer: it is a delete.
        const committed = await attempt(async (run, client) => {
          await run();
          dead(client);
          throw lost();
        });
        await assertErased(committed.response);
        assert.ok(committed.gone);
        assert.deepEqual(committed.via.lines, []);

        // The COMMIT is still on its way when the answer is given up on. The
        // second read waits for it instead of finding the old row.
        let finished: Promise<unknown> = Promise.resolve();
        const slow = await attempt(
          (run) => {
            finished = wait(400).then(run);
            return Promise.reject(lost());
          },
          {
            release: (run) => void finished.then(run),
          },
        );
        await assertErased(slow.response);
        assert.ok(slow.gone);

        // The connection died before the COMMIT got there: nothing happened,
        // the page may say so, and the same proof is still good.
        const never = await attempt((run, client) => {
          dead(client);
          return run();
        });
        await assertFailed(never.response, never.via, never.a, {
          error: "Error",
        });
        assert.ok(!never.gone);
        assert.deepEqual(await w.state(), never.before);
        await assertErased(
          await w
            .routes(w.pool, unlimited)
            .call("passkey", "delete", never.a.token, never.good),
        );

        // An earlier failure nobody noticed: PostgreSQL answers the COMMIT with
        // ROLLBACK, and that is no delete either.
        const ruined = await attempt(async (run, client) => {
          await client.query("SELECT 1/0").catch(() => undefined);
          return run();
        });
        await assertFailed(ruined.response, ruined.via, ruined.a, {
          error: "Error",
        });
        assert.ok(!ruined.gone);
        assert.deepEqual(await w.state(), ruined.before);

        // Nobody answers the second question either: whichever of the two it
        // was, the answer is that nobody knows.
        const unreadable = () =>
          Promise.reject(
            Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            }),
          );
        for (const [commit, gone] of [
          [
            async (run: () => Promise<QueryResult>, client: PoolClient) => {
              await run();
              dead(client);
              throw Object.assign(lost(), { code: "ECONNRESET" });
            },
            true,
          ],
          [
            (run: () => Promise<QueryResult>, client: PoolClient) => {
              dead(client);
              return Promise.reject(
                Object.assign(lost(), { code: "ECONNRESET" }),
              );
            },
            false,
          ],
        ] as const) {
          const unknown = await attempt(commit, { again: unreadable });
          await assertFailed(unknown.response, unknown.via, unknown.a, {
            code: "outcome_unknown",
            event: "delete_outcome_unknown",
            error: "ECONNRESET",
          });
          assert.equal(unknown.gone, gone);
        }
      },
    );
  } finally {
    await w.close();
  }
});

test("an erase among other work", { timeout: 300_000 }, async (t) => {
  const w = await openWorld("erase_races");
  try {
    const plain = w.routes(w.pool, unlimited);
    let next = 4200000501;

    /** An account with one annotated record and a job its worker has claimed. */
    async function working() {
      const a = await w.account("passkey");
      const record = await w.asns.add(a.token, { asNumber: next++ });
      const prefix = await w.seeds.prefix(a.id, record.id, network.shared);
      await w.jobs.enqueue(
        a.token,
        record.id,
        randomUUID().replaceAll("-", ""),
      );
      const claim = (await w.queue.claim())!;
      assert.equal(claim.userAsnId, record.id);
      const bytes = feed(network.shared, "In flight");
      const version = {
        id: randomUUID(),
        contentSha256: sha256(bytes),
        byteSize: bytes.byteLength,
        lineCount: 1,
      };
      await w.files.writeFeedVersion(version.id, bytes);
      return { a, record, prefix, claim, version };
    }

    /** Until this many backends wait, one behind another, for the one named. */
    async function behind(pid: number, waiting: number) {
      for (let attempt = 0; ; attempt += 1) {
        const n = await w.count(
          `WITH RECURSIVE queue AS (
             SELECT pid FROM pg_stat_activity
              WHERE $1 = ANY (pg_blocking_pids(pid))
             UNION
             SELECT s.pid FROM pg_stat_activity s
               JOIN queue q ON q.pid = ANY (pg_blocking_pids(s.pid))
           ) SELECT count(*)::int AS n FROM queue`,
          pid,
        );
        if (n >= waiting) return;
        assert.ok(attempt < 500, `${n} of ${waiting} ever waited`);
        await wait(10);
      }
    }
    const traces = async (id: string) =>
      [...(await w.everything())]
        .filter(([, list]) => list.some((row) => row.includes(id)))
        .map(([table]) => table);

    await t.test(
      "a publish that finishes during the erase is lost, one that finished first goes with it",
      async () => {
        const late = await working();
        const erase = await held(w, late.a);
        const finishing = w.queue.complete(late.claim, late.version);
        await behind(erase.pid, 1);
        erase.finish();
        await assertErased(await erase.response);
        assert.equal(await finishing, "lost");

        const early = await working();
        const good = await w.proof(early.a, { via: plain });
        // The worker holds the account and the record, and waits for its job.
        const holder = await w.root.connect();
        let response: Promise<Response>;
        try {
          await holder.query("BEGIN");
          const [{ pid }] = (
            await holder.query(
              `SELECT pg_backend_pid() AS pid
                 FROM ${quoteSchema(w.name)}.feed_jobs WHERE id = $1 FOR UPDATE`,
              [early.claim.id],
            )
          ).rows;
          const publishing = w.queue.complete(early.claim, early.version);
          await behind(pid, 1);
          response = plain.call("passkey", "delete", early.a.token, good);
          await behind(pid, 2);
          await holder.query("ROLLBACK");
          assert.equal(await publishing, "ok");
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
        await assertErased(await response);

        for (const { a, record, version } of [late, early]) {
          assert.deepEqual(await traces(a.id), []);
          assert.deepEqual(await traces(version.id), []);
          assert.equal((await w.link(record.publicId)).status, 404);
        }
        assert.equal(await w.queue.claim(), null, "no job is left to claim");
      },
    );

    await t.test(
      "a refresh whose registry answers during the erase writes nothing: 401",
      async () => {
        const { a, record } = await working();
        let asked!: () => void, answer!: () => void;
        const asking = new Promise<void>((resolve) => (asked = resolve));
        const answered = new Promise<void>((resolve) => (answer = resolve));
        const sync = new PostgresPrefixSync(
          w.store,
          {
            async list(_asNumber, now) {
              asked();
              await answered;
              return [{ cidr: "203.0.113.0/24", lastSeenAt: now }];
            },
          },
          w.pool,
        );
        const refresh = prefixSyncHandlers(() => ({
          sync,
          origin,
          limiter: { admit: async () => 0, charge: async () => {} },
        })).create(
          new Request(`${origin}/api/manage/asns/${record.id}/prefix-sync`, {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/json",
              cookie: `geofeed_pg_session=${a.token}`,
            },
            body: "{}",
          }),
          record.id,
        );
        await asking;
        const erase = await held(w, a);
        answer();
        await behind(erase.pid, 1);
        erase.finish();
        await assertErased(await erase.response);
        await assertAnswer(await refresh, 401, "unauthenticated");
        assert.deepEqual(await traces(a.id), []);
        assert.deepEqual(await traces("203.0.113.0/24"), []);
      },
    );

    await t.test(
      "an email its worker already holds is not sent, and one being sent ends quietly",
      async () => {
        for (const sending of [false, true]) {
          const { a } = await working();
          await w.credentials.requestMail(
            a.email,
            "reset_password",
            randomUUID(),
          );
          const sent: string[] = [];
          let started!: () => void, go!: () => void;
          const there = new Promise<void>((resolve) => (started = resolve));
          const gate = new Promise<void>((resolve) => (go = resolve));
          const outbox = new MailOutbox(w.pool, keys, async (message) => {
            started();
            await gate;
            sent.push(message.to);
          });
          const claim = (await outbox.claim())!;
          let delivery: Promise<boolean> | undefined;
          if (sending) {
            delivery = outbox.deliver(claim);
            await there;
          }
          await assertErased(await w.erase(a, plain));
          go();
          assert.equal(await (delivery ?? outbox.deliver(claim)), false);
          assert.deepEqual(sent, sending ? [a.email] : []);
          assert.deepEqual(await traces(a.id), []);
        }
      },
    );

    await t.test(
      "saves, sign-ins and an administrator wait for it, then find nobody",
      async () => {
        const boss = await w.account("passkey", "platform_admin");
        type Work = Awaited<ReturnType<typeof working>>;
        // Three at a time: with the erase that is the application's whole pool.
        const groups: Array<Array<(work: Work) => Promise<unknown>>> = [
          [
            ({ a, record, prefix }) =>
              w.prefixes.setLocation(a.token, record.id, prefix.id, {
                countryCode: "US",
                subdivisionCode: null,
                cityId: null,
                zipcodeId: null,
              }),
            ({ a }) => a.login(),
            ({ a }) => w.asns.add(a.token, { asNumber: 4200000999 }),
          ],
          [
            ({ a, record }) =>
              w.jobs.enqueue(
                a.token,
                record.id,
                randomUUID().replaceAll("-", ""),
              ),
            ({ a, record }) =>
              w.moderation.setAsnBlock(boss.token, a.id, record.id, true, {}),
            ({ a }) => w.moderation.disable(boss.token, a.id, {}),
          ],
        ];
        for (const group of groups) {
          const work = await working();
          const erase = await held(w, work.a);
          const running = group.map((start) =>
            start(work).then(
              () => assert.fail("it wrote to an account that is going"),
              (error: unknown) => error,
            ),
          );
          await behind(erase.pid, running.length);
          erase.finish();
          await assertErased(await erase.response);
          for (const error of await Promise.all(running))
            assert.ok(
              error instanceof IdentityFailure ||
                error instanceof CatalogFailure ||
                (error as { code?: string }).code === "not_found",
              String(error),
            );
          assert.deepEqual(await traces(work.a.id), []);
        }
      },
    );

    await t.test(
      "saves pouring in from another browser: each is in time or refused",
      async () => {
        const { a } = await working();
        const elsewhere = await w.signIn(a);
        const good = await w.proof(a, { via: plain });
        let saved = 0;
        /** One tab, saving again and again until it is turned away. */
        const tab = async (name: string) => {
          for (let index = 0; index < 5_000; index += 1) {
            try {
              await w.locations.addCity(elsewhere, {
                countryCode: "HK",
                subdivisionCode: "NKT",
                name: `${name} ${index}`,
              });
              saved += 1;
            } catch (error) {
              assert.ok(error instanceof IdentityFailure, String(error));
              return error.code;
            }
          }
          return assert.fail("nobody turned it away");
        };
        const tabs = ["Left", "Right"].map(tab);
        while (saved < 10) await wait(1);
        await assertErased(
          await plain.call("passkey", "delete", a.token, good),
        );
        assert.deepEqual(await Promise.all(tabs), [
          "unauthenticated",
          "unauthenticated",
        ]);
        assert.deepEqual(await traces(a.id), []);
      },
    );

    await t.test(
      "signing up with the same address during the erase waits for its outcome",
      async () => {
        // At work, when the old row is only marked, and just before the end.
        for (const [at, fail] of [
          ["DELETE FROM prefixes", false],
          ["DELETE FROM prefixes", true],
          ["COMMIT", false],
          ["COMMIT", true],
        ] as const) {
          const { a } = await working();
          const erase = await held(w, a, { at, fail });
          const signUp = w.credentials.register(
            a.email,
            "another long password",
            randomUUID(),
          );
          await behind(erase.pid, 1);
          erase.finish();
          const response = await erase.response;
          await signUp;
          const [user, ...more] = await w.rows<{ id: string; status: string }>(
            "SELECT id, status FROM users WHERE email = $1",
            a.email,
          );
          assert.deepEqual(more, []);
          const mail = await w.count(
            `SELECT count(*)::int AS n FROM mail_outbox m
               JOIN identity_tokens t ON t.id = m.token_id
              WHERE t.user_id = $1 AND t.purpose = 'verify_email'`,
            user.id,
          );
          if (fail) {
            // Nothing was erased, so the address was taken all along.
            await assertAnswer(response, 503, "unavailable");
            assert.deepEqual([user.id, user.status, mail], [a.id, "active", 0]);
          } else {
            await assertErased(response);
            assert.notEqual(user.id, a.id);
            assert.deepEqual([user.status, mail], ["pending", 1]);
          }
        }
      },
    );

    await t.test(
      "a dictionary sync: the erase waits for one, and two erases share its list",
      async () => {
        const boss = await w.account("passkey", "platform_admin");
        const alone = await working();
        const good = await w.proof(alone.a, { via: plain });
        await assertErased(
          await waitsForApply(w.admin, () =>
            plain.call("passkey", "delete", alone.a.token, good),
          ),
        );
        for (let round = 0; round < 5; round += 1) {
          const pair = [await working(), await working()];
          const ids = pair.map(({ record }) => record.id);
          const outsider = randomUUID();
          await w.admin.query(
            `INSERT INTO location_dictionary_syncs
               (version, synced_by, countries_added, countries_renamed, subdivisions_added, bumped_record_ids)
             SELECT '4.20.1', $1, 0, 0, 1,
                    CASE WHEN g % 2 = 0 THEN $2::uuid[] ELSE $3::uuid[] END
               FROM generate_series(1, 20) g`,
            [boss.id, [ids[0], outsider, ids[1]], [ids[1], outsider, ids[0]]],
          );
          const proofs = [
            await w.proof(pair[0].a, { via: plain }),
            await w.proof(pair[1].a, { via: plain }),
          ];
          const answers = await Promise.all(
            pair.map(({ a }, index) =>
              plain.call("passkey", "delete", a.token, proofs[index]),
            ),
          );
          for (const answer of answers) await assertErased(answer);
          assert.deepEqual(
            await w.rows(
              `SELECT DISTINCT bumped_record_ids AS left FROM location_dictionary_syncs
                WHERE $1 = ANY (bumped_record_ids)`,
              outsider,
            ),
            [{ left: [outsider] }],
          );
        }
      },
    );
  } finally {
    await w.close();
  }
});

test("an owner with a big account", { timeout: 300_000 }, async (t) => {
  const w = await openWorld("erase_big");
  try {
    const plain = w.routes(w.pool, unlimited);
    const [records, networks, places] = [20, 5_000, 4_000];
    const a = await w.account("passkey");
    await w.admin.query("SET statement_timeout = 0");
    await w.admin.query(
      `INSERT INTO cities (user_id, name, country_code)
       SELECT $1, 'City ' || g, 'HK' FROM generate_series(1, $2::int) g`,
      [a.id, places],
    );
    await w.admin.query(
      `INSERT INTO zipcodes (user_id, code, country_code, city_id)
       SELECT user_id, 'Z' || name, country_code, id FROM cities WHERE user_id = $1`,
      [a.id],
    );
    // For the speed of this seed alone. The networks below get no statistics,
    // as in the first minute after an import.
    await w.admin.query("ANALYZE cities, zipcodes");
    for (let index = 0; index < records; index += 1) {
      const record = await w.seeds.record(a.id, 4200000701 + index);
      await w.admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, city_id, zipcode_id)
         SELECT $1, $2, set_masklen(('10.0.0.0'::inet + n * 256)::cidr, 24), 'HK', z.city_id, z.id
           FROM (SELECT id, city_id, row_number() OVER (ORDER BY id) - 1 AS k
                   FROM zipcodes WHERE user_id = $1) z
           JOIN generate_series(0, $3::int - 1) n ON n % $4::int = z.k`,
        [a.id, record.id, networks, places],
      );
      await w.admin.query(
        `INSERT INTO feed_versions (id, user_asn_id, version, state, content_sha256, byte_size, line_count)
         SELECT gen_random_uuid(), $1, v, 'successful', repeat('a', 64), 10, 1
           FROM generate_series(1, 5) v`,
        [record.id],
      );
    }
    await w.admin.query(
      `INSERT INTO identity_audit_events (actor_user_id, target_user_id, action, metadata)
       SELECT $1, $1, 'mfa_login', '{"device": "Chrome"}' FROM generate_series(1, 2000)`,
      [a.id],
    );
    const owned = async (id: string) =>
      (
        await w.rows<Record<string, number>>(
          `SELECT (SELECT count(*)::int FROM user_asns WHERE user_id = $1) AS records,
                  (SELECT count(*)::int FROM prefixes WHERE user_id = $1) AS networks,
                  (SELECT count(*)::int FROM cities WHERE user_id = $1) AS cities,
                  (SELECT count(*)::int FROM zipcodes WHERE user_id = $1) AS zipcodes`,
          id,
        )
      )[0];
    assert.deepEqual(await owned(a.id), {
      records,
      networks: records * networks,
      cities: places,
      zipcodes: places,
    });

    // Somebody else, all the while: sign in, move a network, publish it.
    const other = await w.account("passkey");
    const theirs = await w.asns.add(other.token, { asNumber: 4200000701 });
    const moved = await w.seeds.prefix(other.id, theirs.id, network.shared);
    const slowest = { "sign in": 0, save: 0, publish: 0 };
    let rounds = 0;
    let erasing = true;
    async function timed<T>(step: keyof typeof slowest, run: () => Promise<T>) {
      const from = performance.now();
      const result = await run();
      slowest[step] = Math.max(slowest[step], performance.now() - from);
      return result;
    }
    const neighbour = (async () => {
      while (erasing) {
        const token = await timed("sign in", () => w.signIn(other, plain));
        await timed("save", () =>
          w.prefixes.setLocation(token, theirs.id, moved.id, {
            countryCode: rounds % 2 ? "US" : "HK",
            subdivisionCode: null,
            cityId: null,
            zipcodeId: null,
          }),
        );
        await timed("publish", () =>
          w.publish(
            token,
            theirs.id,
            feed(network.shared, `Round ${rounds + 1}`),
          ),
        );
        rounds += 1;
      }
    })();

    const started = performance.now();
    const erase = await held(w, a);
    let took = performance.now() - started;
    // It has deleted everything and holds every lock it takes: whatever the
    // other account is doing ends, and a whole round after that one too.
    const whole = rounds + 2;
    while (rounds < whole) await Promise.race([neighbour, wait(5)]);
    erasing = false;
    await neighbour;
    const committing = performance.now();
    erase.finish();
    await assertErased(await erase.response);
    took += performance.now() - committing;

    t.diagnostic(
      `Erased ${records * networks} networks in ${took.toFixed(0)} ms; ${rounds} rounds of another account, slowest ${Object.entries(
        slowest,
      )
        .map(([step, ms]) => `${step} ${ms.toFixed(0)} ms`)
        .join(", ")}`,
    );
    assert.ok(took < 10_000, `${took} ms`);
    for (const [step, ms] of Object.entries(slowest))
      assert.ok(ms < 5_000, `${step} took ${ms} ms`);
    assert.deepEqual(await owned(a.id), {
      records: 0,
      networks: 0,
      cities: 0,
      zipcodes: 0,
    });
    assert.deepEqual(await owned(other.id), {
      records: 1,
      networks: 1,
      cities: 0,
      zipcodes: 0,
    });
    assert.equal(
      await (await w.link(theirs.publicId)).text(),
      feed(network.shared, `Round ${rounds}`).toString(),
    );
  } finally {
    await w.close();
  }
});
