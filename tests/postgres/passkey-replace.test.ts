import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { generate } from "otplib";
import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { quoteSchema } from "../../src/infra/db/migrate";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { PostgresCredentials } from "../../src/infra/db/identity-credentials";
import { PostgresMfa } from "../../src/infra/db/identity-mfa";
import { PostgresPasskey } from "../../src/infra/db/identity-passkey";
import { hashPlainPassword } from "../../src/modules/identity/application/password";
import { IdentityFailure } from "../../src/modules/identity/domain/policy";
import { digestToken } from "../../src/modules/identity/application/service";
import type { MfaBegin } from "../../src/modules/identity/application/mfa";
import { mfaHandlers } from "../../src/server/identity/mfa-http";
import { passkeyHandlers } from "../../src/server/identity/passkey-http";
import { authenticator } from "./passkey-fixture";
import { testSchema } from "./catalog-fixture";

/** A 429's `Retry-After`: the seconds left in the refusing window, 1–900. */
const retryWithinWindow = (response: Response) => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 900;
};

/*
 * Epic 9 story 2: replacing the passkey from the account page, row by row
 * against the plan's I/O matrix. Every ceremony uses real P-256 authenticator
 * evidence (`passkey-fixture.ts`, one credential per `authenticator()` call), and
 * every "nothing changes" is read back from the database: the stored passkey,
 * the recovery codes, the sessions and auth_version.
 */

const origin = "https://identity.example.test",
  config = { origin, rpId: "identity.example.test" };
const password = "Passkey replace test password";
const denied = (p: Promise<unknown>) => assert.rejects(p, IdentityFailure);

