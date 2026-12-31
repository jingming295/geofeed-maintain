// The one place a log line or an audit row is built. Nothing else formats output
// for an operator or writes `identity_audit_events.metadata`, and that is the
// whole point: a fault can carry a password, a session token, a TOTP seed or a
// recovery code, and every one of them must reach the output as a marker rather
// than as a value.
//
// Two rules, applied in this order:
//   1. a key that is not on the allowlist is refused (audit) or replaced by the
//      marker (logs) — an unvetted key never carries its value out;
//   2. a value that is a string is scrubbed for the secret shapes this system
//      actually produces, and any value under a key whose *name* says "secret"
//      becomes the marker without being looked at.
//
// The shapes below are the four the product creates: an argon2 hash, a one-time
// token (43 base64url characters), a 32-character base32 TOTP seed and a
// four-group recovery code. A `password=…`/`token: …` pair is scrubbed by name,
// so a fault message assembled by hand is covered too.
//
// No `server-only` marker: `scripts/*.ts` and the health route both import it.

/** What a withheld value or key looks like in the output. */
export const redactionMarker = "[redacted]";

/** A metadata key outside the allowlist, or metadata shaped in a way it cannot be. */
export class RedactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedactionError";
  }
}

// A key whose name promises a credential. Applied to nested objects as well, so
// `{ error: { password: "…" } }` is marked by name rather than by shape.
const secretKeyName =
  /pass(word|wd|phrase)?|secret|token|seed|otp|recovery[-_]?code|api[-_]?key|credential|session|cookie|authorization/i;

