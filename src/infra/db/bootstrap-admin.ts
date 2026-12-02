import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "./client";
import { PostgresConfigError, readPostgresConfig } from "./config";
import { enqueueIdentityToken, type TokenMail } from "./identity-tokens";
import {
  hashPlainPassword,
  normalizeEmail,
  validatePassword,
} from "../../modules/identity/application/password";
import { IdentityFailure } from "../../modules/identity/domain/policy";
import { readMailKeys, type MailKeys } from "../mail/crypto";
import { redactAuditMetadata } from "../logging/redact";

/** The single permanent marker row; its presence ends every later bootstrap. */
export const bootstrapMarker = "platform_admin_v1";

export type BootstrapResult =
  { status: "created"; email: string } | { status: "already-initialized" };

export type BootstrapOptions = {
  /** In-process test schema only; never read from the environment. */
  searchPath?: string;
};

/** Safe to print: names the missing or conflicting input, never a value. */
export class BootstrapFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapFailure";
  }
}

const invalid = (name: string, hint: string) =>
  new BootstrapFailure(`${name} ${hint}`);

function readEmail(env: Record<string, string | undefined>): string {
  const value = env.IDENTITY_BOOTSTRAP_EMAIL ?? "";
  if (!value.trim())
    throw invalid(
      "IDENTITY_BOOTSTRAP_EMAIL",
      "is required for the one-time platform administrator bootstrap.",
    );
  try {
    return normalizeEmail(value);
  } catch (error) {
    if (error instanceof IdentityFailure)
      throw invalid(
        "IDENTITY_BOOTSTRAP_EMAIL",
        "must be a valid email address.",
      );
    throw error;
  }
}

function readPassword(env: Record<string, string | undefined>): string {
  const value = env.IDENTITY_BOOTSTRAP_PASSWORD;
  if (value === undefined || value === "")
    throw invalid(
      "IDENTITY_BOOTSTRAP_PASSWORD",
      "is required for the one-time platform administrator bootstrap.",
    );
  try {
    return validatePassword(value);
  } catch (error) {
    if (error instanceof IdentityFailure)
      throw invalid(
        "IDENTITY_BOOTSTRAP_PASSWORD",
        "must be 12 to 128 characters of valid Unicode.",
      );
    throw error;
  }
}

function readOrigin(env: Record<string, string | undefined>): string {
  const value = env.IDENTITY_ORIGIN;
  if (!value)
    throw invalid(
      "IDENTITY_ORIGIN",
      "is required so the verification email links to the deployed site.",
    );
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalid(
      "IDENTITY_ORIGIN",
      "must be an absolute origin without a path; HTTPS is required except for loopback development addresses.",
    );
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"];
  if (
    !/^https?:$/.test(parsed.protocol) ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== "https:" &&
      (env.NODE_ENV === "production" || !loopback.includes(parsed.hostname)))
  )
    throw invalid(
      "IDENTITY_ORIGIN",
      "must be an absolute origin without a path; HTTPS is required except for loopback development addresses outside production.",
    );
  return parsed.origin;
}

function readMail(env: Record<string, string | undefined>): TokenMail {
  const origin = readOrigin(env);
  let keys: MailKeys;
  try {
    keys = readMailKeys(env);
  } catch (error) {
    // readMailKeys names the variables and never echoes their values.
    if (error instanceof PostgresConfigError)
      throw new BootstrapFailure(error.message);
    throw error;
  }
  return { keys, origin };
}

async function transaction<T>(
  pool: Pool,
  callback: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const result = await callback(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }
}

/**
 * Serializes every bootstrap attempt, including attempts in other processes:
 * the lock is transaction-scoped and keyed per database and schema.
 */
const lock = (tx: PoolClient) =>
  tx.query(
    "SELECT pg_advisory_xact_lock(194735, hashtext(current_database() || ':' || coalesce(current_schema(), 'public') || ':bootstrap-admin'))",
  );

async function initialized(tx: PoolClient): Promise<boolean> {
  const result = await tx.query("SELECT 1 FROM bootstrap_state WHERE name=$1", [
    bootstrapMarker,
  ]);
  return result.rowCount === 1;
}

/**
 * Creates the single first `platform_admin` from environment values.
 *
 * The account stays `pending` with no verified email and no MFA factor, so the
 * normal email-verification and mandatory-MFA paths still apply. A run on an
 * initialized database succeeds without touching any row; an email already in
 * use or any existing platform administrator aborts before any write.
 */
export async function runBootstrapAdmin(
  env: Record<string, string | undefined> = process.env,
  options: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const config = readPostgresConfig(env, "migration", {
    searchPath: options.searchPath,
  });
  const pool = createPostgresPool(config);
  try {
    try {
      // Cheap pre-check so an initialized database never validates secrets or
      // pays for Argon2 hashing on a repeated run.
      const done = await transaction(pool, async (tx) => {
        await lock(tx);
        return initialized(tx);
      });
      if (done) return { status: "already-initialized" };

      const email = readEmail(env);
      const password = readPassword(env);
      const mail = readMail(env);
      // Expensive hashing stays outside the advisory lock.
      const passwordHash = await hashPlainPassword(password);

      return await transaction(pool, async (tx) => {
        // Re-check under the lock: a concurrent run may have committed above.
        await lock(tx);
        if (await initialized(tx)) return { status: "already-initialized" };

        const taken = await tx.query("SELECT 1 FROM users WHERE email=$1", [
          email,
        ]);
        if (taken.rowCount)
          throw new BootstrapFailure(
            "The bootstrap email already belongs to an existing account; no account was created or changed.",
          );
        const admin = await tx.query(
          "SELECT 1 FROM users WHERE role='platform_admin' LIMIT 1",
        );
        if (admin.rowCount)
          throw new BootstrapFailure(
            "A platform administrator already exists; no account was created or promoted.",
          );

        const user = (
          await tx.query<{ id: string; email: string; authVersion: number }>(
            `INSERT INTO users(email,password_hash,credential_scheme,role,status)
           VALUES($1,$2,'argon2id','platform_admin','pending')
           RETURNING id,email,auth_version AS "authVersion"`,
            [email, passwordHash],
          )
        ).rows[0];
        await enqueueIdentityToken(tx, user, "verify_email", mail);
        await tx.query("INSERT INTO bootstrap_state(name) VALUES($1)", [
          bootstrapMarker,
        ]);
        await tx.query(
          "INSERT INTO identity_audit_events(target_user_id,action,metadata) VALUES($1,'bootstrap_admin_created',$2::jsonb)",
          [
            user.id,
            JSON.stringify(redactAuditMetadata({ marker: bootstrapMarker })),
          ],
        );
        return { status: "created", email };
      });
    } catch (error) {
      if (error instanceof BootstrapFailure) throw error;
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      const constraint =
        error && typeof error === "object" && "constraint" in error
          ? String(error.constraint)
          : "";
      if (code === "55P03")
        throw new BootstrapFailure(
          "Another bootstrap attempt is still running; retry when it finishes. No account was changed by this run.",
        );
      if (code === "23505") {
        // Registration can win the race before the insert; the marker can win it
        // between two bootstrap runs that took different advisory-lock keys.
        if (constraint === "bootstrap_state_pkey")
          return { status: "already-initialized" };
        if (constraint === "users_email_unique")
          throw new BootstrapFailure(
            "The bootstrap email already belongs to an existing account; no account was created or changed.",
          );
        throw new BootstrapFailure(
          "A unique constraint blocked the bootstrap; no account was created or changed.",
        );
      }
      throw error;
    }
  } finally {
    await pool.end();
  }
}
