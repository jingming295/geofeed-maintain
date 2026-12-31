import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  cidr,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const timestamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
const deletedAt = () => timestamp("deleted_at", { withTimezone: true });
// Non-null comparison keys make optional hierarchy levels participate in FKs.
// Real subdivision codes cannot be empty; real city IDs cannot be the nil UUID.
const subdivisionKey = () =>
  text("subdivision_key").generatedAlwaysAs(
    sql`coalesce(subdivision_code, '')`,
  );
const cityKey = () =>
  uuid("city_key").generatedAlwaysAs(
    sql`coalesce(city_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
  );

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    credentialScheme: text("credential_scheme").notNull(),
    status: text("status").notNull().default("pending"),
    role: text("role").notNull().default("user"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    verificationSource: text("verification_source"),
    authVersion: integer("auth_version").notNull().default(1),
    ...timestamps(),
    deletedAt: deletedAt(),
  },
  (t) => [
    unique("users_email_unique").on(t.email),
    check(
      "users_email_normalized",
      sql`${t.email} = lower(btrim(${t.email})) AND ${t.email} <> ''`,
    ),
    check("users_password_present", sql`${t.passwordHash} <> ''`),
    check(
      "users_credential_scheme",
      sql`${t.credentialScheme} IN ('argon2id', 'legacy_double_sha256', 'argon2id_sha256')`,
    ),
    check(
      "users_status",
      sql`${t.status} IN ('pending', 'active', 'disabled')`,
    ),
    check("users_role", sql`${t.role} IN ('user', 'platform_admin')`),
    check(
      "users_verification",
      sql`(${t.emailVerifiedAt} IS NULL AND ${t.verificationSource} IS NULL) OR (${t.emailVerifiedAt} IS NOT NULL AND ${t.verificationSource} IS NOT NULL AND ${t.verificationSource} IN ('email', 'migration', 'bootstrap'))`,
    ),
    check("users_auth_version", sql`${t.authVersion} > 0`),
  ],
);

// One row per completed one-time initialization. A row is never updated or
// deleted; its presence is the permanent "already initialized" marker.
export const bootstrapState = pgTable(
  "bootstrap_state",
  {
    name: text("name").primaryKey(),
    completedAt: timestamp("completed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "bootstrap_state_name",
      sql`${t.name} <> '' AND ${t.name} = btrim(${t.name})`,
    ),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    tokenDigest: text("token_digest").notNull(),
    purpose: text("purpose").notNull(),
    authVersion: integer("auth_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    passwordVerifiedAt: timestamp("password_verified_at", {
      withTimezone: true,
    }),
    mfaVerifiedAt: timestamp("mfa_verified_at", { withTimezone: true }),
    recoveryVerifiedAt: timestamp("recovery_verified_at", {
      withTimezone: true,
    }),
    // The coarse "Browser · OS" a password sign-in recorded, carried to the
    // session it rotates into (story 9.3). Never the raw User-Agent, never an
    // IP address; null when the browser was not recognised.
    deviceLabel: text("device_label"),
  },
  (t) => [
    unique("sessions_token_digest_unique").on(t.tokenDigest),
    check(
      "sessions_purpose",
      sql`${t.purpose} IN ('email_pending', 'password_verified', 'full')`,
    ),
    check("sessions_auth_version", sql`${t.authVersion} > 0`),
    check("sessions_expiry", sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      "sessions_evidence",
      sql`(${t.purpose} = 'email_pending' AND ${t.passwordVerifiedAt} IS NULL AND ${t.mfaVerifiedAt} IS NULL) OR (${t.purpose} = 'password_verified' AND ${t.passwordVerifiedAt} IS NOT NULL AND ${t.mfaVerifiedAt} IS NULL) OR (${t.purpose} = 'full' AND ${t.passwordVerifiedAt} IS NOT NULL AND ${t.mfaVerifiedAt} IS NOT NULL)`,
    ),
    check(
      "sessions_device_label",
      sql`${t.deviceLabel} IS NULL OR char_length(${t.deviceLabel}) BETWEEN 1 AND 64`,
    ),
    index("sessions_user_current_idx").on(t.userId, t.revokedAt, t.expiresAt),
  ],
);

export const identityAuditEvents = pgTable(
  "identity_audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    targetUserId: uuid("target_user_id").references(() => users.id),
    action: text("action").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("identity_audit_action", sql`${t.action} <> ''`),
    index("identity_audit_target_idx").on(t.targetUserId, t.createdAt),
    // What the account did: the erase clears it (`erase-account.ts`), and the
    // Overview's log reads the reader's own sign-ins through it.
    index("identity_audit_actor_idx").on(t.actorUserId, t.createdAt),
  ],
);

export const identityTokens = pgTable(
  "identity_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    purpose: text("purpose").notNull(),
    tokenDigest: text("token_digest").notNull(),
    authVersion: integer("auth_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    unique("identity_tokens_digest_unique").on(t.tokenDigest),
    check("identity_tokens_digest", sql`${t.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    // `mfa_reset_notice` is an inert purpose: it exists so an administrator's
    // MFA reset can queue one notice through the same token+outbox pipeline.
    // No handler consumes it, and its plaintext token is discarded unread.
    check(
      "identity_tokens_purpose",
      sql`${t.purpose} IN ('verify_email', 'reset_password', 'mfa_reset_notice')`,
    ),
    check("identity_tokens_version", sql`${t.authVersion} > 0`),
    check("identity_tokens_expiry", sql`${t.expiresAt} > ${t.createdAt}`),
    index("identity_tokens_user_idx").on(t.userId, t.purpose, t.consumedAt),
  ],
);

