import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { privacy } from "../../src/content/privacy.en";
import { siteFacts } from "../../src/content/site-facts";
import { terms } from "../../src/content/terms.en";
import { defaultGraceSeconds } from "../../src/infra/backup/collect";
import { defaultBackupKeep } from "../../src/infra/backup/prune";
import * as schema from "../../src/infra/db/schema";
import { stripOrderCookie } from "../../src/lib/client/strip";
import { THEME_KEY } from "../../src/lib/client/theme";
import { defaultSessionLifetimes } from "../../src/modules/identity/application/service";
import { feedHistoryLimit } from "../../src/modules/publication/domain/feed";

/*
 * Epic 11, tickets 4 and 5: the privacy notice stays true. `stored` below says
 * of every column of the database which words of the English notice tell it, or
 * why it is nothing to tell. So this fails, and says where, when
 *   - a column is added that nobody has decided about,
 *   - the notice no longer has the words a column needs,
 *   - the notice tells of something the site does not keep,
 *   - the site writes to the browser at one place more or fewer,
 *   - our address moves away from Gmail, or to it, and the notice does not,
 *   - a period changes in the code and not in the notice, or in the terms, or
 *   - the server no longer does every day what the notice says it does.
 * What to do then is in docs/public-pages.md "数据库加了一列". That the other
 * languages say the same, part by part, is `public-pages.test.ts`. What the
 * notice says of the companies is not read here: it stands in the facts, and no
 * test can tell whether it is true.
 */

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8");

/* ---- the notice, item by item, row by row, paragraph by paragraph ---- */

type Place = { section: string; name?: string; text: string };
const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x27|quot|lt|gt|amp);/g, (_, name: string) =>
      name === "amp"
        ? "&"
        : { "#x27": "'", quot: '"', lt: "<", gt: ">" }[name]!,
    );
const given = { Fact: () => React.createElement("i"), privacy: "" };
const notice: Place[] = privacy(given).sections.flatMap(
  ({ id: section, body }) => {
    const html = renderToStaticMarkup(body);
    const places = [
      ...html.matchAll(
        /<(?:li|p)\b[^>]*>([\s\S]*?)<\/(?:li|p)>|<dt\b[^>]*>([\s\S]*?)<\/dt><dd\b[^>]*>([\s\S]*?)<\/dd>/g,
      ),
    ].map(([, alone, name, text]) =>
      name === undefined
        ? { section, text: plain(alone) }
        : { section, name: plain(name), text: plain(text) },
    );
    // No word of the section stands anywhere else.
    assert.equal(
      places.map(({ name = "", text }) => name + text).join(""),
      plain(html),
      section,
    );
    return places;
  },
);
const label = ({ section, name, text }: Place) =>
  `${section}: ${name ?? `${text.slice(0, 60)}…`}`;

/** Where the notice says something: words from one place, or a row's name. */
type Said =
  { section: string; words: string } | { section: string; row: string };
const says = (section: string, words: string): Said => ({ section, words });
const what = (words: string) => says("what", words);
const kept = (row: string): Said => ({ section: "keep", row });
const cookie = (row: string): Said => ({ section: "cookie", row });
/** The one place that says it, or what is wrong. */
function find(said: Said): Place | string {
  const found = notice.filter(
    (place) =>
      place.section === said.section &&
      ("row" in said
        ? place.name === said.row
        : `${place.name ?? ""} ${place.text}`.includes(said.words)),
  );
  return found.length === 1
    ? found[0]
    : `${said.section}: “${"row" in said ? said.row : said.words}” is there ${found.length} times`;
}

/* ---- what the site stores ---- */

/** Why the notice says nothing about a column. */
type Unsaid = { because: string };
const own: Unsaid = {
  because: "a number the site gives itself; it tells nobody anything",
};
const queue: Unsaid = {
  because:
    "how a queue works: who is at it, until when, asked for once or twice",
};
const nobody: Unsaid = { because: "about the site, not about a person" };
const admin: Unsaid = {
  because: "only which administrator did it; nobody else can",
};

/** Columns, by a space, and what tells them. */
type Told = [names: string, ...by: Said[]] | [names: string, by: Unsaid];
const quotes = ([, ...by]: Told): Said[] =>
  by.flatMap((each) => ("because" in each ? [] : [each]));
