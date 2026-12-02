// The legacy copy is read here and nowhere else. This module must be incapable of
// changing what it reads: it opens the file with `node:sqlite` in read-only mode
// and issues nothing but `SELECT`s. The app that wrote this file (and its ORM)
// was retired on 2026-11-21, so this reader is the only code left that opens it.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dataDirectory } from "../feed-store/root";

/**
 * Every failure is reported through this class with an authored message, so no
 * driver stack trace, SQL text or filesystem path beyond the requested copy can
 * reach the operator.
 */
export class LegacyDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyDatabaseError";
  }
}

export type LegacyUser = {
  id: number;
  email: string;
  password: string;
  isActive: boolean;
};

export type LegacyAsn = {
  id: number;
  /** Stored as TEXT by the old schema; the report classifies it, never casts it. */
  asNumber: string;
  userId: number;
  isActive: boolean;
  isDeleted: boolean;
};

export type LegacyPrefix = {
  id: number;
  prefix: string;
  asnId: number;
  countryId: number | null;
  subdivisionId: number | null;
  cityId: number | null;
  zipcodeId: number | null;
  isActive: boolean;
  isDeleted: boolean;
};

export type LegacyDictionaryRow = { id: number; isDeleted: boolean };

// The import needs what the report never had to look at: the public dictionary's
// own columns, so a legacy country id can become a target country code and a
// legacy city or zipcode can be copied into one account's private dictionary.
// Every row still carries `isDeleted`, which is what the preflight reports on.

export type LegacyCountry = LegacyDictionaryRow & {
  /** ISO-3166-1 alpha-2 — the target `countries` primary key. */
  alpha2Code: string;
  name: string;
};

export type LegacySubdivision = LegacyDictionaryRow & {
  /** The admin1 code the target `subdivisions` table keys on (`CA`, `07`). */
  code: string;
  name: string;
  countryId: number;
};

/** A legacy city carries a country *or* a subdivision, never both. */
export type LegacyCity = LegacyDictionaryRow & {
  name: string;
  countryId: number | null;
  subdivisionId: number | null;
};

export type LegacyZipcode = LegacyDictionaryRow & {
  /** The target stores a zipcode's text as its `code`. */
  code: string;
  cityId: number;
};

/** Everything the report needs, already ordered by legacy id. */
export type LegacySnapshot = {
  /**
   * One digest over the copy and the sidecars that hold data, so the same value
   * cannot describe two different databases (see `hashCopy`).
   */
  sha256: string;
  /** Sidecar suffixes folded into `sha256`, in the order they were hashed. */
  sidecars: string[];
  users: LegacyUser[];
  asns: LegacyAsn[];
  prefixes: LegacyPrefix[];
  countries: LegacyCountry[];
  subdivisions: LegacySubdivision[];
  cities: LegacyCity[];
  zipcodes: LegacyZipcode[];
};

// Only the columns the report and the import read are selected: a wider
// `SELECT *` would drag tokens, avatars and unused legacy columns into memory for
// no reason.
const queries = {
  users: "SELECT id, email, password, is_active FROM Users ORDER BY id",
  asns: "SELECT id, as_number, user_id, is_active, is_deleted FROM ASNs ORDER BY id",
  prefixes:
    "SELECT id, prefix, asn_id, country_id, subdivision_id, city_id, zipcode_id, is_active, is_deleted FROM Prefixes ORDER BY id",
  countries:
    "SELECT id, alpha_2_code, name, is_deleted FROM Countries ORDER BY id",
  subdivisions:
    "SELECT id, code_3166_2, name, country_id, is_deleted FROM Subdivisions ORDER BY id",
  cities:
    "SELECT id, name, country_id, subdivision_id, is_deleted FROM Cities ORDER BY id",
  zipcodes: "SELECT id, name, city_id, is_deleted FROM Zipcodes ORDER BY id",
} as const;

function integer(value: unknown, column: string): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new LegacyDatabaseError(`the legacy copy has a non-integer ${column}`);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function flag(value: unknown): boolean {
  return value === 1 || value === 1n || value === true;
}

function optionalId(value: unknown, column: string): number | null {
  return value == null ? null : integer(value, column);
}

function rows(db: DatabaseSync, sql: string): Record<string, unknown>[] {
  return db.prepare(sql).all();
}

