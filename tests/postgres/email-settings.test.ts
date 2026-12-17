import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { promisify } from "node:util";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import {
  PostgresEmailSettings,
  readSiteGateway,
} from "../../src/infra/db/email-settings";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection, quoteSchema } from "../../src/infra/db/migrate";
import { encryptMail, type MailKeys } from "../../src/infra/mail/crypto";
import { MailOutbox, runSiteMail } from "../../src/infra/mail/outbox";
import {
  createSmtpSender,
  SmtpFailure,
  type MailMessage,
  type SmtpConfig,
} from "../../src/infra/mail/smtp";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import type { SavedEmailSettings } from "../../src/modules/settings/domain/email";
import type { SourceConfig } from "../../src/server/identity/password-http";
import { emailSettingsHandlers } from "../../src/server/settings/email-http";
import { fixture, noStore, testSchema } from "./catalog-fixture";
import {
  startGateway,
  testCertificate,
  type GatewayScript,
} from "../mail/gateway";

/*
 * Ticket 9: the site's email settings, one subtest per row of the plan's I/O
 * matrix. Every request goes through the real handlers with a real `Request`,
 * every email through the real sender to a gateway on the loopback, and
 * "nothing changes" is a before/after snapshot of every row a request could
 * touch. The last subtest looks for the SMTP password everywhere it must not be.
 */

const rootConfig = readPostgresConfig(process.env, "test");
const origin = "https://site.example.test";
const signInPassword = "correct horse battery staple";
const smtpPassword = "smtp-pw-Zk4v!9-never-shown";
const nextSmtpPassword = "smtp-pw-Xe7q?2-never-shown";
const keys: MailKeys = { active: "first", keys: { first: randomBytes(32) } };
// What every scripted refusal says, so that a test can tell when it got out.
const gatewayWords = "gateway-said-this";
const settingsPath = "/api/admin/settings/email";

const unauthenticated = {
  code: "unauthenticated",
  message: "Identity service: unauthenticated.",
};
const forbidden = {
  code: "forbidden",
  message: "Identity service: forbidden.",
};
const invalidRequest = {
  code: "invalid_request",
  message: "Identity service: invalid_request.",
};
/** The answer to one refused field. */
const refusedField = (field: string, reason: string, savedHost?: string) => ({
  code: "invalid_request",
  message: "Check the email settings.",
  field,
  reason,
  ...(savedHost ? { savedHost } : {}),
});

/** Rebuild the guarded test URL for an owned per-run database. */
function databaseUrl(name: string): string {
  const user = encodeURIComponent(rootConfig.user),
    secret = encodeURIComponent(rootConfig.password),
    host = rootConfig.host.includes(":")
      ? `[${rootConfig.host}]`
      : rootConfig.host,
    query = rootConfig.ssl ? "?sslmode=verify-full" : "";
  return `postgresql://${rootConfig.password ? `${user}:${secret}` : user}@${host}:${rootConfig.port}/${name}${query}`;
}