type Stored = {
  /** The rows of "How long it's kept" that say how long a row stays here. */
  kept: string[];
  columns: Told[];
};
const account = "Your account, networks and locations";
const secondStep = "Your password and second step";
const unverified = "An account with an unverified email address";
const removed = "An account deleted by an administrator";
const takenDown =
  "An AS number whose file an administrator took down, or that an administrator deleted";
const emails = "Emails the site sends you";
const publishing = "Publishing records";
const attempts = "Hashes used to count attempts";
const log = "Log of what was done";
const answers = "Answers from RIPEstat";
const times = what("with the time for each");
const stored: Record<string, Stored> = {
  users: {
    kept: [account, secondStep, "A suspended account", unverified, removed],
    columns: [
      ["email", what("Your email address")],
      ["created_at", what("when you signed up")],
      ["email_verified_at verification_source", what("when you verified it")],
      ["status updated_at deleted_at", what("active, suspended or deleted")],
      ["role", what("whether it is an administrator account")],
      [
        "password_hash credential_scheme",
        what("Your password, stored only as a hash"),
      ],
      ["id auth_version", own],
    ],
  },
  sessions: {
    kept: ["Sign-ins"],
    columns: [
      ["created_at", what("Each sign-in: when it began")],
      ["expires_at revoked_at", what("when it ends")],
      [
        "purpose password_verified_at mfa_verified_at recovery_verified_at",
        what("how it was confirmed"),
      ],
      ["device_label", what("the browser and system used")],
      ["token_digest", says("safe", "the cookies that keep you signed in")],
      ["id user_id auth_version", own],
    ],
  },
  // One question to a device or an authenticator app, asked at a sign-in or
  // before a change to the account.
  mfa_challenges: {
    kept: ["Sign-ins"],
    columns: [
      [
        "factor_kind purpose created_at expires_at consumed_at",
        what("how it was confirmed"),
      ],
      [
        "webauthn_challenge token_digest rp_id origin",
        { because: "a random number used once, and the site's own address" },
      ],
      ["id user_id session_id credential_id auth_version", own],
    ],
  },
  mfa_accounts: {
    kept: [secondStep],
    columns: [
      ["enabled", what("What your second step needs")],
      ["id user_id recovery_set_version", own],
    ],
  },
  mfa_credentials: {
    kept: [secondStep],
    columns: [
      [
        "key_id ciphertext",
        what("With an authenticator app, we store the encrypted secret"),
      ],
      ["last_verified_time_step", what("when a code was last used")],
      ["enabled created_at updated_at", what("What your second step needs")],
      ["id user_id recovery_set_version", own],
    ],
  },
  passkey_credentials: {
    kept: [secondStep],
    columns: [
      ["id public_key", what("With a passkey, we store its ID, public key")],
      ["counter", what("a counter of its uses")],
      ["backup_eligible backed_up", what("whether it is or can be backed up")],
      ["created_at updated_at", what("What your second step needs")],
      ["user_id account_id", own],
    ],
  },
  mfa_recovery_codes: {
    kept: [secondStep],
    columns: [
      [
        "code_digest created_at",
        what("Recovery codes are kept only as hashes"),
      ],
      ["consumed_at", what("when each was used")],
      ["id user_id credential_id set_version", own],
    ],
  },
  identity_tokens: {
    kept: [emails],
    columns: [
      [
        "purpose created_at expires_at consumed_at",
        what("Emails the site sends you: what each was for, when"),
      ],
      ["token_digest", what("only hashes of the links inside it remain")],
      ["id user_id auth_version", own],
    ],
  },
  mail_outbox: {
    kept: [emails],
    columns: [
      [
        "key_id ciphertext",
        what("The text is kept encrypted only while the email waits to go out"),
        says("safe", "emails still waiting to go out are encrypted"),
      ],
      [
        "created_at available_at expires_at finished_at",
        what("Emails the site sends you: what each was for, when"),
      ],
      ["state attempts failure_code", what("whether it went out")],
      ["id token_id", own],
      ["fence lease_until", queue],
    ],
  },
  identity_rate_counters: {
    kept: [attempts],
    columns: [
      [
        "bucket",
        what(
          "under hashes worked out from the IP address, the email address typed in, the account or the sign-in",
        ),
      ],
      ["attempts expires_at", what("the site counts attempts")],
    ],
  },
  identity_audit_events: {
    kept: [log],
    columns: [
      [
        "action created_at",
        what("A log of what was done in your account and when"),
      ],
      ["actor_user_id target_user_id", what("by you or by an administrator")],
      [
        "metadata",
        what("the log keeps both the old and the new one"),
        what("the reason and how they checked that it was you"),
      ],
      ["id", own],
    ],
  },
  user_asns: {
    kept: [account, takenDown],
    columns: [
      ["as_number", what("The AS numbers you enter")],
      ["created_at updated_at", times],
      ["public_id", says("see", "The files you publish")],
      ["status deleted_at moderation_block", kept(takenDown)],
      ["id user_id revision input_revision", own],
    ],
  },
  prefixes: {
    kept: [account],
    columns: [
      ["canonical_cidr", what("their address blocks")],
      [
        "route_active last_seen_at",
        says(
          "from",
          "the address blocks announced by the AS numbers you enter",
        ),
        says("keep", "An address block stays with its AS number"),
      ],
      [
        "country_code subdivision_code city_id zipcode_id",
        what("the locations you give them"),
      ],
      ["created_at updated_at", times],
      ["id user_id user_asn_id subdivision_key city_key", own],
    ],
  },
  // An answer without any network waits here until its owner confirms it.
  prefix_sync_candidates: {
    kept: [account],
    columns: [
      ["affected_prefix_ids state", what("their address blocks")],
      ["created_at expires_at finished_at", times],
      ["id user_asn_id record_revision input_digest", own],
    ],
  },
  cities: {
    kept: [account],
    columns: [
      [
        "name country_code subdivision_code",
        what("the cities and postal codes you add"),
      ],
      ["created_at updated_at", times],
      ["id user_id subdivision_key", own],
    ],
  },
  zipcodes: {
    kept: [account],
    columns: [
      [
        "code country_code subdivision_code city_id",
        what("the cities and postal codes you add"),
      ],
      ["created_at updated_at", times],
      ["id user_id subdivision_key city_key", own],
    ],
  },
  feed_versions: {
    kept: ["Published files"],
    columns: [
      ["state content_sha256 line_count", what("the files you publish")],
      [
        "version byte_size",
        says("keep", "The version number, time and size of each published"),
      ],
      ["created_at deleting_at", times],
      ["id user_asn_id input_revision", own],
    ],
  },
  feed_pointers: {
    kept: ["Published files"],
    columns: [
      ["version_id updated_at", says("keep", "The current file")],
      ["user_asn_id", own],
    ],
  },
  feed_jobs: {
    kept: [publishing],
    columns: [
      [
        "requested_by received_at started_at finished_at state failure_code version_id",
        what("Each time you publish, we also record whether it worked"),
      ],
      ["deadline_at attempts lease_until idempotency_key", queue],
      [
        "id user_asn_id requester_auth_version owner_auth_version record_revision",
        own,
      ],
    ],
  },
  retired_as_numbers: {
    kept: [log],
    columns: [
      [
        "as_number retired_at retired_by_user_id",
        says(
          "keep",
          "If you delete an AS number, that number and what was done with it stay",
        ),
      ],
    ],
  },
  prefix_overviews: {
    kept: [answers],
    columns: [["prefix origin_asn related_prefixes fetched_at", kept(answers)]],
  },
  // Both only for an account that was moved here from the old site.
  legacy_feed_aliases: {
    kept: [account],
    columns: [
      ["as_number user_asn_id created_at", what("The AS numbers you enter")],
      ["run_id", own],
    ],
  },
  legacy_id_map: {
    kept: [],
    columns: [
      ["legacy_table legacy_id user_id target_id run_id created_at", own],
    ],
  },
  location_dictionary_syncs: {
    kept: [],
    columns: [
      ["bumped_record_ids", own],
      ["synced_by synced_at", admin],
      [
        "id version countries_added countries_renamed subdivisions_added countries_retired countries_restored subdivisions_retired subdivisions_restored countries_retired_codes countries_restored_codes subdivisions_retired_codes subdivisions_restored_codes",
        nobody,
      ],
    ],
  },
  email_settings: {
    kept: [],
    columns: [
      ["changed_by changed_at", admin],
      [
        "key host port mode username password_key_id password_ciphertext from_address",
        nobody,
      ],
    ],
  },
  public_pages_settings: { kept: [], columns: [["key enabled", nobody]] },
  countries: { kept: [], columns: [["code name retired_at", nobody]] },
  subdivisions: {
    kept: [],
    columns: [["country_code code name retired_at", nobody]],
  },
  bootstrap_state: { kept: [], columns: [["name completed_at", nobody]] },
  migration_runs: {
    kept: [],
    columns: [["id source_sha256 state counts started_at finished_at", nobody]],
  },
  backup_barrier: {
    kept: [],
    columns: [["key holder acquired_at expires_at", nobody]],
  },
  // What is in a backup is told under "Backups"; this counts and measures them.
  backup_runs: {
    kept: [],
    columns: [
      [
        "id state failure_code barrier_acquired_at barrier_expires_at started_at finished_at directory dump_sha256 dump_bytes manifest_digest version_count file_count total_bytes",
        nobody,
      ],
    ],
  },
};