export const mailOutbox = pgTable(
  "mail_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenId: uuid("token_id")
      .notNull()
      .references(() => identityTokens.id),
    keyId: text("key_id").notNull(),
    ciphertext: text("ciphertext"),
    state: text("state").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    fence: integer("fence").notNull().default(0),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    availableAt: timestamp("available_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    failureCode: text("failure_code"),
  },
  (t) => [
    unique("mail_outbox_token_unique").on(t.tokenId),
    check(
      "mail_outbox_state",
      sql`${t.state} IN ('queued','running','succeeded','failed','cancelled','expired')`,
    ),
    check(
      "mail_outbox_attempts",
      sql`${t.attempts} BETWEEN 0 AND 5 AND ${t.fence} >= 0`,
    ),
    check(
      "mail_outbox_payload",
      sql`(${t.state} IN ('queued','running') AND ${t.ciphertext} IS NOT NULL AND ${t.finishedAt} IS NULL) OR (${t.state} IN ('succeeded','failed','cancelled','expired') AND ${t.ciphertext} IS NULL AND ${t.finishedAt} IS NOT NULL)`,
    ),
    check(
      "mail_outbox_lease",
      sql`(${t.state} = 'running') = (${t.leaseUntil} IS NOT NULL)`,
    ),
    index("mail_outbox_ready_idx").on(t.state, t.availableAt, t.leaseUntil),
    index("mail_outbox_expiry_idx").on(t.expiresAt),
  ],
);

// Ticket 9: the SMTP gateway the site sends its email through, saved by a
// platform admin on the Settings page. At most one row, and none until somebody
// sets it up: the queue above waits for it. `host` is kept in lower case because
// the password's encryption is bound to it: a row edited in the database cannot
// send the password to another server. `password_key_id` names the mail key
// (IDENTITY_MAIL_KEYS) the ciphertext was made with.
//
// The key is the singleton constraint, as in `backup_barrier` below.
export const emailSettings = pgTable(
  "email_settings",
  {
    key: text("key").primaryKey(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    mode: text("mode").notNull(),
    username: text("username").notNull(),
    passwordKeyId: text("password_key_id").notNull(),
    passwordCiphertext: text("password_ciphertext").notNull(),
    fromAddress: text("from_address").notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    changedBy: uuid("changed_by")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    check("email_settings_key", sql`${t.key} = 'global'`),
    check(
      "email_settings_host",
      sql`${t.host} <> '' AND ${t.host} = lower(btrim(${t.host}))`,
    ),
    check("email_settings_mode", sql`${t.mode} IN ('tls', 'starttls')`),
    check("email_settings_port", sql`${t.port} BETWEEN 1 AND 65535`),
    // Each mode's usual port is never the other mode's.
    check(
      "email_settings_pairing",
      sql`NOT (${t.mode} = 'tls' AND ${t.port} = 587) AND NOT (${t.mode} = 'starttls' AND ${t.port} = 465)`,
    ),
    check(
      "email_settings_text",
      sql`${t.username} <> '' AND ${t.fromAddress} <> ''`,
    ),
    check(
      "email_settings_password",
      sql`${t.passwordKeyId} ~ '^[a-zA-Z0-9_-]{1,40}$' AND ${t.passwordCiphertext} <> ''`,
    ),
  ],
);

// Epic 11: whether the public pages (the landing page, and what later tickets
// add) are open to everyone, switched by a platform admin on the Settings page.
// At most one row, and none until somebody touches the switch: no row is off.
// Who switched it and when is in the audit rows, so an erased account leaves
// nothing here.
//
// The key is the singleton constraint, as in `email_settings` above.
export const publicPagesSettings = pgTable(
  "public_pages_settings",
  {
    key: text("key").primaryKey(),
    enabled: boolean("enabled").notNull(),
  },
  (t) => [check("public_pages_settings_key", sql`${t.key} = 'global'`)],
);

export const identityRateCounters = pgTable(
  "identity_rate_counters",
  {
    bucket: text("bucket").primaryKey(),
    attempts: integer("attempts").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("identity_rate_attempts", sql`${t.attempts} > 0`),
    index("identity_rate_expiry_idx").on(t.expiresAt),
  ],
);

export const mfaCredentials = pgTable(
  "mfa_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    keyId: text("key_id").notNull(),
    ciphertext: text("ciphertext").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    lastVerifiedTimeStep: bigint("last_verified_time_step", { mode: "number" }),
    recoverySetVersion: integer("recovery_set_version").notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    unique("mfa_credentials_user_unique").on(t.userId),
    unique("mfa_credentials_owner_id_unique").on(t.userId, t.id),
    check(
      "mfa_credentials_material",
      sql`${t.keyId} ~ '^[a-zA-Z0-9_-]{1,40}$' AND ${t.ciphertext} <> ''`,
    ),
    check(
      "mfa_credentials_step",
      sql`${t.lastVerifiedTimeStep} IS NULL OR ${t.lastVerifiedTimeStep} >= 0`,
    ),
    check(
      "mfa_credentials_enabled",
      sql`NOT ${t.enabled} OR ${t.lastVerifiedTimeStep} IS NOT NULL`,
    ),
    check("mfa_credentials_set", sql`${t.recoverySetVersion} > 0`),
  ],
);

// Account recovery ID retains the original TOTP UUID used in recovery digests.
export const mfaAccounts = pgTable(
  "mfa_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    enabled: boolean("enabled").notNull().default(false),
    recoverySetVersion: integer("recovery_set_version").notNull().default(1),
  },
  (t) => [
    unique("mfa_accounts_user_unique").on(t.userId),
    unique("mfa_accounts_owner_id_unique").on(t.userId, t.id),
    check("mfa_accounts_set", sql`${t.recoverySetVersion} > 0`),
  ],
);