function read(db: DatabaseSync): Omit<LegacySnapshot, "sha256" | "sidecars"> {
  return {
    users: rows(db, queries.users).map((row): LegacyUser => ({
      id: integer(row.id, "Users.id"),
      email: text(row.email),
      password: text(row.password),
      isActive: flag(row.is_active),
    })),
    asns: rows(db, queries.asns).map((row): LegacyAsn => ({
      id: integer(row.id, "ASNs.id"),
      asNumber: text(row.as_number),
      userId: integer(row.user_id, "ASNs.user_id"),
      isActive: flag(row.is_active),
      isDeleted: flag(row.is_deleted),
    })),
    prefixes: rows(db, queries.prefixes).map((row): LegacyPrefix => ({
      id: integer(row.id, "Prefixes.id"),
      prefix: text(row.prefix),
      asnId: integer(row.asn_id, "Prefixes.asn_id"),
      countryId: optionalId(row.country_id, "Prefixes.country_id"),
      subdivisionId: optionalId(row.subdivision_id, "Prefixes.subdivision_id"),
      cityId: optionalId(row.city_id, "Prefixes.city_id"),
      zipcodeId: optionalId(row.zipcode_id, "Prefixes.zipcode_id"),
      isActive: flag(row.is_active),
      isDeleted: flag(row.is_deleted),
    })),
    countries: rows(db, queries.countries).map((row): LegacyCountry => ({
      id: integer(row.id, "Countries.id"),
      alpha2Code: text(row.alpha_2_code),
      name: text(row.name),
      isDeleted: flag(row.is_deleted),
    })),
    subdivisions: rows(db, queries.subdivisions).map(
      (row): LegacySubdivision => ({
        id: integer(row.id, "Subdivisions.id"),
        code: text(row.code_3166_2),
        name: text(row.name),
        countryId: integer(row.country_id, "Subdivisions.country_id"),
        isDeleted: flag(row.is_deleted),
      }),
    ),
    cities: rows(db, queries.cities).map((row): LegacyCity => ({
      id: integer(row.id, "Cities.id"),
      name: text(row.name),
      countryId: optionalId(row.country_id, "Cities.country_id"),
      subdivisionId: optionalId(row.subdivision_id, "Cities.subdivision_id"),
      isDeleted: flag(row.is_deleted),
    })),
    zipcodes: rows(db, queries.zipcodes).map((row): LegacyZipcode => ({
      id: integer(row.id, "Zipcodes.id"),
      code: text(row.name),
      cityId: integer(row.city_id, "Zipcodes.city_id"),
      isDeleted: flag(row.is_deleted),
    })),
  };
}

// A copy in WAL or rollback-journal mode keeps committed pages outside the main
// file, and the queries below see them. `-shm` is deliberately absent: it is the
// reader's scratch index, which SQLite rewrites the moment it opens the copy, so
// hashing it would make "the copy is unchanged" false.
const sidecarSuffixes = ["-wal", "-journal"] as const;

async function optionalBytes(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * One digest over the copy and every sidecar that carries data, so the same
 * `sha256` cannot describe two different databases. Each file contributes its
 * suffix, its length and its bytes in a fixed order (`""` is the database file
 * itself), and the suffixes that were present are returned with it.
 */
async function hashCopy(
  file: string,
  main: Buffer,
): Promise<{ sha256: string; sidecars: string[] }> {
  const digest = createHash("sha256");
  const add = (suffix: string, bytes: Buffer) => {
    digest.update(`${suffix}\0${bytes.length}\0`, "utf8");
    digest.update(bytes);
  };
  add("", main);
  const sidecars: string[] = [];
  for (const suffix of sidecarSuffixes) {
    const bytes = await optionalBytes(`${file}${suffix}`);
    if (!bytes) continue;
    sidecars.push(suffix);
    add(suffix, bytes);
  }
  return { sha256: digest.digest("hex"), sidecars };
}

/**
 * Reads the copy without ever writing to it: the bytes (and those of any
 * data-bearing sidecar) are hashed first, then the file is opened read-only and
 * closed again. A missing, unreadable or non-SQLite file becomes one sanitized
 * `LegacyDatabaseError` naming only the requested path; it never surfaces a
 * driver message.
 */
export async function readLegacyDatabase(
  file: string,
): Promise<LegacySnapshot> {
  const unreadable = () =>
    new LegacyDatabaseError(
      `the legacy database could not be read: ${file}. Check the path and that the file is a readable SQLite copy.`,
    );

  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    throw unreadable();
  }

  let db: DatabaseSync | undefined;
  try {
    const { sha256, sidecars } = await hashCopy(file, bytes);
    db = new DatabaseSync(file, { readOnly: true });
    return { sha256, sidecars, ...read(db) };
  } catch (error) {
    if (error instanceof LegacyDatabaseError) throw error;
    throw unreadable();
  } finally {
    db?.close();
  }
}

/**
 * The copy to read: `LEGACY_SQLITE_PATH`, else the old `DATABASE_PATH`, else the
 * same `<DATA_DIR>/database/database.sqlite` the old app used. Both migration
 * commands resolve the path here, so the preflight and the import can never
 * disagree about which file "the copy" is.
 */
export function legacyDatabasePath(
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    env.LEGACY_SQLITE_PATH?.trim() ||
    env.DATABASE_PATH?.trim() ||
    `${dataDirectory(env)}/database/database.sqlite`
  );
}