/** What the site or its operator keeps outside the database, and who tells it. */
const elsewhere: Record<string, Said[]> = {
  "the operator's mailbox": [
    what("Emails between you and us, whoever writes first"),
    kept("Emails between you and us"),
  ],
  "the published files on the server's disk": [kept("Published files")],
  "the server's own logs": [
    what("the server’s own logs may note"),
    kept("The server’s own logs"),
  ],
  "the service in front of the site": [
    what(
      "What the service in front of the site logs and counts when someone visits",
    ),
    kept("Logs of the service in front of the site"),
  ],
  "the daily backups": [kept("Backups")],
};

/** What one file leaves there, and at how many places if not at one. */
type Left = { key: string; said: Said; places?: number };
/** What stays in the browser, by the file that leaves it there. */
const inBrowser: Record<string, Left> = {
  "src/server/identity/http.ts": session(),
  "src/server/identity/mfa-http.ts": { ...session(), places: 2 },
  "src/server/identity/password-http.ts": session(),
  "src/components/app/strip-order.tsx": {
    key: stripOrderCookie,
    said: cookie("ledger-strip-order"),
  },
  "src/lib/client/theme.ts": {
    key: THEME_KEY,
    said: says("cookie", "the light or dark look you chose"),
  },
  "src/components/app-shell.tsx": {
    key: setIn("src/components/app-shell.tsx", /SIDEBAR_KEY = "([^"]+)"/g),
    said: says("cookie", "whether the sidebar is folded"),
  },
  "src/components/app/operator-log-fresh.tsx": {
    key: setIn(
      "src/components/app/operator-log-fresh.tsx",
      /seenKey = "([^"]+)"/g,
    ),
    said: says("cookie", "the newest entry you have seen in the log"),
  },
};
function session() {
  return {
    key: setIn(
      "src/server/identity/config.ts",
      /sessionCookieName: "([^"]+)"/g,
    ),
    said: cookie("geofeed_pg_session"),
  };
}

