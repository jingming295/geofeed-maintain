import type { PoolClient } from "pg";

/**
 * A dataset a run seeds, as explicit counts. Nothing here is derived from the
 * machine at run time: the profile is the only place a size can come from, and
 * the report cites exactly the numbers it ran at.
 *
 * `upper` is the largest seed this class of machine can hold in minutes, not the
 * documented design limit (≈1000 users × 20 ASN × 5000 prefixes ≈ 1 亿条). The
 * report keeps the two apart: everything above the seeded size is "not
 * measured", never "reached".
 */
export type LoadProfile = {
  name: string;
  /** Accounts whose records the read endpoints are measured against. */
  users: number;
  asnsPerUser: number;
  prefixesPerRecord: number;
  /**
   * Prefixes per generation record that carry a country, i.e. that produce a
   * feed line. Only the generation account is annotated: annotating every
   * record's prefixes would make the job section measure the stub upstream
   * instead of the queue, the source read and the commit. The read paths are
   * unaffected — their pages walk rows whether or not a country is set.
   */
  annotatedPrefixesPerJobRecord: number;
};

/**
 * One generation per record, twenty records: the concurrency NFR1 names. It is
 * fixed here rather than in the profile because it is a requirement, not a
 * dataset size — a run with nineteen clicks would not answer the question.
 */
export const generationRecords = 20;

/** The two named profiles, as explicit counts. */
export const loadProfiles: Record<string, LoadProfile> = {
  typical: {
    name: "typical",
    users: 20,
    asnsPerUser: 10,
    prefixesPerRecord: 200,
    annotatedPrefixesPerJobRecord: 40,
  },
  upper: {
    name: "upper",
    users: 100,
    asnsPerUser: 20,
    prefixesPerRecord: 500,
    annotatedPrefixesPerJobRecord: 100,
  },
};

/**
 * Each record's prefixes are drawn from the 512 /24s of RFC 2544's
 * benchmarking range (one /15, both halves) — which is what keeps the unique
 * key `(user_asn_id, canonical_cidr)` satisfied without a per-row check. A
 * profile that asks for more than the range holds is refused instead of
 * silently inserting fewer rows than it claims.
 */
export const prefixesPerRecordLimit = 512;

export function namedProfile(name: string): LoadProfile | undefined {
  return loadProfiles[name];
}

/** A fixed description of what is wrong with a profile, or `null`. */
export function validateProfile(profile: LoadProfile): string | null {
  if (!/^[a-z][a-z0-9]*$/.test(profile.name))
    return "A load profile name must be lowercase letters and digits.";
  for (const [field, value] of [
    ["users", profile.users],
    ["asnsPerUser", profile.asnsPerUser],
    ["prefixesPerRecord", profile.prefixesPerRecord],
    ["annotatedPrefixesPerJobRecord", profile.annotatedPrefixesPerJobRecord],
  ] as const) {
    if (!Number.isInteger(value) || value < 1)
      return `The load profile's ${field} must be a positive integer.`;
  }
  if (
    profile.prefixesPerRecord > prefixesPerRecordLimit ||
    profile.annotatedPrefixesPerJobRecord > prefixesPerRecordLimit
  )
    return `A load profile can seed at most ${prefixesPerRecordLimit} prefixes per record.`;
  return null;
}

export type SeededDataset = {
  /** Every account the seeder created, the administrator and the job account included. */
  users: number;
  loadUsers: number;
  asns: number;
  prefixes: number;
  annotatedPrefixes: number;
  admin: { userId: string };
  /** The account and record the paginated reads page through. */
  readAccount: { userId: string; asnId: string; records: number };
  /** The one account whose records receive the twenty generations. */
  generation: { userId: string; records: { id: string; asNumber: number }[] };
};

/**
 * The benchmarking /24s of RFC 2544's range (see `cidrFor` below for how the
 * address is assembled), one distinct /24 per `g`, so 512 rows per record at
 * most. A /24 keeps the generated feed small — `split24` leaves it as it is
 * instead of expanding it — but it is not free: `expand()` asks the upstream
 * about every source row, so one generation makes one stub request per
 * annotated prefix and the job section measures the queue, those requests,
 * the source read, the file write and the commit.
 */
const cidrFor = (column: string): string =>
  `('198.' || (18 + ((${column} / 256) % 2))::text || '.' || (${column} % 256)::text || '.0/24')::cidr`;

/**
 * Seeds the profile into the connection's current schema, in batches
 * (`generate_series`/`unnest` are already how the app writes tens of thousands
 * of rows) and returns what the tables actually hold afterwards, never what the
 * profile asked for. Batch size is rows per statement, not rows per record, so a
 * wide profile does not produce one statement per record.
 */