export const passkeyCredentials = pgTable(
  "passkey_credentials",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id").notNull(),
    accountId: uuid("account_id").notNull(),
    publicKey: text("public_key").notNull(),
    counter: bigint("counter", { mode: "number" }).notNull(),
    backupEligible: boolean("backup_eligible").notNull(),
    backedUp: boolean("backed_up").notNull(),
    ...timestamps(),
  },
  (t) => [
    unique("passkey_credentials_user_unique").on(t.userId),
    foreignKey({
      name: "passkey_account_owner_fk",
      columns: [t.userId, t.accountId],
      foreignColumns: [mfaAccounts.userId, mfaAccounts.id],
    }).onDelete("cascade"),
    check("passkey_id", sql`${t.id} ~ '^[A-Za-z0-9_-]+$'`),
    check("passkey_counter", sql`${t.counter} BETWEEN 0 AND 4294967295`),
    check("passkey_backup", sql`NOT ${t.backedUp} OR ${t.backupEligible}`),
  ],
);

export const mfaChallenges = pgTable(
  "mfa_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id),
    credentialId: uuid("credential_id").notNull(),
    factorKind: text("factor_kind").notNull().default("totp"),
    webauthnChallenge: text("webauthn_challenge"),
    rpId: text("rp_id"),
    origin: text("origin"),
    tokenDigest: text("token_digest").notNull(),
    purpose: text("purpose").notNull(),
    authVersion: integer("auth_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    unique("mfa_challenges_digest_unique").on(t.tokenDigest),
    check("mfa_challenges_kind", sql`${t.factorKind} IN ('totp','passkey')`),
    check(
      "mfa_challenges_webauthn",
      sql`${t.factorKind} <> 'passkey' OR (${t.webauthnChallenge} IS NOT NULL AND ${t.rpId} IS NOT NULL AND ${t.origin} IS NOT NULL)`,
    ),
    foreignKey({
      name: "mfa_challenges_factor_owner_fk",
      columns: [t.userId, t.credentialId],
      foreignColumns: [mfaAccounts.userId, mfaAccounts.id],
    }).onDelete("cascade"),
    check("mfa_challenges_digest", sql`${t.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    // `replace` proves the stored passkey for a swap; `replace_finish` is the
    // registration stage that exists only after that proof succeeded. `delete`
    // proves the account's owner before the account is erased.
    check(
      "mfa_challenges_purpose",
      sql`${t.purpose} IN ('setup','login','recovery','regenerate','reset','replace','replace_finish','delete')`,
    ),
    check("mfa_challenges_version", sql`${t.authVersion} > 0`),
    check("mfa_challenges_expiry", sql`${t.expiresAt} > ${t.createdAt}`),
    index("mfa_challenges_session_idx").on(t.userId, t.sessionId, t.consumedAt),
    // The foreign key's own lookup: deleting a session asks for its challenges
    // by the session alone, which the index above cannot answer.
    index("mfa_challenges_session_id_idx").on(t.sessionId),
    index("mfa_challenges_expiry_idx").on(t.expiresAt),
  ],
);

export const mfaRecoveryCodes = pgTable(
  "mfa_recovery_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    credentialId: uuid("credential_id").notNull(),
    setVersion: integer("set_version").notNull(),
    codeDigest: text("code_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "mfa_recovery_factor_owner_fk",
      columns: [t.userId, t.credentialId],
      foreignColumns: [mfaAccounts.userId, mfaAccounts.id],
    }).onDelete("cascade"),
    unique("mfa_recovery_digest_unique").on(t.codeDigest),
    check("mfa_recovery_digest", sql`${t.codeDigest} ~ '^[0-9a-f]{64}$'`),
    check("mfa_recovery_version", sql`${t.setVersion} > 0`),
    index("mfa_recovery_current_idx").on(t.userId, t.setVersion, t.consumedAt),
  ],
);

// `retired_at` (epic 10, story 2) is null while the code is valid. An ISO 3166
// sync sets it, to the `synced_at` of the sync that applied it, when no level of
// the release lists the code any more, and clears it when a later release lists
// it again. A retired row is never deleted and keeps its name; prefixes, cities
// and zipcodes keep referencing it. The sync's own snapshot reads the mark, and
// so do feed generation and the Overview's card line (strips and card read),
// which print through one rule (`printedLocation`): nothing of a retired
// country's location, and a retired subdivision's region empty.
// Story 3 adds the rest: the public lists carry it, the location lists mark it,
// a write may keep a retired code only where it is already stored
// (`resolveLocation`), and the Overview counts the prefixes that use one.
export const countries = pgTable(
  "countries",
  {
    code: text("code").primaryKey(),
    name: text("name").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [check("countries_code", sql`${t.code} ~ '^[A-Z]{2}$'`)],
);

export const subdivisions = pgTable(
  "subdivisions",
  {
    countryCode: text("country_code")
      .notNull()
      .references(() => countries.code),
    code: text("code").notNull(),
    name: text("name").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.countryCode, t.code] }),
    check(
      "subdivisions_code",
      sql`${t.code} <> '' AND ${t.code} = btrim(${t.code})`,
    ),
  ],
);

// One row per applied ISO 3166 sync (epic 10, story 1): which iso-codes release
// the country and subdivision dictionary follows from then on, who applied it,
// when, and what it changed. The newest row is the dictionary's version; an
// empty diff writes no row at all. `synced_at` is the clock at the write, taken
// under the lock that serializes dictionary writers, so the newest row is also
// the last apply. Story 10.2 added the retired and restored counts; they default
// to 0, which is what every sync before it did. Since 0023 a row also keeps
// which codes it retired and restored, per level (a subdivision in its ISO
// form, `HK-NKT`), and the ids of the records its bump gave a pending change,
// each list sorted. They default to empty: a row written before 0023, or by the
// build before it, does not know them, and its counts still say how many there
// were.
export const locationDictionarySyncs = pgTable(
  "location_dictionary_syncs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The release without its tag's `v`: "4.20.1". */
    version: text("version").notNull(),
    syncedBy: uuid("synced_by")
      .notNull()
      .references(() => users.id),
    syncedAt: timestamp("synced_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    countriesAdded: integer("countries_added").notNull(),
    countriesRenamed: integer("countries_renamed").notNull(),
    subdivisionsAdded: integer("subdivisions_added").notNull(),
    countriesRetired: integer("countries_retired").notNull().default(0),
    countriesRestored: integer("countries_restored").notNull().default(0),
    subdivisionsRetired: integer("subdivisions_retired").notNull().default(0),
    subdivisionsRestored: integer("subdivisions_restored").notNull().default(0),
    countriesRetiredCodes: text("countries_retired_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    countriesRestoredCodes: text("countries_restored_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    subdivisionsRetiredCodes: text("subdivisions_retired_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    subdivisionsRestoredCodes: text("subdivisions_restored_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    bumpedRecordIds: uuid("bumped_record_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
  },
  (t) => [
    // The shape of an official release tag (`v<major>.<minor>[.<patch>]`)
    // without its `v`, each part a plain number of at most six digits.
    check(
      "location_dictionary_syncs_version",
      sql`${t.version} ~ '^(0|[1-9][0-9]{0,5})[.](0|[1-9][0-9]{0,5})([.](0|[1-9][0-9]{0,5}))?$'`,
    ),
    check(
      "location_dictionary_syncs_counts",
      sql`${t.countriesAdded} >= 0 AND ${t.countriesRenamed} >= 0 AND ${t.subdivisionsAdded} >= 0 AND ${t.countriesRetired} >= 0 AND ${t.countriesRestored} >= 0 AND ${t.subdivisionsRetired} >= 0 AND ${t.subdivisionsRestored} >= 0`,
    ),
    index("location_dictionary_syncs_synced_idx").on(t.syncedAt),
  ],
);

export const cities = pgTable(
  "cities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    countryCode: text("country_code")
      .notNull()
      .references(() => countries.code),
    subdivisionCode: text("subdivision_code"),
    subdivisionKey: subdivisionKey(),
    name: text("name").notNull(),
    ...timestamps(),
  },
  (t) => [
    check(
      "cities_non_nil_id",
      sql`${t.id} <> '00000000-0000-0000-0000-000000000000'::uuid`,
    ),
    unique("cities_location_key").on(
      t.userId,
      t.id,
      t.countryCode,
      t.subdivisionKey,
    ),
    foreignKey({
      name: "cities_subdivision_fk",
      columns: [t.countryCode, t.subdivisionCode],
      foreignColumns: [subdivisions.countryCode, subdivisions.code],
    }),
    index("cities_owner_idx").on(t.userId, t.id),
    // One city per name in one place of one account (owner's decision,
    // 2026-11-21): the same name in the same country or region and subdivision,
    // ignoring case, is refused as `duplicate_city`. Another account, or
    // another subdivision, is another city. `cities_location_key` above is for
    // the composite foreign keys, not for names.
    uniqueIndex("cities_name_unique").on(
      t.userId,
      t.countryCode,
      t.subdivisionKey,
      sql`lower(${t.name})`,
    ),
  ],
);

export const zipcodes = pgTable(
  "zipcodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    countryCode: text("country_code")
      .notNull()
      .references(() => countries.code),
    subdivisionCode: text("subdivision_code"),
    subdivisionKey: subdivisionKey(),
    cityId: uuid("city_id"),
    cityKey: cityKey(),
    code: text("code").notNull(),
    ...timestamps(),
  },
  (t) => [
    unique("zipcodes_location_key").on(
      t.userId,
      t.id,
      t.countryCode,
      t.subdivisionKey,
      t.cityKey,
    ),
    foreignKey({
      name: "zipcodes_subdivision_fk",
      columns: [t.countryCode, t.subdivisionCode],
      foreignColumns: [subdivisions.countryCode, subdivisions.code],
    }),
    foreignKey({
      name: "zipcodes_city_fk",
      columns: [t.userId, t.cityId, t.countryCode, t.subdivisionKey],
      foreignColumns: [
        cities.userId,
        cities.id,
        cities.countryCode,
        cities.subdivisionKey,
      ],
    }),
    index("zipcodes_owner_idx").on(t.userId, t.id),
    // `zipcodes_city_fk`'s lookup when a city is deleted: without it every
    // deleted city reads all of the account's zipcodes. It starts with the
    // account, so stale statistics cannot make `zipcodes_owner_idx` look better.
    index("zipcodes_owner_city_idx")
      .on(t.userId, t.cityId)
      .where(sql`${t.cityId} IS NOT NULL`),
    // The zipcode counterpart: one code per place of one account, the city
    // included (`city_key`, so "no city" is a place too), ignoring case.
    uniqueIndex("zipcodes_code_unique").on(
      t.userId,
      t.countryCode,
      t.subdivisionKey,
      t.cityKey,
      sql`lower(${t.code})`,
    ),
  ],
);

export const userAsns = pgTable(
  "user_asns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    asNumber: bigint("as_number", { mode: "number" }).notNull(),
    publicId: text("public_id")
      .notNull()
      .default(sql`'f_' || gen_random_uuid()::text`),
    revision: integer("revision").notNull().default(1),
    // Moves only when what the feed is built from moves (a location, a located
    // prefix that went away or came back, another network's announcement that a
    // sync found), never on a restore or a moderation flip: `revision` fences
    // in-flight generations, this one tells whether the live bytes still match
    // the annotations (the cheap pending mark).
    inputRevision: integer("input_revision").notNull().default(1),
    status: text("status").notNull().default("active"),
    moderationBlock: boolean("moderation_block").notNull().default(false),
    ...timestamps(),
    deletedAt: deletedAt(),
  },
  (t) => [
    unique("user_asns_owner_asn_unique").on(t.userId, t.asNumber),
    // Red-team E1-F6: every legacy numeric feed address resolves the record
    // by `as_number`; without this index each miss was two sequential scans of
    // the whole table, a per-request amplification an anonymous reader could
    // scale. One index turns the lookup into a point read.
    index("user_asns_as_number_idx").on(t.asNumber),
    unique("user_asns_owner_id_unique").on(t.userId, t.id),
    unique("user_asns_public_id_unique").on(t.publicId),
    check("user_asns_range", sql`${t.asNumber} BETWEEN 1 AND 4294967295`),
    check(
      "user_asns_public_id",
      sql`${t.publicId} ~ '^f_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
    check("user_asns_revision", sql`${t.revision} > 0`),
    check("user_asns_status", sql`${t.status} IN ('active', 'inactive')`),
    index("user_asns_owner_page_idx").on(t.userId, t.id),
  ],
);

export const prefixes = pgTable(
  "prefixes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    userAsnId: uuid("user_asn_id").notNull(),
    canonicalCidr: cidr("canonical_cidr").notNull(),
    routeActive: boolean("route_active").notNull().default(true),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    countryCode: text("country_code").references(() => countries.code),
    subdivisionCode: text("subdivision_code"),
    subdivisionKey: subdivisionKey(),
    cityId: uuid("city_id"),
    cityKey: cityKey(),
    zipcodeId: uuid("zipcode_id"),
    ...timestamps(),
  },
  (t) => [
    unique("prefixes_asn_cidr_unique").on(t.userAsnId, t.canonicalCidr),
    check(
      "prefixes_location_country",
      sql`${t.countryCode} IS NOT NULL OR (${t.subdivisionCode} IS NULL AND ${t.cityId} IS NULL AND ${t.zipcodeId} IS NULL)`,
    ),
    foreignKey({
      name: "prefixes_owner_asn_fk",
      columns: [t.userId, t.userAsnId],
      foreignColumns: [userAsns.userId, userAsns.id],
    }),
    foreignKey({
      name: "prefixes_subdivision_fk",
      columns: [t.countryCode, t.subdivisionCode],
      foreignColumns: [subdivisions.countryCode, subdivisions.code],
    }),
    foreignKey({
      name: "prefixes_city_fk",
      columns: [t.userId, t.cityId, t.countryCode, t.subdivisionKey],
      foreignColumns: [
        cities.userId,
        cities.id,
        cities.countryCode,
        cities.subdivisionKey,
      ],
    }),
    foreignKey({
      name: "prefixes_zipcode_fk",
      columns: [
        t.userId,
        t.zipcodeId,
        t.countryCode,
        t.subdivisionKey,
        t.cityKey,
      ],
      foreignColumns: [
        zipcodes.userId,
        zipcodes.id,
        zipcodes.countryCode,
        zipcodes.subdivisionKey,
        zipcodes.cityKey,
      ],
    }),
    index("prefixes_owner_page_idx").on(t.userId, t.userAsnId, t.id),
    index("prefixes_route_idx").on(t.userAsnId, t.routeActive, t.id),
    // The lookups of `prefixes_city_fk` and `prefixes_zipcode_fk` when a city
    // or a zipcode is deleted, as in `zipcodes_owner_city_idx`.
    index("prefixes_owner_city_idx")
      .on(t.userId, t.cityId)
      .where(sql`${t.cityId} IS NOT NULL`),
    index("prefixes_owner_zipcode_idx")
      .on(t.userId, t.zipcodeId)
      .where(sql`${t.zipcodeId} IS NOT NULL`),
  ],
);