test("PostgreSQL passkey replace", { timeout: 180_000 }, async (t) => {
  const root = createPostgresPool(readPostgresConfig(process.env, "test")),
    admin = await root.connect();
  let pool: Pool | undefined;
  let name: string | undefined;
  try {
    name = await testSchema(admin, "passkey_replace");
    pool = createPostgresPool(
      readPostgresConfig(process.env, "test", { searchPath: name }),
    );
    const store = new PostgresIdentityStore(pool),
      keys = { active: "test", keys: { test: randomBytes(32) } };
    const credentials = new PostgresCredentials(pool, store, {
      keys,
      origin,
    });
    const pk = new PostgresPasskey(pool, store, keys, credentials, config),
      mfa = new PostgresMfa(pool, store, keys, credentials);
    // The routes as the application mounts them, one shared source so the
    // per-source budget is the real one.
    const http = passkeyHandlers(() => ({
      mfa: pk,
      origin,
      secure: true,
      source: { mode: "shared" },
    }));
    const totpHttp = mfaHandlers(() => ({
      mfa,
      origin,
      secure: true,
      source: { mode: "shared" },
    }));
    const post = (
      path: string,
      body: unknown,
      token: string,
      headers: Record<string, string> = {},
    ) =>
      new Request(`${origin}/api/identity/${path}`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          cookie: `geofeed_pg_session=${token}`,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const hash = await hashPlainPassword(password);

    const rows = async (sql: string, ...params: unknown[]) =>
      (await admin.query(sql, params)).rows;
    async function account() {
      const email = `${randomUUID()}@example.test`;
      const id = (
        await rows(
          "INSERT INTO users(email,password_hash,credential_scheme,status,email_verified_at,verification_source) VALUES($1,$2,'argon2id','active',clock_timestamp(),'email') RETURNING id",
          email,
          hash,
        )
      )[0].id as string;
      const login = () => credentials.login(email, password, randomUUID());
      return { id, email, login, session: await login() };
    }
    type Device = ReturnType<typeof authenticator>;
    // A passkey account: device A registered at setup, its ten recovery codes
    // and the full session setup issued. A's stored counter starts at 0.
    async function bound() {
      const a = await account();
      const device = authenticator();
      const c = await pk.begin(a.session.token, "authenticate", randomUUID());
      const result = await pk.complete(
        a.session.token,
        c.challenge,
        "setup",
        { response: device(c, a.id) },
        randomUUID(),
      );
      return {
        ...a,
        device,
        full: result.issued!,
        codes: result.recoveryCodes!,
      };
    }
    type Bound = Awaited<ReturnType<typeof bound>>;
    // A whole fresh sign-in: password, then this device's assertion.
    async function signIn(a: Bound, device: Device, counter: number) {
      const login = await a.login();
      const c = await pk.begin(login.token, "authenticate", randomUUID());
      return pk.complete(
        login.token,
        c.challenge,
        "login",
        { response: device(c, a.id, { counter }) },
        randomUUID(),
      );
    }
    // Stage one with the password and the stored passkey's assertion.
    async function prove(a: Bound, counter = 1) {
      const c = await pk.begin(a.full.token, "replace", randomUUID());
      const proof = await pk.complete(
        a.full.token,
        c.challenge,
        "replace",
        { password, response: a.device(c, a.id, { counter }) },
        randomUUID(),
      );
      return { begun: c, stage: proof.stage! };
    }
    const passkeys = (id: string) =>
      rows("SELECT * FROM passkey_credentials WHERE user_id=$1", id);
    // What a replace must leave alone: recovery codes, sessions, auth_version
    // and the MFA account row. (A session's evidence timestamps are not here:
    // recovery evidence is used up by the proof that spends it.)
    const kept = async (id: string) => ({
      codes: await rows(
        "SELECT id,credential_id,set_version,code_digest,consumed_at FROM mfa_recovery_codes WHERE user_id=$1 ORDER BY id",
        id,
      ),
      sessions: await rows(
        "SELECT id,token_digest,purpose,auth_version,expires_at,revoked_at FROM sessions WHERE user_id=$1 ORDER BY id",
        id,
      ),
      version: (await rows("SELECT auth_version FROM users WHERE id=$1", id))[0]
        .auth_version,
      account: await rows("SELECT * FROM mfa_accounts WHERE user_id=$1", id),
    });
    const replacedAudits = async (id: string) =>
      (
        await rows(
          "SELECT count(*)::int n FROM identity_audit_events WHERE target_user_id=$1 AND action='mfa_replace'",
          id,
        )
      )[0].n as number;
    const stages = async (id: string) =>
      (
        await rows(
          "SELECT count(*)::int n FROM mfa_challenges WHERE user_id=$1 AND purpose='replace_finish'",
          id,
        )
      )[0].n as number;
    const consumedAt = async (challenge: string) =>
      (
        await rows(
          "SELECT consumed_at FROM mfa_challenges WHERE token_digest=$1",
          digestToken(challenge),
        )
      )[0].consumed_at as Date | null;

    await t.test(
      "replace: password and current passkey, then the new passkey takes the old one's place",
      async () => {
        const a = await bound();
        // A second full session elsewhere: a replace must not end it.
        const elsewhere = (await signIn(a, a.device, 1)).issued!;
        const before = await kept(a.id);
        const [old] = await passkeys(a.id);

        const c = await pk.begin(a.full.token, "replace", randomUUID());
        assert.equal(c.action, "replace");
        assert.equal(c.factorKind, "passkey");
        assert.equal(c.recoveryEvidence, false);
        // Stage one asks the stored passkey for an assertion.
        const request = c.options as PublicKeyCredentialRequestOptionsJSON;
        assert.deepEqual(
          request.allowCredentials?.map((credential) => credential.id),
          [old.id],
        );
        assert.equal(request.userVerification, "required");

        const proof = await pk.complete(
          a.full.token,
          c.challenge,
          "replace",
          { password, response: a.device(c, a.id, { counter: 2 }) },
          randomUUID(),
        );
        assert.equal(proof.issued, undefined);
        assert.equal(proof.recoveryEvidence, false);
        const stage = proof.stage!;
        assert.equal(stage.action, "replace_finish");
        assert.equal(stage.factorKind, "passkey");
        assert.notEqual(await consumedAt(c.challenge), null);

        // Setup's registration options: the same user handle, no
        // excludeCredentials; only the challenge and the person differ.
        assert.equal(
          stage.options.user.id,
          Buffer.from(a.id).toString("base64url"),
        );
        assert.equal(stage.options.user.name, a.email);
        assert.equal(stage.options.excludeCredentials?.length ?? 0, 0);
        const fresh = await account();
        const setup = await pk.begin(
          fresh.session.token,
          "authenticate",
          randomUUID(),
        );
        assert.equal(setup.action, "setup");
        const shape = (options: unknown) => {
          const o = options as Record<string, unknown> & {
            user: Record<string, unknown>;
          };
          return {
            ...o,
            challenge: null,
            user: { ...o.user, id: null, name: null },
          };
        };
        assert.deepEqual(shape(stage.options), shape(setup.options));

        // The stage: this user, session and auth_version, at most 5 minutes.
        const row = (
          await rows(
            "SELECT * FROM mfa_challenges WHERE token_digest=$1",
            digestToken(stage.challenge),
          )
        )[0];
        assert.equal(row.user_id, a.id);
        assert.equal(row.session_id, a.full.session.id);
        assert.equal(row.auth_version, before.version);
        assert.equal(row.purpose, "replace_finish");
        assert.equal(row.factor_kind, "passkey");
        assert.equal(row.webauthn_challenge, stage.options.challenge);
        assert.equal(row.consumed_at, null);
        // `created_at` is the transaction's start; the database clock bounds it.
        const latest = (
          await rows("SELECT clock_timestamp()+interval '5 minutes' AS latest")
        )[0].latest as Date;
        assert.ok(row.expires_at.getTime() <= latest.getTime());
        assert.ok(row.expires_at.getTime() > latest.getTime() - 60_000);
        assert.equal(
          new Date(stage.expiresAt).getTime(),
          row.expires_at.getTime(),
        );
        // Proved, not yet swapped.
        assert.equal((await passkeys(a.id))[0].id, old.id);

        const next = authenticator();
        assert.deepEqual(
          await pk.complete(
            a.full.token,
            stage.challenge,
            "replace_finish",
            { response: next(stage, a.id) },
            randomUUID(),
          ),
          { replaced: true, recoveryEvidence: false },
        );
        const now = await passkeys(a.id);
        assert.equal(now.length, 1);
        assert.notEqual(now[0].id, old.id);
        assert.equal(now[0].account_id, old.account_id);
        assert.equal(now[0].counter, "0");
        assert.notEqual(await consumedAt(stage.challenge), null);
        assert.equal(await replacedAudits(a.id), 1);
        // Codes, sessions and auth_version are exactly as they were.
        assert.deepEqual(await kept(a.id), before);
        assert.ok(await store.currentSession(a.full.token));
        assert.ok(await store.currentSession(elsewhere.token));

        // The next sign-in offers and takes the new passkey only.
        const login = await a.login();
        const after = await pk.begin(login.token, "authenticate", randomUUID());
        assert.deepEqual(
          (
            after.options as PublicKeyCredentialRequestOptionsJSON
          ).allowCredentials?.map((credential) => credential.id),
          [now[0].id],
        );
        await denied(
          pk.complete(
            login.token,
            after.challenge,
            "login",
            { response: a.device(after, a.id, { counter: 3 }) },
            randomUUID(),
          ),
        );
        assert.ok(
          (
            await pk.complete(
              login.token,
              after.challenge,
              "login",
              { response: next(after, a.id) },
              randomUUID(),
            )
          ).issued,
        );
      },
    );

    await t.test(
      "recovery evidence: a recovery-code sign-in replaces without the current passkey, once",
      async () => {
        const a = await bound();
        const login = await a.login();
        const r = await mfa.begin(login.token, "recovery", randomUUID());
        const recovered = (
          await mfa.complete(
            login.token,
            r.challenge,
            "recovery",
            { recoveryCode: a.codes[0] },
            randomUUID(),
          )
        ).issued!;
        const before = await kept(a.id);
        const [old] = await passkeys(a.id);

        const c = await pk.begin(recovered.token, "replace", randomUUID());
        assert.equal(c.recoveryEvidence, true);
        assert.ok(c.recoveryEvidenceExpiresAt);
        // No current-passkey assertion: the password and the session's evidence.
        const proof = await pk.complete(
          recovered.token,
          c.challenge,
          "replace",
          { password },
          randomUUID(),
        );
        assert.ok(proof.stage);
        // The evidence is used up, and the stored passkey was never asked.
        assert.equal(
          (
            await rows(
              "SELECT recovery_verified_at FROM sessions WHERE id=$1",
              recovered.session.id,
            )
          )[0].recovery_verified_at,
          null,
        );
        assert.deepEqual(await passkeys(a.id), [old]);

        const next = authenticator();
        assert.deepEqual(
          await pk.complete(
            recovered.token,
            proof.stage!.challenge,
            "replace_finish",
            { response: next(proof.stage!, a.id) },
            randomUUID(),
          ),
          { replaced: true, recoveryEvidence: false },
        );
        assert.notEqual((await passkeys(a.id))[0].id, old.id);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await replacedAudits(a.id), 1);

        // One use: the session's next replace needs the current passkey again,
        // which is now the new one.
        const again = await pk.begin(recovered.token, "replace", randomUUID());
        assert.equal(again.recoveryEvidence, false);
        await denied(
          pk.complete(
            recovered.token,
            again.challenge,
            "replace",
            { password },
            randomUUID(),
          ),
        );
        assert.equal(await stages(a.id), 1);
        assert.ok(
          (
            await pk.complete(
              recovered.token,
              again.challenge,
              "replace",
              { password, response: next(again, a.id) },
              randomUUID(),
            )
          ).stage,
        );
        await denied(signIn(a, a.device, 1));
        assert.ok((await signIn(a, next, 2)).issued);

        // Evidence older than ten minutes proves nothing.
        const b = await bound();
        const loginB = await b.login();
        const rb = await mfa.begin(loginB.token, "recovery", randomUUID());
        const stale = (
          await mfa.complete(
            loginB.token,
            rb.challenge,
            "recovery",
            { recoveryCode: b.codes[0] },
            randomUUID(),
          )
        ).issued!;
        await admin.query(
          "UPDATE sessions SET recovery_verified_at=clock_timestamp()-interval '11 minutes' WHERE id=$1",
          [stale.session.id],
        );
        const cb = await pk.begin(stale.token, "replace", randomUUID());
        assert.equal(cb.recoveryEvidence, false);
        await denied(
          pk.complete(
            stale.token,
            cb.challenge,
            "replace",
            { password },
            randomUUID(),
          ),
        );
        assert.equal(await stages(b.id), 0);
      },
    );

    await t.test(
      "bad proof: a wrong password, a foreign credential or no evidence changes nothing and can be retried",
      async () => {
        const a = await bound();
        const before = await kept(a.id);
        const old = await passkeys(a.id);
        const c = await pk.begin(a.full.token, "replace", randomUUID());
        for (const evidence of [
          { password: "wrong password", response: a.device(c, a.id) },
          // A foreign credential: a passkey this account never registered.
          { password, response: authenticator()(c, a.id) },
          // Neither an assertion nor recovery evidence.
          { password },
          { password, response: a.device(c, a.id, { signature: false }) },
          { password, response: a.device(c, a.id, { uv: false }) },
          // A code is never evidence for a passkey replace.
          { password, response: a.device(c, a.id), code: "123456" },
          { password, response: a.device(c, a.id), recoveryCode: a.codes[0] },
        ])
          await denied(
            pk.complete(
              a.full.token,
              c.challenge,
              "replace",
              evidence,
              randomUUID(),
            ),
          );
        // A missing password is a malformed request, still denied.
        await assert.rejects(
          pk.complete(
            a.full.token,
            c.challenge,
            "replace",
            { response: a.device(c, a.id) },
            randomUUID(),
          ),
          IdentityFailure,
        );
        assert.deepEqual(await passkeys(a.id), old);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await stages(a.id), 0);
        assert.equal(await consumedAt(c.challenge), null);
        // The same challenge still takes the right proof.
        assert.ok(
          (
            await pk.complete(
              a.full.token,
              c.challenge,
              "replace",
              { password, response: a.device(c, a.id) },
              randomUUID(),
            )
          ).stage,
        );
        // A management challenge is not a replace proof, nor the reverse.
        const regen = await pk.begin(a.full.token, "regenerate", randomUUID());
        await denied(
          pk.complete(
            a.full.token,
            regen.challenge,
            "replace",
            { password, response: a.device(regen, a.id, { counter: 2 }) },
            randomUUID(),
          ),
        );
        const replace = await pk.begin(a.full.token, "replace", randomUUID());
        await denied(
          pk.complete(
            a.full.token,
            replace.challenge,
            "regenerate",
            { password, response: a.device(replace, a.id, { counter: 2 }) },
            randomUUID(),
          ),
        );
        assert.deepEqual(await kept(a.id), before);
      },
    );

    await t.test(
      "stale stage: an expired, reused or foreign-session registration changes nothing",
      async () => {
        for (const kind of [
          "expired",
          "reused",
          "session",
          "version",
          "proof",
          "malformed",
        ]) {
          const a = await bound();
          const { begun, stage } = await prove(a);
          let token = a.full.token;
          let challenge: unknown = stage.challenge;
          if (kind === "expired")
            await admin.query(
              "UPDATE mfa_challenges SET created_at=clock_timestamp()-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=$1",
              [digestToken(stage.challenge)],
            );
          if (kind === "reused")
            assert.ok(
              (
                await pk.complete(
                  a.full.token,
                  stage.challenge,
                  "replace_finish",
                  { response: authenticator()(stage, a.id) },
                  randomUUID(),
                )
              ).replaced,
            );
          // Another full session of the same person.
          if (kind === "session")
            token = (await signIn(a, a.device, 2)).issued!.token;
          if (kind === "version")
            await admin.query(
              "UPDATE users SET auth_version=auth_version+1 WHERE id=$1",
              [a.id],
            );
          // The proof's own challenge is not a registration stage.
          if (kind === "proof") challenge = begun.challenge;
          if (kind === "malformed") challenge = { token: stage.challenge };
          const before = await kept(a.id),
            stored = await passkeys(a.id),
            audits = await replacedAudits(a.id);
          await denied(
            pk.complete(
              token,
              challenge,
              "replace_finish",
              { response: authenticator()(stage, a.id) },
              randomUUID(),
            ),
          );
          assert.deepEqual(await passkeys(a.id), stored, kind);
          assert.deepEqual(await kept(a.id), before, kind);
          assert.equal(await replacedAudits(a.id), audits, kind);
        }
        // A finished replace ends every other session's live stage: B proved
        // P1, A replaced P1 with P2, and B's stage can no longer swap P2 out.
        {
          const owner = await bound();
          const b = (await signIn(owner, owner.device, 1)).issued!;
          const begunB = await pk.begin(b.token, "replace", randomUUID());
          const stageB = (
            await pk.complete(
              b.token,
              begunB.challenge,
              "replace",
              {
                password,
                response: owner.device(begunB, owner.id, { counter: 2 }),
              },
              randomUUID(),
            )
          ).stage!;
          const { stage: stageA } = await prove(owner, 3);
          const p2 = authenticator()(stageA, owner.id);
          assert.ok(
            (
              await pk.complete(
                owner.full.token,
                stageA.challenge,
                "replace_finish",
                { response: p2 },
                randomUUID(),
              )
            ).replaced,
          );
          assert.notEqual(await consumedAt(stageB.challenge), null);
          await denied(
            pk.complete(
              b.token,
              stageB.challenge,
              "replace_finish",
              { response: authenticator()(stageB, owner.id) },
              randomUUID(),
            ),
          );
          assert.deepEqual(
            (await passkeys(owner.id)).map((row) => row.id),
            [p2.id],
          );
          assert.equal(await replacedAudits(owner.id), 1);
        }
        // A registration stage cannot be begun; it exists only after a proof.
        const a = await bound();
        const begin = await http("begin")(
          post("passkey/begin", { purpose: "replace_finish" }, a.full.token),
        );
        assert.equal(begin.status, 400);
        // A stage never carries anything but the new passkey's registration.
        const { stage } = await prove(a);
        for (const evidence of [
          { password, response: authenticator()(stage, a.id) },
          { code: "123456", response: authenticator()(stage, a.id) },
          { recoveryCode: a.codes[0], response: authenticator()(stage, a.id) },
          {},
          { response: a.device(stage, a.id, { origin: "https://evil.test" }) },
          { response: a.device(stage, a.id, { rp: "evil.test" }) },
          { response: a.device(stage, a.id, { uv: false }) },
          // An assertion is not a registration.
          { response: a.device({ ...stage, action: "replace" }, a.id) },
        ])
          await denied(
            pk.complete(
              a.full.token,
              stage.challenge,
              "replace_finish",
              evidence,
              randomUUID(),
            ),
          );
        assert.equal(await consumedAt(stage.challenge), null);
        assert.equal(await replacedAudits(a.id), 0);
      },
    );

    await t.test(
      "replace then change: a stage opened before a password change in the same browser cannot finish with the new cookie",
      async () => {
        const a = await bound();
        const { stage } = await prove(a);
        // The same browser changes its password: its session row keeps its id,
        // takes a new token and the account's new auth_version.
        const changed = await credentials.changePassword(
          a.full.token,
          password,
          "A brand new password for replace",
          randomUUID(),
        );
        assert.notEqual(changed.token, a.full.token);
        assert.ok(await store.currentSession(changed.token));
        const before = await kept(a.id),
          stored = await passkeys(a.id),
          audits = await replacedAudits(a.id);
        const refused = await http("replace_finish")(
          post(
            "passkey/replace-finish",
            {
              challenge: stage.challenge,
              response: authenticator()(stage, a.id),
            },
            changed.token,
          ),
        );
        assert.equal(refused.status, 401);
        assert.equal(refused.headers.get("cache-control"), "no-store");
        assert.equal(refused.headers.get("set-cookie"), null);
        assert.deepEqual(await passkeys(a.id), stored);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await replacedAudits(a.id), audits);
        assert.equal(await consumedAt(stage.challenge), null);
        // This browser stays signed in.
        assert.ok(await store.currentSession(changed.token));
      },
    );

    await t.test(
      "prompt closed: an abandoned proof or stage leaves the old passkey signing in",
      async () => {
        const a = await bound();
        const before = await kept(a.id);
        const [old] = await passkeys(a.id);
        // The first prompt closed: begun, never proved.
        await pk.begin(a.full.token, "replace", randomUUID());
        assert.deepEqual(await passkeys(a.id), [old]);
        // The second prompt closed: proved, never registered.
        const { stage } = await prove(a);
        assert.equal((await passkeys(a.id))[0].id, old.id);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await replacedAudits(a.id), 0);
        assert.ok((await signIn(a, a.device, 2)).issued);
        // The stage stays live for the session that proved it, so the device
        // can be asked again without proving twice.
        assert.ok(
          (
            await pk.complete(
              a.full.token,
              stage.challenge,
              "replace_finish",
              { response: authenticator()(stage, a.id) },
              randomUUID(),
            )
          ).replaced,
        );
        // A newer proof retires an older stage of the same session.
        const b = await bound();
        const first = await prove(b);
        const second = await prove(b, 2);
        assert.notEqual(await consumedAt(first.stage.challenge), null);
        await denied(
          pk.complete(
            b.full.token,
            first.stage.challenge,
            "replace_finish",
            { response: authenticator()(first.stage, b.id) },
            randomUUID(),
          ),
        );
        assert.ok(
          (
            await pk.complete(
              b.full.token,
              second.stage.challenge,
              "replace_finish",
              { response: authenticator()(second.stage, b.id) },
              randomUUID(),
            )
          ).replaced,
        );
      },
    );

    await t.test(
      "save fails: a failed swap rolls back, answers a sanitized 503 and the old passkey still signs in",
      async () => {
        const a = await bound();
        const { stage } = await prove(a);
        const before = await kept(a.id),
          old = await passkeys(a.id);
        const next = authenticator();
        let failed: Response;
        await admin.query(
          "ALTER TABLE identity_audit_events ADD CONSTRAINT injected_replace CHECK(action<>'mfa_replace') NOT VALID",
        );
        try {
          const error = await pk
            .complete(
              a.full.token,
              stage.challenge,
              "replace_finish",
              { response: next(stage, a.id) },
              randomUUID(),
            )
            .then(
              () => null,
              (reason: unknown) => reason,
            );
          assert.ok(error instanceof Error);
          assert.ok(!(error instanceof IdentityFailure));
          failed = await http("replace_finish")(
            post(
              "passkey/replace-finish",
              { challenge: stage.challenge, response: next(stage, a.id) },
              a.full.token,
            ),
          );
        } finally {
          await admin.query(
            "ALTER TABLE identity_audit_events DROP CONSTRAINT injected_replace",
          );
        }
        assert.equal(failed.status, 503);
        assert.equal(failed.headers.get("cache-control"), "no-store");
        const text = await failed.text();
        assert.deepEqual(JSON.parse(text), {
          code: "unavailable",
          message: "Identity service: unavailable.",
        });
        assert.doesNotMatch(text, /injected|mfa_replace|constraint|audit/i);
        // Rolled back: the old row, the codes, the sessions, no audit, and the
        // stage unconsumed.
        assert.deepEqual(await passkeys(a.id), old);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await replacedAudits(a.id), 0);
        assert.equal(await consumedAt(stage.challenge), null);
        assert.ok((await signIn(a, a.device, 2)).issued);
        // The device can be asked again while the stage lives.
        assert.ok(
          (
            await pk.complete(
              a.full.token,
              stage.challenge,
              "replace_finish",
              { response: next(stage, a.id) },
              randomUUID(),
            )
          ).replaced,
        );
        await denied(signIn(a, a.device, 3));
        assert.ok((await signIn(a, next, 1)).issued);
      },
    );

    await t.test(
      "not allowed: an authenticator-only account or a restricted session cannot replace",
      async () => {
        // An authenticator (TOTP) account.
        const t1 = await account();
        const setup = await mfa.begin(
          t1.session.token,
          "authenticate",
          randomUUID(),
        );
        const code = await generate({
          secret: new URL(setup.uri!).searchParams.get("secret")!,
          algorithm: "sha1",
          digits: 6,
          period: 30,
        });
        const full = (
          await mfa.complete(
            t1.session.token,
            setup.challenge,
            "setup",
            { code },
            randomUUID(),
          )
        ).issued!;
        await denied(pk.begin(full.token, "replace", randomUUID()));
        await denied(mfa.begin(full.token, "replace", randomUUID()));
        const viaPasskey = await http("begin")(
          post("passkey/begin", { purpose: "replace" }, full.token),
        );
        assert.equal(viaPasskey.status, 401);
        assert.deepEqual(await viaPasskey.json(), {
          code: "unauthenticated",
          message: "Identity service: unauthenticated.",
        });
        // The TOTP routes do not know the purpose or the stages at all.
        assert.equal(
          (
            await totpHttp("begin")(
              post("mfa/begin", { purpose: "replace" }, full.token),
            )
          ).status,
          400,
        );
        for (const action of ["replace", "replace_finish"] as const)
          assert.equal(
            (
              await totpHttp(action)(
                post(`mfa/${action}`, { challenge: "x" }, full.token),
              )
            ).status,
            400,
          );
        assert.equal(
          (
            await rows(
              "SELECT count(*)::int n FROM mfa_challenges WHERE user_id=$1 AND purpose IN ('replace','replace_finish')",
              t1.id,
            )
          )[0].n,
          0,
        );

        // A passkey account's restricted (password-only) session.
        const a = await bound();
        const restricted = await a.login();
        await denied(pk.begin(restricted.token, "replace", randomUUID()));
        assert.equal(
          (
            await http("begin")(
              post("passkey/begin", { purpose: "replace" }, restricted.token),
            )
          ).status,
          401,
        );
        // A stage the full session proved cannot be finished by it either.
        const { stage } = await prove(a);
        const before = await passkeys(a.id);
        await denied(
          pk.complete(
            restricted.token,
            stage.challenge,
            "replace_finish",
            { response: authenticator()(stage, a.id) },
            randomUUID(),
          ),
        );
        assert.deepEqual(await passkeys(a.id), before);
        assert.equal(await consumedAt(stage.challenge), null);
      },
    );

    await t.test(
      "rate limited: the shared mfa budget refuses both replace proof calls and changes nothing",
      async () => {
        const a = await bound();
        const { begun, stage } = await prove(a);
        const before = await kept(a.id),
          old = await passkeys(a.id);
        // Failed completions from the same source spend the guessing budget
        // replace's two proof calls share. Begins do not spend it.
        const regen = await http("begin")(
          post("passkey/begin", { purpose: "regenerate" }, a.full.token),
        );
        assert.equal(regen.status, 200);
        const { challenge } = (await regen.json()).data;
        for (let i = 0; i < 10; i++)
          assert.equal(
            (
              await http("regenerate")(
                post(
                  "passkey/regenerate",
                  {
                    challenge,
                    password: "wrong password here",
                    response: a.device(begun, a.id, { counter: 2 }),
                  },
                  a.full.token,
                ),
              )
            ).status,
            401,
          );
        // A begin still opens a challenge: it checks no secret and has its own budget.
        assert.equal(
          (
            await http("begin")(
              post("passkey/begin", { purpose: "replace" }, a.full.token),
            )
          ).status,
          200,
        );
        for (const response of [
          await http("replace")(
            post(
              "passkey/replace",
              {
                challenge: begun.challenge,
                password,
                response: a.device(begun, a.id, { counter: 2 }),
              },
              a.full.token,
            ),
          ),
          await http("replace_finish")(
            post(
              "passkey/replace-finish",
              {
                challenge: stage.challenge,
                response: authenticator()(stage, a.id),
              },
              a.full.token,
            ),
          ),
        ]) {
          assert.equal(response.status, 429);
          assert.ok(retryWithinWindow(response));
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal((await response.json()).code, "rate_limited");
        }
        // The real wait: the account's bucket spent with 70 seconds left, and
        // no other bucket full.
        await admin.query(
          "DELETE FROM identity_rate_counters WHERE bucket LIKE 'mfa:%'",
        );
        await admin.query(
          "INSERT INTO identity_rate_counters(bucket,attempts,expires_at) VALUES($1,20,clock_timestamp()+interval '70 seconds')",
          [`mfa:account:${createHash("sha256").update(a.id).digest("hex")}`],
        );
        const held = await http("replace_finish")(
          post(
            "passkey/replace-finish",
            {
              challenge: stage.challenge,
              response: authenticator()(stage, a.id),
            },
            a.full.token,
          ),
        );
        assert.equal(held.status, 429);
        const seconds = Number(held.headers.get("retry-after"));
        assert.ok(seconds >= 69 && seconds <= 70, `Retry-After ${seconds}`);
        assert.deepEqual(await passkeys(a.id), old);
        assert.deepEqual(await kept(a.id), before);
        assert.equal(await replacedAudits(a.id), 0);
        assert.equal(await consumedAt(stage.challenge), null);
      },
    );

    await t.test(
      "begin has its own budget: it never spends the guessing budget, and the 61st from one source is refused",
      async () => {
        const a = await bound();
        const guessing = () =>
          admin.query(
            "SELECT bucket,attempts FROM identity_rate_counters WHERE bucket LIKE 'mfa:%' ORDER BY bucket",
          );
        const before = (await guessing()).rows;
        for (let i = 0; i < 60; i++)
          assert.equal(
            (
              await http("begin")(
                post("passkey/begin", { purpose: "regenerate" }, a.full.token),
              )
            ).status,
            200,
          );
        const refused = await http("begin")(
          post("passkey/begin", { purpose: "replace" }, a.full.token),
        );
        assert.equal(refused.status, 429);
        assert.ok(retryWithinWindow(refused));
        assert.deepEqual((await guessing()).rows, before);
        // The guessing budget is whole: a replace from another source still runs.
        const { stage } = await prove(a);
        assert.ok(stage.challenge);
      },
    );

    await t.test(
      "HTTP: exact Origin, 8 KiB, allowed keys, no-store, sanitized failures, then the whole replace",
      async () => {
        const a = await bound();
        const c = await pk.begin(a.full.token, "replace", randomUUID());
        for (const bad of ["null", "", `${origin}.evil`])
          assert.equal(
            (
              await http("replace")(
                post(
                  "passkey/replace",
                  { challenge: c.challenge, password },
                  a.full.token,
                  { origin: bad },
                ),
              )
            ).status,
            403,
          );
        assert.equal(
          (
            await http("replace")(
              post(
                "passkey/replace",
                {
                  challenge: c.challenge,
                  password,
                  response: "x".repeat(9000),
                },
                a.full.token,
              ),
            )
          ).status,
          413,
        );
        for (const extra of [
          { code: "123456" },
          { recoveryCode: a.codes[0] },
          { userId: a.id },
        ])
          assert.equal(
            (
              await http("replace")(
                post(
                  "passkey/replace",
                  { challenge: c.challenge, password, ...extra },
                  a.full.token,
                ),
              )
            ).status,
            400,
          );
        for (const extra of [
          { password },
          { code: "123456" },
          { recoveryCode: a.codes[0] },
        ])
          assert.equal(
            (
              await http("replace_finish")(
                post(
                  "passkey/replace-finish",
                  { challenge: c.challenge, ...extra },
                  a.full.token,
                ),
              )
            ).status,
            400,
          );
        const wrong = await http("replace")(
          post(
            "passkey/replace",
            {
              challenge: c.challenge,
              password: "wrong password",
              response: a.device(c, a.id),
            },
            a.full.token,
          ),
        );
        assert.equal(wrong.status, 401);
        assert.equal(wrong.headers.get("cache-control"), "no-store");
        assert.equal(wrong.headers.get("set-cookie"), null);
        assert.deepEqual(await wrong.json(), {
          code: "unauthenticated",
          message: "Identity service: unauthenticated.",
        });
        assert.equal(await consumedAt(c.challenge), null);

        // The whole replace through the routes.
        const begun = await http("begin")(
          post("passkey/begin", { purpose: "replace" }, a.full.token),
        );
        assert.equal(begun.status, 200);
        assert.equal(begun.headers.get("cache-control"), "no-store");
        const started = (await begun.json()).data as MfaBegin;
        assert.equal(started.action, "replace");
        const proved = await http("replace")(
          post(
            "passkey/replace",
            {
              challenge: started.challenge,
              password,
              response: a.device(started, a.id),
            },
            a.full.token,
          ),
        );
        assert.equal(proved.status, 200);
        assert.equal(proved.headers.get("cache-control"), "no-store");
        assert.equal(proved.headers.get("set-cookie"), null);
        const stage = await proved.json();
        assert.equal(stage.message, "Create your new passkey.");
        assert.equal(stage.data.action, "replace_finish");
        assert.equal(stage.data.factorKind, "passkey");
        assert.equal(stage.data.recoveryEvidence, false);
        assert.equal(typeof stage.data.challenge, "string");
        assert.equal(typeof stage.data.expiresAt, "string");
        assert.equal(typeof stage.data.options.challenge, "string");
        const next = authenticator();
        const finished = await http("replace_finish")(
          post(
            "passkey/replace-finish",
            {
              challenge: stage.data.challenge,
              response: next(stage.data as MfaBegin, a.id),
            },
            a.full.token,
          ),
        );
        assert.equal(finished.status, 200);
        assert.equal(finished.headers.get("cache-control"), "no-store");
        assert.equal(finished.headers.get("set-cookie"), null);
        assert.deepEqual(await finished.json(), {
          code: 0,
          message: "Passkey replaced.",
          data: { recoveryEvidence: false, replaced: true },
        });
        assert.ok(await store.currentSession(a.full.token));
        await denied(signIn(a, a.device, 2));
        assert.ok((await signIn(a, next, 1)).issued);
      },
    );
  } finally {
    await pool?.end();
    if (name) await admin.query(`DROP SCHEMA ${quoteSchema(name)} CASCADE`);
    admin.release();
    await root.end();
  }
});