export async function seedProfile(
  client: PoolClient,
  profile: LoadProfile,
): Promise<SeededDataset> {
  const label = profile.name;
  const emailPattern = `^load-${label}-[0-9]+@loadtest[.]example$`;

  // The one published dictionary row an annotation needs.
  await client.query(
    "INSERT INTO countries (code, name) VALUES ('US','United States') ON CONFLICT (code) DO NOTHING",
  );
  // Every account is created in one statement: the profile's users, one
  // platform administrator for the directory read, and the account whose
  // records receive the generations.
  await client.query(
    `INSERT INTO users (email,password_hash,credential_scheme,status,role,email_verified_at,verification_source)
     SELECT 'load-' || $1::text || '-' || i::text || '@loadtest.example',
            'load-test-only','argon2id','active','user',now(),'email'
       FROM generate_series(1,$2::int) AS i
     UNION ALL
     SELECT 'load-' || $1::text || '-admin@loadtest.example',
            'load-test-only','argon2id','active','platform_admin',now(),'email'
     UNION ALL
     SELECT 'load-' || $1::text || '-generation@loadtest.example',
            'load-test-only','argon2id','active','user',now(),'email'`,
    [label, profile.users],
  );
  const accounts = (
    await client.query<{ id: string; email: string }>(
      "SELECT id, email FROM users ORDER BY email",
    )
  ).rows;
  const admin = accounts.find((account) =>
    account.email.endsWith("-admin@loadtest.example"),
  );
  const generation = accounts.find((account) =>
    account.email.endsWith("-generation@loadtest.example"),
  );
  if (!admin || !generation)
    throw new Error("The load seed could not resolve its own accounts.");
  const loadUsers = accounts.filter((account) =>
    new RegExp(`^load-${label}-[0-9]+[@]loadtest[.]example$`).test(
      account.email,
    ),
  );

  // ASN records: one statement per table, in batches by row count below.
  await client.query(
    `INSERT INTO user_asns (user_id, as_number)
     SELECT u.id, (64512 + u.n::int * $2::int + g)::bigint
       FROM (SELECT id, row_number() OVER (ORDER BY email) - 1 AS n
               FROM users WHERE role = 'user' AND email ~ $1) u
       CROSS JOIN generate_series(0, $2::int - 1) AS g`,
    [emailPattern, profile.asnsPerUser],
  );
  await client.query(
    `INSERT INTO user_asns (user_id, as_number)
     SELECT $1, (64512 + g)::bigint
       FROM generate_series(0, $2::int - 1) AS g`,
    [generation.id, generationRecords],
  );

  // The read accounts carry unannotated rows: a page walks them either way.
  await insertPrefixes(client, {
    owner: { operator: "<>", userId: generation.id },
    perRecord: profile.prefixesPerRecord,
    countryCode: null,
  });
  // The generation account carries the annotated ones the feed is built from.
  await insertPrefixes(client, {
    owner: { operator: "=", userId: generation.id },
    perRecord: profile.annotatedPrefixesPerJobRecord,
    countryCode: "US",
  });

  const readUserId = loadUsers[0]?.id;
  const readAsn = (
    await client.query<{ id: string }>(
      "SELECT id FROM user_asns WHERE user_id = $1 ORDER BY as_number, id LIMIT 1",
      [readUserId],
    )
  ).rows[0];
  const records = (
    await client.query<{ id: string; as_number: string }>(
      "SELECT id, as_number::text AS as_number FROM user_asns WHERE user_id = $1 ORDER BY as_number, id",
      [generation.id],
    )
  ).rows;
  if (!readUserId || !readAsn || records.length !== generationRecords)
    throw new Error("The load seed did not create the records it reports.");

  const counts = (
    await client.query<{
      users: number;
      asns: number;
      prefixes: number;
      annotated: number;
    }>(
      `SELECT (SELECT count(*) FROM users)::int AS users,
              (SELECT count(*) FROM user_asns)::int AS asns,
              (SELECT count(*) FROM prefixes)::int AS prefixes,
              (SELECT count(*) FROM prefixes WHERE country_code IS NOT NULL)::int AS annotated`,
    )
  ).rows[0];

  return {
    users: counts.users,
    loadUsers: loadUsers.length,
    asns: counts.asns,
    prefixes: counts.prefixes,
    annotatedPrefixes: counts.annotated,
    admin: { userId: admin.id },
    readAccount: {
      userId: readUserId,
      asnId: readAsn.id,
      records: profile.asnsPerUser,
    },
    generation: {
      userId: generation.id,
      records: records.map((record) => ({
        id: record.id,
        asNumber: Number(record.as_number),
      })),
    },
  };
}

const seedRowsPerStatement = 20_000;

/**
 * One `INSERT … SELECT … CROSS JOIN generate_series` per batch. Each statement
 * stays under the pool's statement timeout and inserts whole records at a time,
 * so a broken run leaves either a whole batch of records or none of it.
 */
async function insertPrefixes(
  client: PoolClient,
  spec: {
    owner: { operator: "=" | "<>"; userId: string };
    perRecord: number;
    countryCode: string | null;
  },
): Promise<void> {
  const recordCount = Number(
    (
      await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM user_asns WHERE user_id ${spec.owner.operator} $1`,
        [spec.owner.userId],
      )
    ).rows[0].n,
  );
  const step = Math.max(1, Math.floor(seedRowsPerStatement / recordCount));
  for (let start = 0; start < spec.perRecord; start += step) {
    const end = Math.min(start + step, spec.perRecord) - 1;
    await client.query(
      `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at, country_code)
       SELECT a.user_id, a.id, ${cidrFor("g")}, true, now(), $4::text
         FROM (SELECT id, user_id FROM user_asns WHERE user_id ${spec.owner.operator} $1) a
         CROSS JOIN generate_series($2::int, $3::int) AS g`,
      [spec.owner.userId, start, end, spec.countryCode],
    );
  }
}