// Ordered: the structured shapes first, then the by-name pairs, then the bare
// tokens. Each replacement keeps the surrounding text so an operator still reads
// what kind of value was withheld.
const secretShapes: ReadonlyArray<readonly [RegExp, string]> = [
  // `scheme://user:secret@host` — a connection string in a fault message.
  [
    /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)@/gi,
    `$1${redactionMarker}@`,
  ],
  [/\$?argon2(id|i|d)\$[^\s"'`,;]+/gi, redactionMarker],
  [/\b[0-9a-f]{8}(?:-[0-9a-f]{8}){3}\b/gi, redactionMarker],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${redactionMarker}`],
  [
    // `password=…`, `"token": "…"`, `recovery_code: …`, `IDENTITY_MFA_KEYS=…`
    /\b([A-Za-z0-9_-]*(?:pass(?:word|wd)?|secret|token|seed|otp|recovery[-_]?code|api[-_]?key|credential|session|cookie|mfa[-_]?keys)[A-Za-z0-9_-]*\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    `$1${redactionMarker}`,
  ],
  // A base32 TOTP seed (the shape `decryptTotp` accepts) and an opaque token.
  [/\b[A-Z2-7]{32}\b/g, redactionMarker],
  [/\b[A-Za-z0-9_-]{43}\b/g, redactionMarker],
];

/** Free text with every known secret shape replaced by the marker. */
export function scrubSecrets(text: string): string {
  let scrubbed = text;
  for (const [pattern, replacement] of secretShapes)
    scrubbed = scrubbed.replace(pattern, replacement);
  return scrubbed;
}

/**
 * The text of anything that was thrown, for a log line. A thrown value is not
 * necessarily an `Error`, and its message is exactly where a fault tends to carry
 * the value that broke it, so it is scrubbed like any other free text.
 */
export function faultText(error: unknown): string {
  if (error instanceof Error)
    return scrubSecrets(error.message || error.name || "unknown fault");
  if (typeof error === "string") return scrubSecrets(error);
  if (error === undefined || error === null) return "unknown fault";
  try {
    return scrubSecrets(JSON.stringify(error) ?? "unknown fault");
  } catch {
    return "unknown fault";
  }
}

// The database driver (`pg`, `pg-pool`) gives no code to a connect that timed
// out or to a connection that went away, so each of these messages has a word.
const driverFaults: ReadonlyMap<string, string> = new Map([
  ["timeout exceeded when trying to connect", "connect_timeout"],
  ["Connection terminated due to connection timeout", "connect_timeout"],
  ["timeout expired", "connect_timeout"],
  ["Connection terminated unexpectedly", "connection_lost"],
  [
    "Client has encountered a connection error and is not queryable",
    "connection_lost",
  ],
]);

/**
 * The same as a code, for a line that may say nothing else about the fault: the
 * error's own code (a SQLSTATE, a network error's or one of ours), else the word
 * above for its whole message, else its class. The message is only compared,
 * never put out, so nothing it carries reaches the line.
 */
export function faultCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error)
    return String(error.code);
  if (!(error instanceof Error)) return "unknown";
  return driverFaults.get(error.message) ?? error.name;
}

/** How deep a value is walked before it is replaced by the marker outright. */
const maxDepth = 4;

function redactValue(key: string, value: unknown, depth = 0): unknown {
  // The name is the first signal, and the cheaper one: a key called `password`
  // is not inspected, whatever it holds.
  if (key !== "" && secretKeyName.test(key)) return redactionMarker;
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return scrubSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= maxDepth) return redactionMarker;
  if (Array.isArray(value))
    return value.map((item) => redactValue("", item, depth + 1));
  if (typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value))
      redacted[name] = redactValue(name, item, depth + 1);
    return redacted;
  }
  // Functions, symbols and bigints have no business in a log or an audit row.
  return redactionMarker;
}

// ---------------------------------------------------------------------------
// Audit metadata: a strict allowlist, because a refused key is a bug that must
// be seen, not a value that quietly becomes a marker in the audit trail.
// ---------------------------------------------------------------------------

/** Every top-level key an audit row may carry today. */
const auditKeys: ReadonlySet<string> = new Set([
  "asnId",
  "asNumber",
  "cityId",
  "zipcodeId",
  "prefixId",
  "cidr",
  "changed",
  "before",
  "after",
  "reason",
  "verification",
  "authVersion",
  "marker",
  "versionId",
  "version",
  "previousVersionId",
  "jobId",
  "cityIds",
  "zipcodeIds",
  "by",
]);

/**
 * The top-level keys that hold a list, and only of ids: the entries one
 * Replace… deleted. Every other list is refused.
 */
const auditListKeys: ReadonlySet<string> = new Set(["cityIds", "zipcodeIds"]);

// An id as the database writes it.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The keys the two nested snapshots may carry. */
const auditNestedKeys: ReadonlySet<string> = new Set([
  "countryCode",
  "subdivisionCode",
  "cityId",
  "zipcodeId",
  "before",
  "after",
]);

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Audit metadata as it may be stored: allowlisted keys only, every free-text
 * value scrubbed. An unknown key, an array outside the list keys, a list key
 * holding anything but a list of ids (a hole, a non-id item or no list at
 * all), or a nested object whose own keys are not allowlisted throws
 * `RedactionError` — the transaction that was about to write the row rolls
 * back instead of recording something nobody vetted.
 */
export function redactAuditMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (metadata === undefined) return undefined;
  if (!plainObject(metadata))
    throw new RedactionError("Audit metadata must be an object.");
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!auditKeys.has(key))
      throw new RedactionError(
        `Audit metadata key "${key}" is not on the allowlist.`,
      );
    if (auditListKeys.has(key)) {
      // Spread, a hole is an item like any other: `undefined`, not an id.
      const ids = Array.isArray(value) ? [...(value as unknown[])] : null;
      if (
        !ids ||
        !ids.every((item) => typeof item === "string" && uuid.test(item))
      )
        throw new RedactionError(
          `Audit metadata key "${key}" must hold a list of ids.`,
        );
      redacted[key] = ids;
      continue;
    }
    if (plainObject(value)) {
      const nested: Record<string, unknown> = {};
      for (const [name, item] of Object.entries(value)) {
        if (!auditNestedKeys.has(name))
          throw new RedactionError(
            `Audit metadata key "${key}.${name}" is not on the allowlist.`,
          );
        nested[name] = redactValue(name, item);
      }
      redacted[key] = nested;
      continue;
    }
    if (Array.isArray(value))
      throw new RedactionError(
        `Audit metadata key "${key}" may not hold a list.`,
      );
    redacted[key] = redactValue(key, value);
  }
  return redacted;
}

// ---------------------------------------------------------------------------
// Log lines: one JSON object per line, allowlisted per scope.
// ---------------------------------------------------------------------------

/** The commands and routes that write to stdout/stderr. */
export type LogScope =
  | "feed-jobs"
  | "feed-worker"
  | "account-cleanup"
  | "feed-gc"
  | "backup"
  | "backup-drill"
  | "alert"
  | "cutover"
  | "health"
  | "identity"
  | "public"
  | "prefix-overviews"
  | "draft-mark";

/**
 * What each scope may say. A field name outside its own scope is not a value
 * that slips through with a marker next to it by accident — the key stays, the
 * value is the marker, so the line still shows that something was withheld.
 */
const logFields: Record<LogScope, ReadonlySet<string>> = {
  "prefix-overviews": new Set(["error"]),
  // A sync that could not compare the next file with the served one, or not mark
  // the record: `error` is a `faultCode` or a word of its own, never a prefix.
  "draft-mark": new Set(["error"]),
  // A publish refused because the disk is short: the figures the check used,
  // the directory it looked at and the setting that moves its floor. Never
  // whose click it was, nor for which record.
  "feed-jobs": new Set([
    "freeMiB",
    "floorMiB",
    "totalMiB",
    "directory",
    "setting",
  ]),
  "feed-worker": new Set([
    "state",
    "failureCode",
    "versionId",
    "jobId",
    "states",
    "error",
  ]),
  // One run over the stale accounts: how many, and which error codes. Never
  // whose account it was.
  "account-cleanup": new Set([
    "erased",
    "failed",
    "overdue",
    "errors",
    "durationMs",
  ]),
  "feed-gc": new Set([
    "state",
    "reason",
    "holder",
    "deleted",
    "orphans",
    "bytes",
    "alreadyGone",
    "scanned",
    "durationMs",
    "error",
  ]),
  backup: new Set([
    "state",
    "failure",
    "directory",
    "counts",
    "createdAt",
    "durationMs",
    "prune",
    "attempt",
    "of",
    "error",
  ]),
  // The failure alert names the unit and what it did about it; never the
  // recipient, the SMTP settings or anything the failed unit logged.
  alert: new Set(["unit", "suppressed", "error"]),
  "backup-drill": new Set([
    "state",
    "failure",
    "runId",
    "pointInTime",
    "checks",
    "restore",
    "durationMs",
    "error",
  ]),
  cutover: new Set([
    "state",
    "blocking",
    "informational",
    "digest",
    "importRun",
    "checks",
    "durationMs",
    "error",
  ]),
  health: new Set(["config", "db", "schema", "uptime", "error"]),
  // Only non-identifying diagnostics of a rate limit or a failed account
  // delete, whose `error` is a `faultCode` and nothing else: never email, id,
  // raw IP or token.
  identity: new Set([
    "action",
    "buckets",
    "sourceHash",
    "retryAfterSeconds",
    "error",
  ]),
  // The public read gate's own 429s: which buckets filled and how long the
  // window has left. Never the source itself — the bucket names are hashes.
  // And the public pages' switch when it cannot be read: `error` is a
  // `faultCode` and nothing else.
  public: new Set(["endpoint", "buckets", "retryAfterSeconds", "error"]),
};

/**
 * One log record. `at` and `scope` are this module's, the caller's fields are
 * checked against the scope's allowlist, and every string that survives is
 * scrubbed. The result is safe to `console.log` as JSON.
 */
export function logRecord(
  scope: LogScope,
  event: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  const allowed = logFields[scope];
  const record: Record<string, unknown> = {
    at: new Date().toISOString(),
    scope,
    event: scrubSecrets(event),
  };
  for (const [key, value] of Object.entries(fields))
    record[key] = allowed.has(key) ? redactValue(key, value) : redactionMarker;
  return record;
}

/** The same record as the one line that is actually printed. */
export function logLine(
  scope: LogScope,
  event: string,
  fields: Record<string, unknown> = {},
): string {
  return JSON.stringify(logRecord(scope, event, fields));
}
