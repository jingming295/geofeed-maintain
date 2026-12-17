import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { PostgresIdentityStore } from "./identity-store";
import {
  confirmPassword,
  provePassword,
  type PostgresCredentials,
  type Source,
} from "./identity-credentials";
import { countBuckets, hashBucketPart, type Queryable } from "./rate-limit";
import { decryptMail, encryptMail, type MailKeys } from "../mail/crypto";
import {
  createSmtpSender,
  SmtpFailure,
  type MailSender,
  type SmtpConfig,
} from "../mail/smtp";
import {
  checkEmailSettings,
  checkRecipient,
  type EmailSettings,
  type EmailSettingsInput,
  type SavedEmailSettings,
  type SettingsProblem,
  type TestResult,
} from "../../modules/settings/domain/email";
import { utcMinute } from "../../modules/shared/utc-time";

/** The audit row of one save: `{changed}`, in words, never a value. */
export const emailSettingsAuditAction = "save_email_settings";

/** Tests that reach the gateway, per administrator, per 15 minutes. */
export const testEmailLimit = 10;

/**
 * A field the server refused. Nothing was written and nothing was contacted.
 * `savedHost` comes with the refusal to send the saved password to another
 * server: it names the one that password belongs to, as it is saved now.
 */
export class EmailSettingsRefusal extends Error {
  constructor(
    readonly problem: SettingsProblem,
    readonly savedHost?: string,
  ) {
    super(`Email settings refused: ${problem.field} ${problem.reason}.`);
    this.name = "EmailSettingsRefusal";
  }
}

/** What keeps every queued email waiting before one is tried. */
export type GatewayGap = "not_set_up" | "password_unreadable";

type Row = Omit<SavedEmailSettings, "passwordReadable" | "changedAt"> & {
  keyId: string;
  ciphertext: string;
  changedAt: Date;
};

/** The saved row, with its password when the site's mail keys still open it. */
type Saved = { settings: SavedEmailSettings; password: string | null };

// The password is bound to the one server it may be sent to: opened for any
// other name, a row edited in the database included, it is unreadable.
const passwordAAD = (host: string) => `geofeed:smtp-password:v1:${host}`;

function openPassword(keys: MailKeys, row: Row): string | null {
  try {
    const password = decryptMail(
      keys,
      row.keyId,
      passwordAAD(row.host),
      row.ciphertext,
    );
    return typeof password === "string" && password !== "" ? password : null;
  } catch {
    return null;
  }
}

async function readSaved(
  q: Queryable,
  keys: MailKeys,
  lock: "" | "FOR UPDATE OF s" = "",
): Promise<Saved | null> {
  const row = (
    await q.query<Row>(
      `SELECT s.host, s.port, s.mode, s.username, s.from_address AS "from",
              s.password_key_id AS "keyId", s.password_ciphertext AS ciphertext,
              s.changed_at AS "changedAt", u.email AS "changedBy"
         FROM email_settings s LEFT JOIN users u ON u.id = s.changed_by
        WHERE s.key = 'global' ${lock}`,
    )
  ).rows[0];
  if (!row) return null;
  const password = openPassword(keys, row);
  return {
    settings: {
      host: row.host,
      port: row.port,
      mode: row.mode,
      username: row.username,
      from: row.from,
      passwordReadable: password !== null,
      changedAt: row.changedAt.toISOString(),
      changedBy: row.changedBy,
    },
    password,
  };
}

/**
 * The gateway for the mail worker, read on every run so a save needs no
 * restart, or why there is none to use yet.
 */
export async function readSiteGateway(
  q: Queryable,
  keys: MailKeys,
): Promise<{ gateway: SmtpConfig } | { waiting: GatewayGap }> {
  const saved = await readSaved(q, keys);
  if (!saved) return { waiting: "not_set_up" };
  if (saved.password === null) return { waiting: "password_unreadable" };
  return { gateway: gatewayFor(saved.settings, saved.password) };
}

const gatewayFor = (
  { host, port, mode, username, from }: Omit<EmailSettings, "password">,
  password: string,
): SmtpConfig => ({ host, port, mode, user: username, password, from });

// Which of the page's fields one save moved, in its order and its words.
function changedFields(
  before: SavedEmailSettings | undefined,
  after: EmailSettings,
): string {
  const fields: [string, boolean][] = [
    ["server", before?.host !== after.host],
    ["encryption", before?.mode !== after.mode],
    ["port", before?.port !== after.port],
    ["username", before?.username !== after.username],
    ["SMTP password", after.password !== null],
    ["From address", before?.from !== after.from],
  ];
  return (
    fields
      .filter(([, changed]) => changed)
      .map(([name]) => name)
      .join(", ") || "nothing"
  );
}

// The same check the page ran, against the settings as they are saved now.
function check(
  input: EmailSettingsInput,
  saved: Saved | null,
): { values: EmailSettings; password: string } {
  const savedFor =
    saved && saved.password !== null ? saved.settings.host : null;
  const checked = checkEmailSettings(input, savedFor);
  if ("problem" in checked)
    throw new EmailSettingsRefusal(
      checked.problem,
      checked.problem.reason === "new_server"
        ? (savedFor ?? undefined)
        : undefined,
    );
  const { values } = checked;
  const password = values.password ?? saved?.password;
  // Cannot happen: only a saved password that can be read may stay blank.
  if (!password)
    throw new EmailSettingsRefusal({ field: "password", reason: "missing" });
  return { values, password };
}