/** What a file sets there: one value, at however many places. */
function setIn(file: string, where: RegExp): string {
  const found = new Set([...read(file).matchAll(where)].map(([, it]) => it));
  assert.equal(found.size, 1, `${file} no longer sets ${where}`);
  return [...found][0];
}

/* ---- the checks ---- */

test("every column of the database is told by the privacy notice, or has a reason not to be", () => {
  const there = Object.values(schema)
    .filter((each) => is(each, PgTable))
    .flatMap((table) => {
      const { name, columns } = getTableConfig(table);
      return columns.map((column) => `${name}.${column.name}`);
    });
  assert.ok(there.length > 200);
  const listed = Object.entries(stored).flatMap(([table, { columns }]) =>
    columns.flatMap(([names]) =>
      names.split(" ").map((name) => `${table}.${name}`),
    ),
  );
  assert.deepEqual(
    there.filter((column) => !listed.includes(column)),
    [],
    "What does the privacy notice say about these? Add them to `stored`, with its words or with the reason why not",
  );
  assert.deepEqual(
    listed.filter(
      (column, i) => !there.includes(column) || listed.indexOf(column) !== i,
    ),
    [],
    "These are listed twice, or are no longer in the database",
  );
});

test("whatever the notice has to say, it still says, and how long each thing stays", () => {
  const wrong = [
    ...Object.entries(stored).flatMap(([table, { kept: rows, columns }]) => [
      ...rows.map((row) => [table, kept(row)] as const),
      ...columns.flatMap((told) =>
        quotes(told).map((by) => [`${table}.${told[0]}`, by] as const),
      ),
    ]),
    ...Object.entries(elsewhere).flatMap(([place, said]) =>
      said.map((each) => [place, each] as const),
    ),
    ...Object.entries(inBrowser).map(
      ([file, { said }]) => [file, said] as const,
    ),
  ].flatMap(([whose, said]) => {
    const found = find(said);
    return typeof found === "string" ? [`${whose} → ${found}`] : [];
  });
  assert.deepEqual(wrong, []);
  // Whatever is told has an end, or a sentence that says it has none.
  for (const [table, { kept: rows, columns }] of Object.entries(stored))
    assert.equal(rows.length > 0, columns.flatMap(quotes).length > 0, table);
});