// A zero-active answer is held here until its owner decides (FR12): the sync
// writes no prefix row, it records what it would deactivate, the record revision
// it saw, a digest of the answer and a short expiry. Confirming is a bounded
// write over `affectedPrefixIds` only, so a prefix added afterwards can never be
// reached. Each record has at most one pending candidate (the partial unique
// index); a second zero-active sync supersedes the first, which may describe older
// input and an older revision.
export const prefixSyncCandidates = pgTable(
  "prefix_sync_candidates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAsnId: uuid("user_asn_id")
      .notNull()
      .references(() => userAsns.id, { onDelete: "cascade" }),
    recordRevision: integer("record_revision").notNull(),
    inputDigest: text("input_digest").notNull(),
    affectedPrefixIds: uuid("affected_prefix_ids").array().notNull(),
    state: text("state").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("prefix_sync_candidates_pending_unique")
      .on(t.userAsnId)
      .where(sql`${t.state} = 'pending'`),
    check(
      "prefix_sync_candidates_state",
      sql`${t.state} IN ('pending', 'confirmed', 'cancelled')`,
    ),
    check(
      "prefix_sync_candidates_record_revision",
      sql`${t.recordRevision} > 0`,
    ),
    check(
      "prefix_sync_candidates_input_digest",
      sql`${t.inputDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    // A candidate that is still waiting has no finish time, and a finished one
    // always has: "pending forever" and "decided without a decision" cannot exist.
    check(
      "prefix_sync_candidates_finished",
      sql`(${t.state} = 'pending') = (${t.finishedAt} IS NULL)`,
    ),
    index("prefix_sync_candidates_asn_created_idx").on(
      t.userAsnId,
      t.createdAt,
      t.id,
    ),
  ],
);

// Immutable published artefacts. A row is the database half of a version; the
// bytes live under FEED_STORAGE_DIR/<id>/geofeed.csv and are never rewritten.
// `staged` is a reservation before the file exists, `successful` is servable,
// and `deleting` is the GC mark that takes it out of service first (AD-9).
export const feedVersions = pgTable(
  "feed_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAsnId: uuid("user_asn_id")
      .notNull()
      .references(() => userAsns.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    state: text("state").notNull().default("staged"),
    contentSha256: text("content_sha256").notNull(),
    byteSize: integer("byte_size").notNull(),
    lineCount: integer("line_count").notNull(),
    // The record's `input_revision` these bytes were built from, or the later one
    // at which a publish or a sync found that they are still what the record
    // prints; null for an imported version, which never proved it matches its
    // annotations.
    inputRevision: integer("input_revision"),
    // Immutable rows carry one timestamp: when this version was registered.
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // When retention marked this version `deleting` (AD-9). The GC's grace period
    // is measured from here rather than from `created_at`: a version published and
    // evicted in the same minute is exactly the one a reader may still be opening,
    // so it must be the one that waits.
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
  },
  (t) => [
    unique("feed_versions_asn_version_unique").on(t.userAsnId, t.version),
    // Needed as the parent key of the pointer's composite foreign key, so a
    // pointer can never name another record's version.
    unique("feed_versions_asn_id_unique").on(t.userAsnId, t.id),
    check(
      "feed_versions_state",
      sql`${t.state} IN ('staged', 'successful', 'deleting')`,
    ),
    check("feed_versions_version", sql`${t.version} > 0`),
    check(
      "feed_versions_content_sha256",
      sql`${t.contentSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "feed_versions_size",
      sql`${t.byteSize} >= 0 AND ${t.lineCount} >= 0`,
    ),
    // Only the eviction mark carries a mark time, and every eviction has one:
    // "deleting forever, un-collectable" cannot be stored.
    check(
      "feed_versions_deleting_at",
      sql`(${t.state} = 'deleting') = (${t.deletingAt} IS NOT NULL)`,
    ),
    index("feed_versions_asn_created_idx").on(t.userAsnId, t.createdAt, t.id),
  ],
);