/*
 * Ticket 9: the site's email settings, read, saved and tested by a platform
 * admin on `/admin/settings`. The gateway receives every password-reset link
 * the site sends, so a save asks for the admin's sign-in password again, and
 * the saved SMTP password only ever goes to the server it was saved for.
 *
 * No connection or transaction is held while Argon2 runs or while a gateway is
 * contacted: the pool is small, and a gateway may take half a minute.
 */
export class PostgresEmailSettings {
  constructor(
    private readonly pool: Pool,
    private readonly store: PostgresIdentityStore,
    private readonly credentials: PostgresCredentials,
    private readonly mail: { keys: MailKeys; origin: string },
    private readonly senderFor: (
      gateway: SmtpConfig,
    ) => MailSender = createSmtpSender,
  ) {}

  /** The saved settings without their password, or null when there are none. */
  read(token: string): Promise<SavedEmailSettings | null> {
    return this.store.authorizedRead(
      token,
      { administrative: true },
      async (tx) => (await readSaved(tx, this.mail.keys))?.settings ?? null,
    );
  }

  /**
   * Saves every field at once. Every try counts, right or wrong, against the
   * same limits as a password change; then come the values, and only then the
   * sign-in password. The write repeats the two checks that can have gone stale
   * since, under its locks: the credential, and the server the saved password
   * belongs to, which another admin may have changed meanwhile.
   */
  async save(
    token: string,
    input: EmailSettingsInput & { currentPassword: unknown },
    source: Source,
  ): Promise<SavedEmailSettings> {
    const { user } = await this.store.requireCapability(token, "admin");
    await this.credentials.throttle("email-settings", source, user.id);
    check(input, await readSaved(this.pool, this.mail.keys));
    if (typeof input.currentPassword !== "string" || !input.currentPassword)
      throw new EmailSettingsRefusal({
        field: "currentPassword",
        reason: "missing",
      });
    const proven = await provePassword(
      this.pool,
      user.id,
      input.currentPassword,
    );
    const audit = {
      action: emailSettingsAuditAction,
      metadata: {} as Record<string, unknown>,
    };
    return this.store.authorizedWrite(
      token,
      { administrative: true, audit },
      async (tx, actor) => {
        await confirmPassword(tx, actor.user.id, proven);
        const before = await readSaved(tx, this.mail.keys, "FOR UPDATE OF s");
        const { values, password } = check(input, before);
        // Always under the active key, so a save is also how an old key is
        // retired.
        const sealed = encryptMail(
          this.mail.keys,
          passwordAAD(values.host),
          password,
        );
        const { changedAt } = (
          await tx.query<{ changedAt: Date }>(
            `INSERT INTO email_settings
               (key, host, port, mode, username, password_key_id, password_ciphertext, from_address, changed_at, changed_by)
             VALUES ('global',$1,$2,$3,$4,$5,$6,$7,clock_timestamp(),$8)
             ON CONFLICT (key) DO UPDATE SET
               host=excluded.host, port=excluded.port, mode=excluded.mode,
               username=excluded.username,
               password_key_id=excluded.password_key_id,
               password_ciphertext=excluded.password_ciphertext,
               from_address=excluded.from_address,
               changed_at=excluded.changed_at, changed_by=excluded.changed_by
             RETURNING changed_at AS "changedAt"`,
            [
              values.host,
              values.port,
              values.mode,
              values.username,
              sealed.keyId,
              sealed.ciphertext,
              values.from,
              actor.user.id,
            ],
          )
        ).rows[0];
        audit.metadata.changed = changedFields(before?.settings, values);
        return {
          host: values.host,
          port: values.port,
          mode: values.mode,
          username: values.username,
          from: values.from,
          passwordReadable: true,
          changedAt: changedAt.toISOString(),
          changedBy: actor.user.email,
        };
      },
    );
  }

  /**
   * Sends one email through exactly these values, saved or not. The saved
   * settings and the queue are not touched, and only a test that is about to
   * reach the gateway counts.
   */
  async test(
    token: string,
    input: EmailSettingsInput & { to: unknown },
  ): Promise<TestResult> {
    const { user } = await this.store.requireCapability(token, "admin");
    const { values, password } = check(
      input,
      await readSaved(this.pool, this.mail.keys),
    );
    const recipient = checkRecipient(input.to);
    if ("problem" in recipient)
      throw new EmailSettingsRefusal(recipient.problem);
    await countBuckets(this.pool, [
      {
        key: `email-test:account:${hashBucketPart(user.id)}`,
        limit: testEmailLimit,
      },
    ]);
    try {
      await this.senderFor(gatewayFor(values, password))({
        to: recipient.to,
        subject: "Test email from Geofeed Maintain",
        text: [
          "This is a test email.",
          `An administrator of ${this.mail.origin} sent it to check that the site can send email. You don't need to do anything.`,
          `Sent ${utcMinute(new Date())} UTC.`,
        ].join("\n"),
        messageId: `<${randomUUID()}@geofeed-maintain>`,
      });
      return "accepted";
    } catch (error) {
      if (error instanceof SmtpFailure) return error.kind;
      throw error;
    }
  }
}