test("the notice tells of nothing the site does not keep", () => {
  const behind = new Set(
    [
      ...Object.values(stored).flatMap(({ kept: rows, columns }) => [
        ...rows.map(kept),
        ...columns.flatMap(quotes),
      ]),
      ...Object.values(elsewhere).flat(),
      ...Object.values(inBrowser).map(({ said }) => said),
    ].map(find),
  );
  assert.deepEqual(
    notice
      .filter(
        (place) =>
          ["what", "keep", "cookie"].includes(place.section) &&
          !behind.has(place),
      )
      .map(label),
    [],
    "Nothing in `stored`, `elsewhere` or `inBrowser` stands behind these",
  );
});

test("the site leaves in a browser what the notice says, and nothing else", () => {
  const walk = (dir: string): string[] =>
    readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(`${dir}/${entry.name}`)
        : [relative(".", `${dir}/${entry.name}`)],
    );
  const source = walk("src").filter((file) => /\.tsx?$/.test(file));
  /** The files a pattern is in, and at how many places. */
  const places = (pattern: RegExp) =>
    Object.fromEntries(
      source.flatMap((file) => {
        const count = [...read(file).matchAll(pattern)].length;
        return count ? [[file, count]] : [];
      }),
    );
  assert.deepEqual(
    places(
      /Storage\.setItem\(|Storage\[|document\.cookie\s*=|cookieStore\.set|["']Set-Cookie["']|cookies(\(\)\))?\.set\(|indexedDB\.|caches\.open|serviceWorker\.register/gi,
    ),
    Object.fromEntries(
      Object.entries(inBrowser).map(([file, { places = 1 }]) => [file, places]),
    ),
  );
  // `(await cookies()).get(…)` and nothing else: given a name, what `cookies()`
  // hands out could set a cookie that the pattern above does not see.
  assert.deepEqual(places(/\bcookies\(\)(?!\)\s*\.get\()/g), {});
  // Its cookies are told by their names, and no other cookie is.
  const cookies = [
    ...new Set(
      Object.values(inBrowser).flatMap(({ key, said }) =>
        "row" in said ? [key] : [],
      ),
    ),
  ];
  assert.deepEqual(
    notice.flatMap(({ section, name }) =>
      section === "cookie" && name ? [name] : [],
    ),
    cookies,
  );
});

test("the notice tells of Google for as long as our address is a Gmail address", () => {
  assert.equal(
    notice.some(({ section, name }) => section === "see" && name === "Google"),
    /@gmail\.com$/i.test(siteFacts().email),
    "The address in src/content/site-facts.ts and the row Google of the privacy notice go together",
  );
});

test("every number in the notice and in the terms is the one the code keeps to", () => {
  const day = 24 * 60 * 60;
  const product = (sum: string) =>
    sum.split("*").reduce((total, each) => total * Number(each), 1);
  const outbox = "src/infra/mail/outbox.ts";
  /** After how many days the sweep takes a finished row. */
  const swept = (table: string) =>
    Number(
      setIn(
        outbox,
        new RegExp(
          `(?<=DELETE FROM ${table} [^\`]*)- interval '(\\d+) days'`,
          "g",
        ),
      ),
    );

  const signIn = defaultSessionLifetimes.fullSeconds / day;
  const cleanUp =
    Number(
      setIn("src/infra/db/account-cleanup.ts", /interval '(\d+) hours'/g),
    ) / 24;
  const link = Number(
    setIn(
      "src/infra/db/identity-tokens.ts",
      /purpose === "reset_password" \? "\d+ minutes" : "(\d+) hours"/g,
    ),
  );
  // The clean-up runs every hour, so "within a day" is true of what it does.
  assert.ok(
    product(
      setIn("src/infra/db/account-cleanup.ts", /everyMs = ([\d* ]+);/g),
    ) <=
      day * 1000,
  );
  // Files go once a day, as the next test has it, and only an hour after they
  // were put out of service.
  const file = Math.ceil((day + defaultGraceSeconds) / day);
  assert.equal(swept("sessions"), swept("mfa_challenges"));
  assert.equal(swept("mail_outbox"), swept("identity_tokens"));

  const characters = Number(
    setIn(
      "src/server/identity/password-http.ts",
      /sourceHash = [\s\S]*?\.slice\(0, (\d+)\)/g,
    ),
  );

  const expected: [Said, number[]][] = [
    [what("the server’s own logs may note"), [characters]],
    // The weeks until a line is gone are the server's rule, not the code's: it
    // begins a new file every week, and keeps 4 old ones of the site's log and 10
    // of the database's.
    [kept("The server’s own logs"), [characters, 5, 11]],
    [kept(unverified), [cleanUp, link]],
    [kept(removed), [cleanUp]],
    [says("ask", "Your account is suspended"), [cleanUp]],
    [kept("Published files"), [feedHistoryLimit - 1, file]],
    [kept("Sign-ins"), [signIn, swept("sessions")]],
    [cookie("geofeed_pg_session"), [signIn]],
    // The last of them is done with when its link ends.
    [kept(emails), [swept("identity_tokens") + link / 24]],
    [kept(publishing), [swept("feed_jobs")]],
    [
      kept(attempts),
      [
        Number(
          setIn("src/infra/db/rate-limit.ts", /interval '(\d+) minutes'/g),
        ),
      ],
    ],
    [kept("Backups"), [defaultBackupKeep]],
    [
      cookie("ledger-strip-order"),
      [
        product(
          setIn("src/components/app/strip-order.tsx", /ONE_YEAR = ([\d* ]+);/g),
        ) /
          (365 * day),
      ],
    ],
    // Kept by hand, by whoever answers the mail; and the law's, not the code's.
    [says("ask", "You will get an answer within"), [21]],
    [says("age", "This site is only for"), [18]],
  ];
  const numbers = new Map(
    expected.map(([said, each]) => [find(said), new Set(each)]),
  );
  const numbersIn = (text: string) =>
    [...text.matchAll(/\b\d+\b/g)].map(([each]) => +each);
  for (const place of notice)
    assert.deepEqual(
      new Set(numbersIn(place.text)),
      numbers.get(place) ?? new Set(),
      label(place),
    );
  assert.deepEqual(
    terms(given).sections.flatMap(({ id, body }) =>
      numbersIn(plain(renderToStaticMarkup(body))).map((each) => [id, each]),
    ),
    [
      ["who", 18],
      ["stop", cleanUp],
    ],
  );
});

// How often the server does something is in its timers and not in the code. They
// are this site's own: copies are kept beside the code but not in git, so a clone
// from GitHub has none and leaves this test out.
const timers = "deploy/server";
test(
  "the server clears old files away and makes a backup every day, as the notice has it",
  { skip: !existsSync(join(root, timers)) && `there is no ${timers}/ here` },
  () => {
    for (const timer of ["geofeed-feed-gc", "geofeed-backup"])
      assert.equal(
        setIn(`${timers}/${timer}.timer`, /^OnCalendar=(\S+) /gm),
        "*-*-*",
        `${timer} no longer runs every day, so “Published files” or “Backups” in the notice is not true`,
      );
  },
);