test("PostgreSQL email settings", { timeout: 240_000 }, async (t) => {
  const root = createPostgresPool(rootConfig);
  const admin = await root.connect();
  const certificate = await testCertificate();
  // One gateway under two names: its certificate is for both, and it can tell
  // which password each name was given.
  const gateway = await startGateway("tls", certificate);
  const upgrading = await startGateway("starttls", certificate);
  const sender = (settings: SmtpConfig) =>
    createSmtpSender(settings, certificate.cert);
  let pool: Pool | undefined;
  let name: string | undefined;

  // Everything the site says in this test: answers, log lines, process output.
  const said: string[] = [];
  const consoles = ["log", "info", "warn", "error"] as const;
  const originals = consoles.map((method) => console[method]);

  try {
    assert.match(
      (await admin.query("SELECT current_database() AS db")).rows[0].db,
      /^geofeed_test_/,
    );
    name = await testSchema(admin, "email_settings_run");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    const db = pool;
    db.on("error", () => {});
    db.on("connect", (client) => client.on("error", () => {}));
    for (const method of consoles)
      console[method] = (...values: unknown[]) => {
        said.push(values.map(String).join(" "));
      };

    const store = new PostgresIdentityStore(db);
    const credentials = new PostgresCredentials(db, store, { keys, origin });
    const settings = new PostgresEmailSettings(
      db,
      store,
      credentials,
      { keys, origin },
      sender,
    );
    const limited: string[] = [];
    const handlersFor = (
      source: SourceConfig = { mode: "shared" },
      through = settings,
    ) =>
      emailSettingsHandlers(() => ({
        settings: through,
        origin,
        source: () => source,
        logRateLimit: (line) => {
          said.push(line);
          limited.push(line);
        },
      }));
    const handlers = handlersFor();
    const signInHash = await hashPlainPassword(signInPassword);

    async function account(role: "platform_admin" | "user" = "platform_admin") {
      const email = `${randomUUID()}@example.test`;
      const id = (
        await admin.query(
          `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
           VALUES ($1,$2,'argon2id',$3,'active',$4,'email') RETURNING id`,
          [email, signInHash, role, new Date()],
        )
      ).rows[0].id as string;
      const midway = await store.issueSession(id, "password_verified", fixture);
      const { token } = await store.rotateSession(
        midway.token,
        "full",
        fixture,
      );
      return { id, email, token };
    }
    const operator = await account();
    const colleague = await account();

    /** The fields of one save or test, as the page sends them. */
    const fields = (over: Record<string, unknown> = {}) => ({
      host: "localhost",
      port: gateway.port,
      mode: "tls",
      username: "mailer",
      password: smtpPassword,
      from: "noreply@example.test",
      ...over,
    });
    type Call = {
      token?: string | null;
      origin?: string | null;
      contentType?: string;
      ip?: string;
      handler?: (request: Request) => Promise<Response>;
    };
    async function post(
      path: "" | "/test",
      body: unknown,
      { token = operator.token, ...options }: Call = {},
    ) {
      const headers: Record<string, string> = {
        "content-type": options.contentType ?? "application/json",
      };
      if (options.origin !== null) headers.origin = options.origin ?? origin;
      if (token) headers.cookie = `geofeed_pg_session=${token}`;
      if (options.ip) headers["x-real-ip"] = options.ip;
      const handler =
        options.handler ?? (path === "" ? handlers.save : handlers.test);
      const response = await handler(
        new Request(`${origin}${settingsPath}${path}`, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      );
      noStore(response);
      assert.equal(response.headers.get("set-cookie"), null);
      const text = await response.text();
      said.push(text);
      return {
        status: response.status,
        body: JSON.parse(text) as Record<string, unknown>,
        retryAfter: Number(response.headers.get("retry-after")),
      };
    }
    const save = (over: Record<string, unknown> = {}, call?: Call) =>
      post("", { ...fields(), currentPassword: signInPassword, ...over }, call);
    const sendTest = (over: Record<string, unknown> = {}, call?: Call) =>
      post("/test", { ...fields(), to: "ada@example.test", ...over }, call);

    /** One password reset waiting to go out, and its row in the queue. */
    async function queued() {
      const reader = await account("user");
      await credentials.requestMail(reader.email, "reset_password", "fixture");
      const row = async () =>
        (
          await admin.query(
            `SELECT m.* FROM mail_outbox m JOIN identity_tokens t ON t.id = m.token_id
              WHERE t.user_id = $1`,
            [reader.id],
          )
        ).rows[0];
      return { ...reader, outbox: (await row()).id as string, row };
    }
    const work = (through = sender, mailKeys = keys) =>
      runSiteMail(db, mailKeys, undefined, through);

    // Every row a save, a test or the worker could touch.
    const rows = async () => ({
      settings: (await admin.query("SELECT * FROM email_settings")).rows,
      audits: (
        await admin.query(
          "SELECT action, actor_user_id, target_user_id, metadata FROM identity_audit_events ORDER BY created_at, id",
        )
      ).rows,
      queue: (await admin.query("SELECT * FROM mail_outbox ORDER BY id")).rows,
    });
    /** Both gateways as if never contacted, and no settings, mail or limits. */
    async function fresh() {
      for (const each of [gateway, upgrading]) {
        each.script = {};
        each.connections = 0;
        each.logins.length = 0;
        each.messages.length = 0;
      }
      for (const table of [
        "email_settings",
        "mail_outbox",
        "identity_rate_counters",
        "identity_audit_events",
      ])
        await admin.query(`DELETE FROM ${table}`);
    }

    await t.test(
      "never set up: nothing saved to read, and the worker cleans up, sends nothing and uses no try, whatever the environment holds",
      async () => {
        await fresh();
        const waiting = await queued();
        const late = await queued();
        await admin.query(
          "UPDATE mail_outbox SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
          [late.outbox],
        );
        const environment = {
          IDENTITY_SMTP_HOST: "localhost",
          IDENTITY_SMTP_PORT: String(gateway.port),
          IDENTITY_SMTP_MODE: "tls",
          IDENTITY_SMTP_USER: "from-the-environment",
          IDENTITY_SMTP_PASSWORD: smtpPassword,
          IDENTITY_SMTP_FROM: "environment@example.test",
        };
        Object.assign(process.env, environment);
        try {
          assert.equal(await settings.read(operator.token), null);
          assert.deepEqual(await readSiteGateway(db, keys), {
            waiting: "not_set_up",
          });
          for (let run = 0; run < 6; run++)
            assert.deepEqual(await work(), {
              processed: 0,
              sent: 0,
              waiting: "not_set_up",
            });
        } finally {
          for (const variable of Object.keys(environment))
            delete process.env[variable];
        }
        assert.equal(gateway.connections, 0);
        const row = await waiting.row();
        assert.equal(row.state, "queued");
        assert.equal(row.attempts, 0);
        assert.ok(row.ciphertext);
        // It still expires on time, and then holds nothing.
        const gone = await late.row();
        assert.equal(gone.state, "expired");
        assert.equal(gone.ciphertext, null);
      },
    );

    await t.test(
      "a save: the row and its audit row together, the password as ciphertext, and the next batch goes out through it",
      async () => {
        await fresh();
        const waiting = await queued();
        const response = await save({
          host: " LocalHost ",
          port: ` ${gateway.port} `,
          username: " mailer ",
          from: " NoReply@Example.test ",
        });
        assert.equal(response.status, 200);
        const { settings: answered } = response.body.data as {
          settings: SavedEmailSettings;
        };
        assert.deepEqual(response.body, {
          code: 0,
          message: "Email settings saved.",
          data: {
            settings: {
              host: "localhost",
              port: gateway.port,
              mode: "tls",
              username: "mailer",
              from: "noreply@example.test",
              passwordReadable: true,
              changedAt: answered.changedAt,
              changedBy: operator.email,
            },
          },
        });
        assert.ok(
          Math.abs(Date.now() - Date.parse(answered.changedAt)) < 60_000,
        );
        // The page reads back exactly what the save answered.
        assert.deepEqual(await settings.read(operator.token), answered);
        assert.deepEqual(await settings.read(colleague.token), answered);

        const { settings: stored, audits } = await rows();
        assert.equal(stored.length, 1);
        assert.equal(stored[0].key, "global");
        assert.equal(stored[0].changed_by, operator.id);
        assert.equal(stored[0].password_key_id, keys.active);
        assert.ok(!JSON.stringify(stored).includes(smtpPassword));
        assert.deepEqual(audits, [
          {
            action: "save_email_settings",
            actor_user_id: operator.id,
            target_user_id: operator.id,
            metadata: {
              changed:
                "server, encryption, port, username, SMTP password, From address",
            },
          },
        ]);
        // A save contacts nothing; the batch after it does.
        assert.equal(gateway.connections, 0);
        assert.deepEqual(await work(), { processed: 1, sent: 1 });
        assert.deepEqual(gateway.logins, [
          { user: "mailer", password: smtpPassword },
        ]);
        assert.equal(gateway.messages.length, 1);
        assert.equal(gateway.messages[0].from, "noreply@example.test");
        assert.equal(gateway.messages[0].to, waiting.email);
        assert.equal((await waiting.row()).state, "succeeded");

        // Only what moved is named, and a save that moves nothing says so.
        assert.equal(
          (await save({ password: "", username: "relay" })).status,
          200,
        );
        assert.equal(
          (
            await save({
              password: nextSmtpPassword,
              username: "relay",
              from: "site@example.test",
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await save({
              password: "",
              username: "relay",
              from: "site@example.test",
            })
          ).status,
          200,
        );
        assert.deepEqual(
          (await rows()).audits.slice(1).map((row) => row.metadata),
          [
            { changed: "username" },
            { changed: "SMTP password, From address" },
            { changed: "nothing" },
          ],
        );
        assert.equal((await rows()).settings.length, 1);
      },
    );

    await t.test(
      "password unreadable: the other fields stay, mail waits with its tries, and a new password releases it",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const waiting = await queued();
        // The site now holds another mail key, and not the one of that save.
        const rotated: MailKeys = {
          active: "second",
          keys: { second: randomBytes(32) },
        };
        const under = (mailKeys: MailKeys) =>
          new PostgresEmailSettings(
            db,
            store,
            credentials,
            { keys: mailKeys, origin },
            sender,
          );
        const after = under(rotated);
        const saved = await after.read(operator.token);
        assert.equal(saved?.passwordReadable, false);
        assert.equal(saved?.host, "localhost");
        assert.equal(saved?.username, "mailer");
        assert.equal(saved?.from, "noreply@example.test");
        assert.deepEqual(await work(sender, rotated), {
          processed: 0,
          sent: 0,
          waiting: "password_unreadable",
        });
        // The outbox row is under the first key too; only its tries matter here.
        assert.equal((await waiting.row()).attempts, 0);
        assert.equal((await waiting.row()).state, "queued");

        // There is no saved password to keep, for this server or another.
        const { save: saveUnder, test: testUnder } = handlersFor(
          undefined,
          after,
        );
        for (const host of ["localhost", "127.0.0.1"]) {
          const blank = { host, password: "" };
          for (const refused of [
            await save(blank, { handler: saveUnder }),
            await sendTest(blank, { handler: testUnder }),
          ]) {
            assert.equal(refused.status, 400);
            assert.deepEqual(refused.body, refusedField("password", "missing"));
          }
        }
        assert.equal(gateway.connections, 0);

        // Both keys held again for a while, the new one active: a save moves
        // the password to it, and then the old one can go.
        const both: MailKeys = {
          active: "second",
          keys: { ...keys.keys, ...rotated.keys },
        };
        const kept = await save(
          { password: "" },
          { handler: handlersFor(undefined, under(both)).save },
        );
        assert.equal(kept.status, 200);
        assert.equal(
          (
            await admin.query(
              "SELECT password_key_id AS id FROM email_settings",
            )
          ).rows[0].id,
          "second",
        );
        assert.deepEqual(await readSiteGateway(db, rotated), {
          gateway: {
            host: "localhost",
            port: gateway.port,
            mode: "tls",
            user: "mailer",
            password: smtpPassword,
            from: "noreply@example.test",
          },
        });
        assert.deepEqual(await work(sender, both), { processed: 1, sent: 1 });
        assert.equal((await waiting.row()).state, "succeeded");
      },
    );

    await t.test(
      "a blank SMTP password keeps the saved one, for the server it was saved for and no other",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        assert.equal((await sendTest({ password: "" })).status, 200);
        assert.equal(
          (await save({ password: "", host: "LOCALHOST", username: "relay" }))
            .status,
          200,
        );
        assert.equal((await sendTest({ password: "" })).status, 200);
        assert.deepEqual(
          gateway.logins.map((login) => login.password),
          [smtpPassword, smtpPassword],
        );

        const before = await rows();
        const { connections } = gateway;
        for (const refused of [
          await save({ password: "", host: "127.0.0.1" }),
          await sendTest({ password: "", host: "127.0.0.1" }),
        ]) {
          assert.equal(refused.status, 400);
          assert.deepEqual(
            refused.body,
            refusedField("password", "new_server", "localhost"),
          );
        }
        assert.equal(gateway.connections, connections);
        assert.deepEqual(await rows(), before);

        // Its own password makes the other server fine.
        assert.equal(
          (await save({ password: nextSmtpPassword, host: "127.0.0.1" }))
            .status,
          200,
        );
        assert.equal(
          (await sendTest({ password: "", host: "127.0.0.1" })).status,
          200,
        );
        assert.equal(gateway.logins.at(-1)?.password, nextSmtpPassword);

        // A row moved to another server in the database itself: the password is
        // bound to the first one, so it opens for nobody and goes nowhere.
        await admin.query("UPDATE email_settings SET host = 'localhost'");
        assert.deepEqual(await readSiteGateway(db, keys), {
          waiting: "password_unreadable",
        });
        assert.equal(
          (await settings.read(operator.token))?.passwordReadable,
          false,
        );
      },
    );

    await t.test(
      "a server that another admin changed meanwhile: the blank password is refused, naming the new one, before or under the lock",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        // Saved while this page was still open.
        assert.equal(
          (
            await save(
              { host: "127.0.0.1", password: nextSmtpPassword },
              { token: colleague.token },
            )
          ).status,
          200,
        );
        const stale = refusedField("password", "new_server", "127.0.0.1");
        for (const refused of [
          await save({ password: "" }),
          await sendTest({ password: "" }),
        ]) {
          assert.equal(refused.status, 400);
          assert.deepEqual(refused.body, stale);
        }

        // Saved after this request was checked: it is waiting for the row.
        const other = encryptMail(
          keys,
          "geofeed:smtp-password:v1:mail.example.test",
          smtpPassword,
        );
        const holder = await db.connect();
        let response: Awaited<ReturnType<typeof save>>;
        let during: Awaited<ReturnType<typeof rows>>;
        try {
          const { pid } = (await holder.query("SELECT pg_backend_pid() AS pid"))
            .rows[0];
          await holder.query("BEGIN");
          await holder.query(
            "UPDATE email_settings SET host = 'mail.example.test', password_key_id = $1, password_ciphertext = $2",
            [other.keyId, other.ciphertext],
          );
          const saving = save({ host: "127.0.0.1", password: "" });
          for (let tries = 0; ; tries++) {
            const blocked = await admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
              [pid],
            );
            if (blocked.rowCount) break;
            assert.ok(tries < 200, "the save waits for the row");
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          await holder.query("COMMIT");
          during = await rows();
          response = await saving;
        } finally {
          holder.release();
        }
        assert.equal(response.status, 400);
        assert.deepEqual(
          response.body,
          refusedField("password", "new_server", "mail.example.test"),
        );
        assert.deepEqual(await rows(), during);

        // Two first saves at once: the later one wins, and neither fails.
        await fresh();
        const both = await Promise.all([
          save({ username: "one" }),
          save({ username: "two" }, { token: colleague.token }),
        ]);
        assert.deepEqual(
          both.map((each) => each.status),
          [200, 200],
        );
        assert.equal((await rows()).settings.length, 1);
        assert.equal((await rows()).audits.length, 2);
      },
    );

    await t.test(
      "a bad value is a 400 that names the field, for a save and for a test; nothing is written and nothing contacted",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const before = await rows();
        const cases: [Record<string, unknown>, string, string][] = [
          [{ host: "" }, "host", "invalid"],
          [{ host: undefined }, "host", "invalid"],
          [{ host: "smtp://localhost" }, "host", "invalid"],
          [{ host: "localhost:465" }, "host", "invalid"],
          [{ host: "local host" }, "host", "invalid"],
          [{ host: ["localhost"] }, "host", "invalid"],
          [{ mode: "none" }, "mode", "invalid"],
          [{ mode: undefined }, "mode", "invalid"],
          [{ port: "" }, "port", "invalid"],
          [{ port: undefined }, "port", "invalid"],
          [{ port: 0 }, "port", "invalid"],
          [{ port: 65536 }, "port", "invalid"],
          [{ port: 465.5 }, "port", "invalid"],
          [{ port: "0x1d1" }, "port", "invalid"],
          [{ mode: "tls", port: 587 }, "port", "tls_587"],
          [{ mode: "starttls", port: "465" }, "port", "starttls_465"],
          [{ username: "  " }, "username", "missing"],
          [{ username: undefined }, "username", "missing"],
          [{ username: "mailer\r\nMAIL" }, "username", "missing"],
          // Only an empty string keeps the saved password.
          [{ password: undefined }, "password", "missing"],
          [{ password: null }, "password", "missing"],
          [{ password: "two\nlines" }, "password", "missing"],
          [{ from: "" }, "from", "invalid"],
          [{ from: "Site <noreply@example.test>" }, "from", "invalid"],
          [{ from: "a@example.test, b@example.test" }, "from", "invalid"],
        ];
        for (const [over, field, reason] of cases)
          for (const call of [save, sendTest]) {
            await admin.query("DELETE FROM identity_rate_counters");
            const refused = await call(over);
            const label = `${call === save ? "save" : "test"} ${JSON.stringify(over)}`;
            assert.equal(refused.status, 400, label);
            assert.deepEqual(refused.body, refusedField(field, reason), label);
          }
        // The topmost field is the one that is named.
        await admin.query("DELETE FROM identity_rate_counters");
        assert.deepEqual(
          (await save({ port: "x", username: "", from: "", password: null }))
            .body,
          refusedField("port", "invalid"),
        );
        for (const to of [undefined, "", "ada", "ada@example.test\r\nBcc: x"])
          assert.deepEqual(
            (await sendTest({ to })).body,
            refusedField("to", "invalid"),
          );
        assert.deepEqual(await rows(), before);
        assert.equal(gateway.connections, 0);
      },
    );

    await t.test(
      "the sign-in password: wrong, missing or too many tries write nothing, and every try counts",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const before = await rows();
        await admin.query("DELETE FROM identity_rate_counters");

        const wrong = await save({ currentPassword: "not the password" });
        assert.equal(wrong.status, 401);
        assert.deepEqual(wrong.body, unauthenticated);
        for (const currentPassword of ["", undefined, 7]) {
          const missing = await save({ currentPassword });
          assert.equal(missing.status, 400);
          assert.deepEqual(
            missing.body,
            refusedField("currentPassword", "missing"),
          );
        }
        // A value refused before the password was even read counts as well.
        assert.equal((await save({ port: "x" })).status, 400);
        // Five from one source; the sixth is refused although it is right.
        const sixth = await save();
        assert.equal(sixth.status, 429);
        assert.deepEqual(sixth.body, {
          code: "rate_limited",
          message: "Too many attempts. Try again later.",
        });
        assert.ok(sixth.retryAfter >= 1 && sixth.retryAfter <= 900);
        assert.deepEqual(await rows(), before);
        assert.match(
          limited.at(-1) ?? "",
          /"action":"email-settings","buckets":\["email-settings:pair"\],"sourceHash":"[0-9a-f]{8}"/,
        );

        // Another source has its own five, but the account stops at ten. The
        // refused sixth counted too, so four are left.
        const elsewhere = {
          handler: handlersFor({ mode: "trusted-ingress", header: "x-real-ip" })
            .save,
          ip: "192.0.2.7",
        };
        for (let i = 0; i < 4; i++)
          assert.equal(
            (await save({ currentPassword: "not the password" }, elsewhere))
              .status,
            401,
          );
        assert.equal((await save({}, elsewhere)).status, 429);
        assert.deepEqual(await rows(), before);

        // These tries are their own: neither a colleague's save nor this
        // admin's password change and sign-in are any closer to a limit.
        assert.equal((await save({}, { token: colleague.token })).status, 200);
        assert.deepEqual(
          (
            await admin.query(
              "SELECT DISTINCT split_part(bucket, ':', 1) AS action FROM identity_rate_counters ORDER BY action",
            )
          ).rows.map((row) => row.action),
          ["email-settings", "source"],
        );
        // Once the window has passed, the same save goes through.
        await admin.query(
          "UPDATE identity_rate_counters SET expires_at = clock_timestamp() - interval '1 second'",
        );
        assert.equal((await save()).status, 200);
        assert.equal(gateway.connections, 0);
      },
    );

    await t.test(
      "a credential that moved between the check and the lock is refused (401) with nothing written",
      async () => {
        await fresh();
        const moved = await hashPlainPassword("moved in between password");
        for (const [label, sql] of [
          ["the hash", "UPDATE users SET password_hash = $2 WHERE id = $1"],
          [
            "the version",
            "UPDATE users SET auth_version = auth_version + 1 WHERE id = $1 AND $2::text IS NOT NULL",
          ],
          [
            "the role",
            "UPDATE users SET role = 'user' WHERE id = $1 AND $2::text IS NOT NULL",
          ],
        ] as const) {
          const leaving = await account();
          const original = store.authorizedWrite.bind(store);
          // The proof is taken outside the lock; this lands just after it.
          store.authorizedWrite = async (token, scope, callback) => {
            await admin.query(sql, [leaving.id, moved]);
            return original(token, scope, callback);
          };
          let response: Awaited<ReturnType<typeof save>>;
          try {
            response = await save({}, { token: leaving.token });
          } finally {
            store.authorizedWrite = original;
          }
          const status = label === "the role" ? 403 : 401;
          assert.equal(response.status, status, label);
          assert.deepEqual(
            response.body,
            status === 403 ? forbidden : unauthenticated,
            label,
          );
          const { settings: stored, audits } = await rows();
          assert.deepEqual(stored, [], label);
          assert.deepEqual(audits, [], label);
        }
      },
    );

    await t.test(
      "one transaction: when the audit row fails, the settings stay as they were",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const before = await rows();
        await admin.query(
          `ALTER TABLE identity_audit_events ADD CONSTRAINT test_email_settings_failure
             CHECK (action <> 'save_email_settings') NOT VALID`,
        );
        let response: Awaited<ReturnType<typeof save>>;
        try {
          response = await save({ username: "relay" });
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT test_email_settings_failure",
          );
        }
        assert.equal(response.status, 503);
        assert.deepEqual(response.body, {
          code: "unavailable",
          message: "Identity service: unavailable.",
        });
        assert.deepEqual(await rows(), before);
        assert.equal(said.at(-2), "[email settings] request failed (23514)");
      },
    );

    await t.test(
      "a test sends one email through exactly the values it carries; the saved settings and the queue are untouched",
      async () => {
        await fresh();
        assert.equal((await save({ host: "127.0.0.1" })).status, 200);
        await queued();
        const before = await rows();
        // Other values than the saved ones, over TLS and over STARTTLS.
        for (const [over, used] of [
          [{ password: nextSmtpPassword, username: "typed" }, gateway],
          [
            {
              port: upgrading.port,
              mode: "starttls",
              password: nextSmtpPassword,
              username: "typed",
            },
            upgrading,
          ],
        ] as const) {
          const response = await sendTest({
            ...over,
            from: "Typed@example.test",
            to: " Ada@Example.test ",
          });
          assert.equal(response.status, 200);
          assert.deepEqual(response.body, {
            code: 0,
            message: "Test finished.",
            data: { result: "accepted" },
          });
          assert.equal(used.connections, 1);
          assert.deepEqual(used.logins, [
            { user: "typed", password: nextSmtpPassword },
          ]);
          assert.equal(used.messages.length, 1);
          const { from, to, content } = used.messages[0];
          assert.equal(from, "typed@example.test");
          assert.equal(to, "ada@example.test");
          const [head, body] = content.split(/\n\n/);
          assert.match(head, /^Subject: Test email from Geofeed Maintain$/m);
          assert.match(head, /^From: typed@example\.test$/m);
          assert.match(head, /^To: ada@example\.test$/m);
          assert.match(head, /^Message-ID: <[0-9a-f-]{36}@geofeed-maintain>$/m);
          // Unfolded: the content may be wrapped on its way.
          const text = body.replace(/=\n/g, "").replaceAll("=3D", "=").trim();
          assert.match(
            text,
            /^This is a test email\.\nAn administrator of https:\/\/site\.example\.test sent it to check that the site can send email\. You don't need to do anything\.\nSent \d{1,2} [A-Z][a-z]{2,3} \d{4} \d\d:\d\d UTC\.$/,
          );
        }
        assert.deepEqual(await rows(), before);
      },
    );

    await t.test(
      "a test that fails answers its class, never the gateway's words, and leaves everything as it was",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const before = await rows();
        const refused = (code: number, words = "") =>
          `${code} ${gatewayWords} ${words}`.trim();
        const scripts: [GatewayScript, string][] = [
          [{ reply: { greeting: refused(554) } }, "rejected"],
          [{ drop: "greeting" }, "unreachable"],
          [{ reply: { auth: refused(535) } }, "login"],
          [{ reply: { mail: refused(553) } }, "sender"],
          [
            { reply: { rcpt: refused(553, "<noreply@example.test> refused") } },
            "sender",
          ],
          [{ reply: { rcpt: refused(550) } }, "recipient"],
          [{ reply: { end: refused(554) } }, "rejected"],
          [{ drop: "end" }, "unknown"],
        ];
        for (const [script, result] of scripts) {
          await admin.query("DELETE FROM identity_rate_counters");
          gateway.script = script;
          const response = await sendTest();
          assert.equal(response.status, 200, result);
          assert.deepEqual(
            response.body,
            { code: 0, message: "Test finished.", data: { result } },
            JSON.stringify(script),
          );
        }
        gateway.script = {};
        await admin.query("DELETE FROM identity_rate_counters");
        // Nobody vouches for this certificate, and nobody listens there.
        assert.deepEqual(
          (
            await sendTest(
              {},
              {
                handler: handlersFor(
                  undefined,
                  new PostgresEmailSettings(db, store, credentials, {
                    keys,
                    origin,
                  }),
                ).test,
              },
            )
          ).body.data,
          { result: "encryption" },
        );
        const free = createServer();
        await new Promise<void>((resolve) =>
          free.listen(0, "127.0.0.1", resolve),
        );
        const { port } = free.address() as { port: number };
        await new Promise((resolve) => free.close(resolve));
        assert.deepEqual((await sendTest({ port })).body.data, {
          result: "unreachable",
        });
        assert.deepEqual(gateway.messages, []);
        assert.deepEqual(await rows(), before);
      },
    );

    await t.test(
      "the 11th test in 15 minutes is a 429 with the seconds left, and the gateway is not contacted",
      async () => {
        await fresh();
        // A refused value never reaches the gateway, so it does not count.
        for (let i = 0; i < 12; i++)
          assert.equal((await sendTest({ to: "nobody" })).status, 400);
        gateway.script = { reply: { auth: `535 ${gatewayWords}` } };
        for (let i = 0; i < 10; i++)
          assert.equal((await sendTest()).status, 200, `test ${i + 1}`);
        assert.equal(gateway.connections, 10);
        const eleventh = await sendTest();
        assert.equal(eleventh.status, 429);
        assert.equal(eleventh.body.code, "rate_limited");
        assert.ok(eleventh.retryAfter >= 1 && eleventh.retryAfter <= 900);
        assert.equal(gateway.connections, 10);
        assert.match(
          limited.at(-1) ?? "",
          /"action":"email-test","buckets":\["email-test:account"\],"retryAfterSeconds":/,
        );
        // The limit is this admin's, and it is not the one of a save.
        assert.equal(
          (await sendTest({}, { token: colleague.token })).status,
          200,
        );
        assert.equal((await save()).status, 200);
      },
    );

    await t.test(
      "the gateway at fault: one contact, every email keeps its tries, and the next run sends them all",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const waiting = [await queued(), await queued(), await queued()];
        const order = async () =>
          (
            await admin.query(
              "SELECT id FROM mail_outbox ORDER BY available_at, id",
            )
          ).rows.map((row) => row.id as string);
        for (const [script, waitingFor] of [
          [{ reply: { greeting: `421 ${gatewayWords}` } }, "rejected"],
          [{ drop: "greeting" }, "unreachable"],
          [{ reply: { auth: `535 ${gatewayWords}` } }, "login"],
          [{ reply: { mail: `553 ${gatewayWords}` } }, "sender"],
        ] as [GatewayScript, string][])
          // More often than an email has tries.
          for (let run = 0; run < 2; run++) {
            gateway.script = script;
            gateway.connections = 0;
            const [next, ...rest] = await order();
            assert.deepEqual(await work(), {
              processed: 0,
              sent: 0,
              waiting: waitingFor,
            });
            assert.equal(gateway.connections, 1);
            // The one it tried goes to the back: it may be the odd one.
            assert.deepEqual(await order(), [...rest, next]);
          }
        // Encryption: this sender trusts no such certificate.
        assert.deepEqual(await work(createSmtpSender), {
          processed: 0,
          sent: 0,
          waiting: "encryption",
        });
        for (const each of waiting) {
          const row = await each.row();
          assert.equal(row.state, "queued");
          assert.equal(row.attempts, 0);
          assert.ok(row.ciphertext);
          assert.equal(row.lease_until, null);
        }
        gateway.script = {};
        assert.deepEqual(await work(), { processed: 3, sent: 3 });
        assert.deepEqual(
          gateway.messages.map((message) => message.to).sort(),
          waiting.map((each) => each.email).sort(),
        );
      },
    );

    await t.test(
      "a gateway that fails after the first email keeps the ones after it, and an email given back still expires",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        await queued();
        await queued();
        // Closes for everybody once one email is through.
        const closing = (settingsNow: SmtpConfig) => {
          const send = sender(settingsNow);
          return async (message: MailMessage) => {
            await send(message);
            gateway.script = { reply: { greeting: `421 ${gatewayWords}` } };
          };
        };
        assert.deepEqual(await work(closing), {
          processed: 1,
          sent: 1,
          waiting: "rejected",
        });
        assert.deepEqual(
          (
            await admin.query(
              "SELECT state, attempts FROM mail_outbox ORDER BY state",
            )
          ).rows,
          [
            { state: "queued", attempts: 0 },
            { state: "succeeded", attempts: 1 },
          ],
        );

        // Its time ran out while the gateway was being contacted.
        await fresh();
        const late = await queued();
        const tooLate = new MailOutbox(db, keys, async () => {
          await admin.query(
            "UPDATE mail_outbox SET expires_at = clock_timestamp() WHERE id = $1",
            [late.outbox],
          );
          throw new SmtpFailure("unreachable", "gateway");
        });
        assert.equal((await tooLate.run()).waiting, "unreachable");
        const gone = await late.row();
        assert.equal(gone.state, "expired");
        assert.equal(gone.ciphertext, null);
        assert.ok(gone.finished_at);

        // Another worker took it over meanwhile: its claim, and the try that
        // claim used, are not this one's to return.
        await fresh();
        const shared = await queued();
        const second = new MailOutbox(db, keys, async () => {});
        const slow = new MailOutbox(db, keys, async () => {
          await admin.query(
            "UPDATE mail_outbox SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
            [shared.outbox],
          );
          assert.ok(await second.claim());
          throw new SmtpFailure("unreachable", "gateway");
        });
        assert.equal((await slow.run()).waiting, "unreachable");
        const taken = await shared.row();
        assert.equal(taken.state, "running");
        assert.equal(taken.attempts, 2);
      },
    );

    await t.test(
      "one email at fault uses its tries, at most five, and the rest of the batch still goes out",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const bad = await queued();
        const good = await queued();
        // The gateway refuses one recipient and takes everybody else.
        const picky = (settingsNow: SmtpConfig) => {
          const send = sender(settingsNow);
          return (message: MailMessage) => {
            gateway.script =
              message.to === bad.email
                ? { reply: { rcpt: `550 ${gatewayWords} <${bad.email}>` } }
                : {};
            return send(message);
          };
        };
        assert.deepEqual(await work(picky), { processed: 2, sent: 1 });
        assert.equal((await good.row()).state, "succeeded");
        for (let tries = 1; tries <= 5; tries++) {
          const row = await bad.row();
          assert.equal(row.attempts, tries);
          assert.equal(row.state, tries < 5 ? "queued" : "failed");
          await admin.query(
            "UPDATE mail_outbox SET available_at = clock_timestamp() WHERE state = 'queued'",
          );
          assert.deepEqual(
            await work(picky),
            tries < 5 ? { processed: 1, sent: 0 } : { processed: 0, sent: 0 },
          );
        }
        assert.equal((await bad.row()).ciphertext, null);

        // Lost after the content went out: it may have arrived, so it counts.
        await fresh();
        assert.equal((await save()).status, 200);
        const lost = await queued();
        gateway.script = { drop: "end" };
        assert.deepEqual(await work(), { processed: 1, sent: 0 });
        const row = await lost.row();
        assert.equal(row.state, "queued");
        assert.equal(row.attempts, 1);
        assert.equal(row.failure_code, "delivery_failed");
      },
    );

    await t.test(
      "only a platform admin with a full session: 403 and 401, with nothing read, written or contacted",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        await admin.query("DELETE FROM identity_rate_counters");
        const before = await rows();
        const reader = await account("user");
        const midway = await store.issueSession(
          operator.id,
          "password_verified",
          fixture,
        );
        const ended = await account();
        await store.revokeCurrentSession(ended.token);
        for (const [label, token, status] of [
          ["a user", reader.token, 403],
          ["no cookie", null, 401],
          ["an unknown token", randomBytes(32).toString("base64url"), 401],
          ["a signed-out session", ended.token, 401],
          ["a sign-in stopped at two-step", midway.token, 403],
        ] as const)
          for (const call of [save, sendTest]) {
            const response = await call({}, { token });
            assert.equal(response.status, status, label);
            assert.deepEqual(
              response.body,
              status === 403 ? forbidden : unauthenticated,
              label,
            );
          }
        for (const token of [reader.token, midway.token])
          await assert.rejects(settings.read(token), { code: "forbidden" });
        await assert.rejects(settings.read(""), { code: "unauthenticated" });
        assert.deepEqual(await rows(), before);
        assert.equal(gateway.connections, 0);
        // None of them spent a try of the admin's.
        assert.equal(
          (await admin.query("SELECT 1 FROM identity_rate_counters")).rowCount,
          0,
        );
      },
    );

    await t.test(
      "a bad request is 403, 413 or 400 before anything else; a fault is the sanitized 503",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        await admin.query("DELETE FROM identity_rate_counters");
        const before = await rows();
        for (const path of ["", "/test"] as const) {
          const complete = {
            ...fields(),
            ...(path === ""
              ? { currentPassword: signInPassword }
              : { to: "ada@example.test" }),
          };
          // The exact Origin comes first, whatever the cookie and the body.
          for (const wrong of [
            null,
            "null",
            `${origin}.evil`,
            "http://site.example.test",
          ])
            for (const token of [operator.token, null]) {
              const response = await post(path, "x".repeat(9000), {
                origin: wrong,
                token,
              });
              assert.equal(response.status, 403, String(wrong));
              assert.deepEqual(response.body, forbidden);
            }
          const large = await post(path, {
            ...complete,
            username: "x".repeat(9000),
          });
          assert.equal(large.status, 413);
          assert.equal(large.body.code, "body_too_large");
          for (const [body, contentType] of [
            [{ ...complete, userId: operator.id }],
            [{ ...complete, replyTo: "x@example.test" }],
            // Each route takes its own last field only.
            [{ ...complete, ...{ currentPassword: "x", to: "a@b.test" } }],
            ["[]"],
            ["not json"],
            [complete, "text/plain"],
          ] as [unknown, string?][]) {
            const response = await post(path, body, { contentType });
            assert.equal(response.status, 400, JSON.stringify(body));
            assert.deepEqual(response.body, invalidRequest);
          }
          const faulty = emailSettingsHandlers(() => {
            throw new Error("postgres://secret-password@private-host");
          });
          const failure = await post(path, complete, {
            handler: path === "" ? faulty.save : faulty.test,
          });
          assert.equal(failure.status, 503);
          assert.doesNotMatch(JSON.stringify(failure.body), /secret|private/);
          assert.equal(said.at(-2), "[email settings] request failed (Error)");
        }
        assert.deepEqual(await rows(), before);
        assert.equal(gateway.connections, 0);
        assert.equal(
          (await admin.query("SELECT 1 FROM identity_rate_counters")).rowCount,
          0,
        );
      },
    );

    await t.test(
      "settings that cannot be read are a fault, never 'not set up'",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        const waiting = await queued();
        await admin.query("ALTER TABLE email_settings RENAME TO elsewhere");
        try {
          await assert.rejects(settings.read(operator.token), {
            code: "42P01",
          });
          await assert.rejects(work(), { code: "42P01" });
          for (const call of [save, sendTest]) {
            const response = await call();
            assert.equal(response.status, 503);
            assert.equal(response.body.code, "unavailable");
            assert.equal(
              said.at(-2),
              "[email settings] request failed (42P01)",
            );
          }
        } finally {
          await admin.query("ALTER TABLE elsewhere RENAME TO email_settings");
        }
        assert.equal(gateway.connections, 0);
        assert.equal((await waiting.row()).attempts, 0);
      },
    );

    await t.test(
      "the worker process: waits without settings or behind a refusing gateway, sends once they are right, and exits 0 each time",
      async () => {
        await fresh();
        const owned = `geofeed_test_mail_${randomUUID().replaceAll("-", "")}`;
        await admin.query(`CREATE DATABASE "${owned}"`);
        const own = createPostgresPool(
          readPostgresConfig(
            { PG_TEST_DATABASE_URL: databaseUrl(owned) },
            "test",
          ),
        );
        try {
          const client = await own.connect();
          try {
            await migrateConnection(client);
          } finally {
            client.release();
          }
          const ownStore = new PostgresIdentityStore(own);
          const ownCredentials = new PostgresCredentials(own, ownStore, {
            keys,
            origin,
          });
          const id = (
            await own.query(
              `INSERT INTO users (email,password_hash,credential_scheme,role,status,email_verified_at,verification_source)
               VALUES ('admin@example.test',$1,'argon2id','platform_admin','active',clock_timestamp(),'bootstrap') RETURNING id`,
              [signInHash],
            )
          ).rows[0].id as string;
          const midway = await ownStore.issueSession(
            id,
            "password_verified",
            fixture,
          );
          const { token } = await ownStore.rotateSession(
            midway.token,
            "full",
            fixture,
          );
          await ownCredentials.requestMail(
            "admin@example.test",
            "reset_password",
            "fixture",
          );

          const run = async (mailKeys = keys) => {
            const { stdout, stderr } = await promisify(execFile)(
              process.execPath,
              ["--import", "tsx", "scripts/mail-worker.ts"],
              {
                timeout: 60_000,
                // Rejects unless the process exits 0.
                env: {
                  PATH: process.env.PATH,
                  HOME: process.env.HOME,
                  NODE_EXTRA_CA_CERTS: certificate.file,
                  PG_DATABASE_URL: databaseUrl(owned),
                  IDENTITY_MAIL_KEY_ID: mailKeys.active,
                  IDENTITY_MAIL_KEYS: JSON.stringify(
                    Object.fromEntries(
                      Object.entries(mailKeys.keys).map(([key, value]) => [
                        key,
                        value.toString("base64"),
                      ]),
                    ),
                  ),
                  // What the version before this one sent through.
                  IDENTITY_SMTP_HOST: "localhost",
                  IDENTITY_SMTP_PORT: String(gateway.port),
                  IDENTITY_SMTP_MODE: "tls",
                  IDENTITY_SMTP_USER: "from-the-environment",
                  IDENTITY_SMTP_PASSWORD: smtpPassword,
                  IDENTITY_SMTP_FROM: "environment@example.test",
                } as unknown as NodeJS.ProcessEnv,
              },
            );
            said.push(stdout, stderr);
            assert.equal(stderr, "");
            return JSON.parse(stdout) as unknown;
          };
          const still = [{ state: "queued", count: 1 }];
          assert.deepEqual(await run(), {
            processed: 0,
            sent: 0,
            waiting: "not_set_up",
            states: still,
          });
          assert.equal(gateway.connections, 0);

          await new PostgresEmailSettings(own, ownStore, ownCredentials, {
            keys,
            origin,
          }).save(
            token,
            { ...fields(), currentPassword: signInPassword },
            "fixture",
          );
          assert.deepEqual(
            await run({ active: "other", keys: { other: randomBytes(32) } }),
            {
              processed: 0,
              sent: 0,
              waiting: "password_unreadable",
              states: still,
            },
          );
          gateway.script = { reply: { auth: `535 ${gatewayWords}` } };
          assert.deepEqual(await run(), {
            processed: 0,
            sent: 0,
            waiting: "login",
            states: still,
          });
          assert.deepEqual(gateway.logins, [
            { user: "mailer", password: smtpPassword },
          ]);
          gateway.script = {};
          assert.deepEqual(await run(), {
            processed: 1,
            sent: 1,
            states: [{ state: "succeeded", count: 1 }],
          });
          assert.deepEqual(
            gateway.messages.map(({ from, to }) => ({ from, to })),
            [{ from: "noreply@example.test", to: "admin@example.test" }],
          );
        } finally {
          await own.end();
          await dropDatabase(root, owned);
        }
      },
    );

    await t.test(
      "neither SMTP password is in an answer, a log line, an audit row or any other row, and no gateway's words are",
      async () => {
        await fresh();
        assert.equal((await save()).status, 200);
        assert.equal(
          (await save({ host: "127.0.0.1", password: nextSmtpPassword }))
            .status,
          200,
        );
        const tables = (
          await admin.query<{ table: string }>(
            `SELECT quote_ident(table_name) AS "table" FROM information_schema.tables
              WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
            [name],
          )
        ).rows;
        assert.ok(tables.length > 10);
        let dump = "";
        for (const { table } of tables)
          dump += (
            await admin.query(
              `SELECT coalesce(string_agg(to_jsonb(r)::text, E'\\n'), '') AS dump FROM ${table} r`,
            )
          ).rows[0].dump;
        assert.ok(dump.includes("127.0.0.1"), "the settings are in the dump");
        assert.ok(said.length > 100);
        for (const text of [dump, said.join("\n")]) {
          for (const secret of [smtpPassword, nextSmtpPassword])
            for (const form of [
              secret,
              Buffer.from(secret).toString("base64"),
              Buffer.from(secret).toString("hex"),
            ])
              assert.ok(!text.includes(form), "an SMTP password got out");
          assert.ok(!text.includes(gatewayWords), "a gateway's words got out");
          assert.ok(!text.includes(signInPassword));
        }
      },
    );
  } finally {
    consoles.forEach((method, i) => (console[method] = originals[i]));
    await gateway.close();
    await upgrading.close();
    await certificate.remove();
    await pool?.end();
    if (name)
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
