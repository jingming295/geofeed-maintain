import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "otplib";
import type { Pool, PoolClient, QueryResult } from "pg";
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
import { PostgresPublication } from "../../src/infra/db/publication";
import { PostgresUserAsns } from "../../src/infra/db/user-asns";
import { FileFeedStore } from "../../src/infra/feed-store/file-store";
import type { MfaBegin } from "../../src/modules/identity/application/mfa";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { identityHandlers } from "../../src/server/identity/http";
import { mfaHandlers } from "../../src/server/identity/mfa-http";
import { passkeyHandlers } from "../../src/server/identity/passkey-http";
import { publicationHandlers } from "../../src/server/publication/http";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";
import { catalogRows, testSchema } from "./catalog-fixture";
import { authenticator } from "./passkey-fixture";

/*
 * What the two erase suites share: an owner's own delete (ticket 10) and the
 * clean-up of stale accounts (ticket 11). One schema with the application's own
 * services and routes over it, real second factors, a hand on every statement,
 * and a reading of every table that says what an erase left behind.
 */

const rootConfig = readPostgresConfig(process.env, "test");
export const origin = "https://identity.example.test";
const passkeyConfig = { origin, rpId: "identity.example.test" };
export const password = "Erase account test password";
export const keys = { active: "test", keys: { test: randomBytes(32) } };

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const wait = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export type Kind = "passkey" | "totp";
export type Account = {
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
export type Body = Record<string, unknown>;
export type Limiter = Pick<PostgresCredentials, "throttle">;
export type Rows = Map<string, string[]>;

/**
 * `pool`, with a hand on everything its clients do: `query` runs a statement, or
 * something else in its place, and `release` hands the client back. `client` is
 * the connection and tells one transaction from the next.
 */
export function watched(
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

/** One schema with the application's own services and routes over it. */
export async function openWorld(label: string) {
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
    /** For a pool beside the application's own, on the same schema. */
    const config = readPostgresConfig(process.env, "test", {
      searchPath: name,
    });
    // The application's own pool: four connections for everything it does.
    const pool = (opened = createPostgresPool(config));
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
    /** The tables that still hold this id, or whatever else it names. */
    const traces = async (id: string) =>
      [...(await everything())]
        .filter(([, list]) => list.some((row) => row.includes(id)))
        .map(([table]) => table);

    /** Until this many backends wait, one behind another, for the one named. */
    async function behind(pid: number, waiting: number) {
      for (let attempt = 0; ; attempt += 1) {
        const n = await count(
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
      config,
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
      traces,
      behind,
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
export type World = Awaited<ReturnType<typeof openWorld>>;

/** For the tests that try more often than any person could. */
export const unlimited: Limiter = { throttle: async () => 0 };

/** The one answer that says the account is gone, and the browser's cookie with it. */
export async function assertErased(response: Response) {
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
export async function assertAnswer(
  response: Response,
  status: number,
  code: string,
) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.code, code);
  assert.equal(body.data, undefined);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
}

/** The rows of `after` that `before` did not have, table by table. */
export const added = (before: Rows, after: Rows): Rows =>
  new Map(
    [...after].map(([table, list]) => {
      const known = new Set(before.get(table));
      return [table, list.filter((row) => !known.has(row))];
    }),
  );

export const network = { shared: "198.51.100.0/24", own: "2001:db8:4242::/48" };

/** A line per place, so each record's bytes are its own. */
export const feed = (cidr: string, place: string) =>
  Buffer.from(`${cidr},HK,HK-NKT,${place},999077\r\n`);

/**
 * Somebody else at work until `stop`, round after round: sign in, move a
 * network, publish it, read the link. `slowest` is the longest each step took.
 */
export async function bystander(w: World, asNumber: number) {
  const via = w.routes(w.pool, unlimited);
  const other = await w.account("passkey");
  const record = await w.asns.add(other.token, { asNumber });
  const moved = await w.seeds.prefix(other.id, record.id, network.shared);
  const slowest = { "sign in": 0, save: 0, publish: 0, link: 0 };
  let done = 0;
  let going = true;
  async function timed<T>(step: keyof typeof slowest, run: () => Promise<T>) {
    const from = performance.now();
    const result = await run();
    slowest[step] = Math.max(slowest[step], performance.now() - from);
    return result;
  }
  const bytes = (round: number) => feed(network.shared, `Round ${round}`);
  /** Its link answers with what its last round published. */
  const assertServed = async () =>
    assert.equal(
      await (await w.link(record.publicId)).text(),
      bytes(done).toString(),
    );
  const work = (async () => {
    while (going) {
      const token = await timed("sign in", () => w.signIn(other, via));
      await timed("save", () =>
        w.prefixes.setLocation(token, record.id, moved.id, {
          countryCode: done % 2 ? "US" : "HK",
          subdivisionCode: null,
          cityId: null,
          zipcodeId: null,
        }),
      );
      await timed("publish", () =>
        w.publish(token, record.id, bytes(done + 1)),
      );
      done += 1;
      await timed("link", assertServed);
    }
  })();
  // `rounds` and `stop` pass a failure on; until then it is nobody's.
  work.catch(() => undefined);
  return {
    id: other.id,
    assertServed,
    /** Until the round it is in is over, and `more` whole ones after it. */
    async rounds(more: number) {
      const enough = done + 1 + more;
      while (done < enough) await Promise.race([work, wait(5)]);
    },
    /** Ends the last round, and says how long its steps took. */
    async stop() {
      going = false;
      await work;
      for (const [step, ms] of Object.entries(slowest))
        assert.ok(ms < 5_000, `${step} took ${ms} ms`);
      return `${done} rounds of another account, slowest ${Object.entries(
        slowest,
      )
        .map(([step, ms]) => `${step} ${ms.toFixed(0)} ms`)
        .join(", ")}`;
    },
  };
}