// One row per "generate" click: the durable queue the deadline lives in. The
// deadline is written from the server's own receipt time, so queue wait counts
// against it and a client can never extend it. `attempts` is both the retry
// count and the fence: only the claim that incremented it last may finish the
// job (AD-10).
export const feedJobs = pgTable(
  "feed_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAsnId: uuid("user_asn_id")
      .notNull()
      .references(() => userAsns.id, { onDelete: "cascade" }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => users.id),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text("state").notNull().default("queued"),
    // Captured at enqueue so the finish can tell whether the authority under
    // which it was accepted still exists (AD-7): the requester's and the owner's
    // account versions, and the record revision the work was based on.
    requesterAuthVersion: integer("requester_auth_version").notNull(),
    ownerAuthVersion: integer("owner_auth_version").notNull(),
    recordRevision: integer("record_revision").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    failureCode: text("failure_code"),
    versionId: uuid("version_id"),
  },
  (t) => [
    // A repeated click returns the original row instead of creating a second job.
    unique("feed_jobs_idempotency_unique").on(t.userAsnId, t.idempotencyKey),
    // One non-terminal job per record (AD-10): a second click joins the work
    // already running instead of starting a parallel generation.
    uniqueIndex("feed_jobs_active_unique")
      .on(t.userAsnId)
      .where(sql`${t.state} IN ('queued', 'running')`),
    // The worker's sweep and claim compare the deadline of the jobs still in
    // play (against `statement_timestamp()`, so it is an index condition), and
    // the claim orders by it; only those jobs are indexed. The expiries in
    // enqueue and read find their rows by record and job id, not through it.
    index("feed_jobs_deadline_active_idx")
      .on(t.deadlineAt)
      .where(sql`${t.state} IN ('queued', 'running')`),
    check(
      "feed_jobs_state",
      sql`${t.state} IN ('queued', 'running', 'succeeded', 'failed')`,
    ),
    check(
      "feed_jobs_idempotency_key",
      sql`${t.idempotencyKey} ~ '^[0-9A-Za-z_-]{16,64}$'`,
    ),
    // The budget is measured from receipt, so this can never be equal or later.
    check("feed_jobs_deadline", sql`${t.deadlineAt} > ${t.receivedAt}`),
    // A claimed job holds a lease and every other state holds none, so a stale
    // worker can never finish a job that has already been swept or re-claimed.
    check(
      "feed_jobs_lease",
      sql`(${t.state} = 'running') = (${t.leaseUntil} IS NOT NULL)`,
    ),
    check(
      "feed_jobs_failure_code",
      sql`${t.failureCode} IS NULL OR ${t.failureCode} IN ('upstream_unavailable', 'deadline_exceeded', 'generation_failed', 'stale')`,
    ),
    check(
      "feed_jobs_failure",
      sql`(${t.state} = 'failed') = (${t.failureCode} IS NOT NULL)`,
    ),
    check(
      "feed_jobs_finished",
      sql`(${t.state} IN ('succeeded', 'failed')) = (${t.finishedAt} IS NOT NULL)`,
    ),
    check("feed_jobs_attempts", sql`${t.attempts} >= 0`),
    check(
      "feed_jobs_requester_auth_version",
      sql`${t.requesterAuthVersion} > 0 AND ${t.ownerAuthVersion} > 0 AND ${t.recordRevision} > 0`,
    ),
    // A succeeded job always names the artefact it produced, and no other state
    // may name one: a "success without a version" cannot exist in the table.
    check(
      "feed_jobs_version",
      sql`(${t.state} = 'succeeded') = (${t.versionId} IS NOT NULL)`,
    ),
    // The parent key of the composite foreign key below, so a job can never name
    // another record's version even when application code passes the wrong id.
    foreignKey({
      name: "feed_jobs_version_fk",
      columns: [t.userAsnId, t.versionId],
      foreignColumns: [feedVersions.userAsnId, feedVersions.id],
    }),
    index("feed_jobs_pending_idx").on(t.state, t.receivedAt),
    index("feed_jobs_requester_key_idx").on(t.requestedBy, t.idempotencyKey),
    index("feed_jobs_asn_received_idx").on(t.userAsnId, t.receivedAt),
  ],
);

// The only mutable part of publication: exactly one current version per record.
// It is switched with a compare-and-set so a restore and a publish cannot both
// win; the served bytes always come from this row's version, never from a
// "current file" path.
export const feedPointers = pgTable(
  "feed_pointers",
  {
    userAsnId: uuid("user_asn_id")
      .primaryKey()
      .references(() => userAsns.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "feed_pointers_version_fk",
      columns: [t.userAsnId, t.versionId],
      foreignColumns: [feedVersions.userAsnId, feedVersions.id],
    }),
  ],
);

// One row per migration import attempt over one legacy copy (AD-17). The row is
// written before the copy is replayed and finished when the run ends, so an
// interrupted run is still visible as `running` instead of leaving no trace.
// `counts` is the report's own tally: what the run created, what it found through
// `legacy_id_map`, what the copy held that is deliberately not imported, and how
// many rows it skipped.
export const migrationRuns = pgTable(
  "migration_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The copy's digest (sidecars included), the value the preflight prints. */
    sourceSha256: text("source_sha256").notNull(),
    state: text("state").notNull().default("running"),
    counts: jsonb("counts").$type<Record<string, unknown>>(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "migration_runs_source_sha256",
      sql`${t.sourceSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "migration_runs_state",
      sql`${t.state} IN ('running', 'succeeded', 'failed')`,
    ),
    // A run that is still going has neither a finish time nor a tally, and a
    // finished one always has both: "finished silently" cannot be stored.
    check(
      "migration_runs_finished",
      sql`(${t.state} = 'running') = (${t.finishedAt} IS NULL)`,
    ),
    check(
      "migration_runs_counts",
      sql`(${t.state} = 'running') = (${t.counts} IS NULL)`,
    ),
  ],
);

// AD-17's old-id map: one row for every entity the import created, so a rerun
// finds its own work instead of inserting a second copy. `user_id` belongs to the
// key rather than decorating it: the legacy city/zipcode dictionary is global
// while the target dictionary is per account, so one legacy city referenced by
// two accounts becomes two target rows and needs two mappings. `target_id` cannot
// carry a foreign key (it names one of six tables); only rows inserted with
// `RETURNING` by this import are ever mapped, so a map row can never point at a
// row the import did not create. A `Feeds` row is keyed by the legacy `ASNs.id`
// the file belonged to and names the version this run wrote — it exists only when
// a version was published, so a copy with no file, or an empty one, is recorded by
// its `legacy_feed_aliases` row alone.
export const legacyIdMap = pgTable(
  "legacy_id_map",
  {
    legacyTable: text("legacy_table").notNull(),
    legacyId: bigint("legacy_id", { mode: "number" }).notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    targetId: uuid("target_id").notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => migrationRuns.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.legacyTable, t.legacyId, t.userId] }),
    check(
      "legacy_id_map_table",
      sql`${t.legacyTable} IN ('Users', 'ASNs', 'Prefixes', 'Cities', 'Zipcodes', 'Feeds')`,
    ),
    check("legacy_id_map_legacy_id", sql`${t.legacyId} > 0`),
    index("legacy_id_map_owner_idx").on(t.userId, t.legacyTable),
  ],
);

// FR22/AD-17's fixed digit mapping: one permanent row per migrated AS number,
// naming the record the import created for it. The legacy app published each
// number as a file and the digit URL asked only about the number, so a second
// account adding the same number afterwards would silently take the address over.
// This table is the answer: while an alias exists the digit URL resolves this
// record and serves its pointer, and nothing an account does to its own
// same-number record can move it. The bytes are never copied here — the record's
// pointer stays the only source, so the owner's later publishes reach the old
// address exactly as they reach the `f_` link.
//
// No row is ever updated or deleted by an import: the alias is written once, in
// the same transaction as the record, and `ON CONFLICT DO NOTHING` plus a
// read-back is how a duplicate legacy number is detected rather than stolen.
export const legacyFeedAliases = pgTable(
  "legacy_feed_aliases",
  {
    asNumber: bigint("as_number", { mode: "number" }).primaryKey(),
    userAsnId: uuid("user_asn_id")
      .notNull()
      .references(() => userAsns.id),
    runId: uuid("run_id")
      .notNull()
      .references(() => migrationRuns.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "legacy_feed_aliases_as_number",
      sql`${t.asNumber} BETWEEN 1 AND 4294967295`,
    ),
    index("legacy_feed_aliases_record_idx").on(t.userAsnId),
  ],
);

// A number an owner hard-deleted, kept permanently so the digit address stays
// dark. Deleting the record removes the alias and the row, which empties both
// "an alias claims this number" and "PostgreSQL has seen this number". The
// reader answers every unaliased number with its 404 (the old file tree is not
// read since 2026-11-21), and this mark keeps that answer for the number even if
// a later record or alias claims it, which is why it is per *number* and
// outlives every record.
//
// It is written only when the delete leaves no `user_asns` row of that number at
// all: while another account still manages it, the address keeps its existing
// per-number rule. Nothing updates a row: a number retired once stays retired,
// so re-adding it yields a new `f_` id and a digit address that still 404s. Only
// the erase of the account that retired it takes the row away
// (`erase-account.ts`), and the address still 404s then, being unaliased.
// The registry's last answer per prefix, so a preview never calls the registry.
// Public facts with no owner; a real generation still asks RIPE itself.
export const prefixOverviews = pgTable("prefix_overviews", {
  prefix: text("prefix").primaryKey(),
  originAsn: text("origin_asn"),
  relatedPrefixes: text("related_prefixes").array().notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const retiredAsNumbers = pgTable(
  "retired_as_numbers",
  {
    asNumber: bigint("as_number", { mode: "number" }).primaryKey(),
    retiredAt: timestamp("retired_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    retiredByUserId: uuid("retired_by_user_id")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    check(
      "retired_as_numbers_range",
      sql`${t.asNumber} BETWEEN 1 AND 4294967295`,
    ),
  ],
);

// AD-16's barrier: exactly one row, held by at most one backup at a time. A
// conditional update (`holder IS NULL OR expires_at <= now()`) is the whole
// mutual exclusion, and the expiry is what keeps a killed backup from wedging
// cleanup forever. The collector locks this same row for update and refuses to
// delete anything while a live holder exists, so "no new deletion eligibility
// during an active backup" is a lock rather than a convention.
//
// The key is the singleton constraint: `key` is the primary key and a CHECK pins
// it to one value, so a second barrier row cannot be inserted either.
export const backupBarrier = pgTable(
  "backup_barrier",
  {
    key: text("key").primaryKey(),
    /** The `backup_runs.id` of the backup that holds it; `null` is free. */
    holder: uuid("holder"),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [
    check("backup_barrier_key", sql`${t.key} = 'global'`),
    // Held means it has a window, free means it has none: a holder without an
    // expiry (which would never become reusable) cannot be stored.
    check(
      "backup_barrier_window",
      sql`(${t.holder} IS NULL) = (${t.acquiredAt} IS NULL) AND (${t.holder} IS NULL) = (${t.expiresAt} IS NULL)`,
    ),
    check(
      "backup_barrier_expiry",
      sql`${t.expiresAt} IS NULL OR ${t.expiresAt} > ${t.acquiredAt}`,
    ),
  ],
);

// One row per backup attempt, written by the same statement that takes the
// barrier (see `backup/barrier.ts`), so "running without a barrier" has no
// representation: the INSERT selects from the UPDATE's `RETURNING`, and the
// barrier window it copies is NOT NULL. A killed run stays `running` with a
// window that expires on its own; only a terminal state carries a finish time.
export const backupRuns = pgTable(
  "backup_runs",
  {
    /** Supplied by the caller; this id is also the barrier's holder. */
    id: uuid("id").primaryKey(),
    state: text("state").notNull().default("running"),
    /**
     * `busy` — another backup held the barrier (no row is ever written then);
     * `dump_failed`, `corrupt`, `aborted` — the dump, the copied bytes or the run
     * itself; `expired` — the bytes were fine but the barrier was gone at the end.
     */
    failureCode: text("failure_code"),
    barrierAcquiredAt: timestamp("barrier_acquired_at", {
      withTimezone: true,
    }).notNull(),
    barrierExpiresAt: timestamp("barrier_expires_at", {
      withTimezone: true,
    }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** The published directory's name; only a successful run has one. */
    directory: text("directory"),
    dumpSha256: text("dump_sha256"),
    dumpBytes: bigint("dump_bytes", { mode: "number" }),
    manifestDigest: text("manifest_digest"),
    /** Versions whose files were copied, files written, and their total bytes. */
    versionCount: integer("version_count").notNull().default(0),
    fileCount: integer("file_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    check(
      "backup_runs_state",
      sql`${t.state} IN ('running', 'succeeded', 'failed')`,
    ),
    check(
      "backup_runs_failure_code",
      sql`${t.failureCode} IS NULL OR ${t.failureCode} IN ('busy', 'dump_failed', 'corrupt', 'aborted', 'expired')`,
    ),
    // A reason exists exactly when the run failed, and a finish time exists
    // exactly when it is no longer running: neither "succeeded silently" nor
    // "failed with no reason" can be stored.
    check(
      "backup_runs_failure",
      sql`(${t.state} = 'failed') = (${t.failureCode} IS NOT NULL)`,
    ),
    check(
      "backup_runs_finished",
      sql`(${t.state} = 'running') = (${t.finishedAt} IS NULL)`,
    ),
    check(
      "backup_runs_finished_order",
      sql`${t.finishedAt} IS NULL OR ${t.finishedAt} >= ${t.startedAt}`,
    ),
    check(
      "backup_runs_barrier_window",
      sql`${t.barrierExpiresAt} > ${t.barrierAcquiredAt}`,
    ),
    // A published backup is exactly one with a directory and a dump; a failed run
    // may name whatever it managed to measure but never a directory, because
    // nothing was renamed into place.
    check(
      "backup_runs_published",
      sql`(${t.state} = 'succeeded') = (${t.directory} IS NOT NULL)`,
    ),
    check(
      "backup_runs_dump",
      sql`${t.state} <> 'succeeded' OR ${t.dumpSha256} IS NOT NULL`,
    ),
    check(
      "backup_runs_dump_sha256",
      sql`${t.dumpSha256} IS NULL OR ${t.dumpSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "backup_runs_manifest_digest",
      sql`${t.manifestDigest} IS NULL OR ${t.manifestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "backup_runs_counts",
      sql`${t.versionCount} >= 0 AND ${t.fileCount} >= 0 AND ${t.totalBytes} >= 0`,
    ),
    index("backup_runs_started_idx").on(t.startedAt),
  ],
);
