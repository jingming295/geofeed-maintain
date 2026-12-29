import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { factIn } from "../../src/components/public/fact";
import { privacy } from "../../src/content/privacy.en";
import { privacy as malayPrivacy } from "../../src/content/privacy.ms";
import { privacy as chinesePrivacy } from "../../src/content/privacy.zh";
import type { LanguageOf } from "../../src/content/public-pages";
import { siteFacts } from "../../src/content/site-facts";
import { terms } from "../../src/content/terms.en";
import type { LegalWords } from "../../src/content/words";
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
 * languages say the same, part by part, is `public-pages.test.ts`. Company names
 * and third-party retention numbers live in `siteFacts()` (no test can verify
 * them against vendor settings), while cross-section structural disclosures,
 * suppression recovery guidance, `#see` links, and visit-counting consistency
 * are checked across all three languages below.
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
    says(
      "from",
      "What the service in front of the site logs and counts comes from your browser too",
    ),
    says("for", "The service in front of the site delivers its pages"),
    kept("Logs and visit counts of the service in front of the site"),
    says(
      "cookie",
      "The service in front of the site may set a cookie of its own",
    ),
  ],
  "the company that sends our email": [
    what("What the company that sends our email logs about emails to you"),
    says(
      "from",
      "From the company that sends our email, your email provider and your email app",
    ),
    says(
      "for",
      "The company that sends our email delivers the site’s messages",
    ),
    kept("Records of the company that sends our email"),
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

type PrivacyLanguage = LanguageOf<"privacy">;
const privacyByLanguage: Record<PrivacyLanguage, LegalWords> = {
  en: privacy,
  zh: chinesePrivacy,
  ms: malayPrivacy,
};
const compact = (text: string) => text.replace(/\s+/g, " ").trim();
const spacedPlain = (html: string) =>
  compact(
    plain(
      html.replace(/<\/(?:p|li|dt|dd|div|ul|ol|dl|section)\b[^>]*>/gi, "$& "),
    ),
  );
const renderPrivacyText = (
  language: PrivacyLanguage,
  facts = siteFacts(),
  words: LegalWords = privacyByLanguage[language],
) => {
  const article = words({
    Fact: factIn(facts, language),
    privacy: "",
  });
  return {
    lead: compact(article.lead),
    sections: Object.fromEntries(
      article.sections.map(({ id, heading, body }) => [
        id,
        compact(`${heading} ${spacedPlain(renderToStaticMarkup(body))}`),
      ]),
    ),
  };
};

const proxyDisclosures: Record<
  PrivacyLanguage,
  Record<"what" | "from" | "for" | "see" | "keep" | "cookie", RegExp[]>
> = {
  en: {
    what: [/service in front of the site logs and counts when someone visits/i],
    from: [
      /service in front of the site logs and counts comes from your browser/i,
    ],
    for: [/service in front of the site delivers its pages/i],
    see: [/Company, and what it logs and counts:/],
    keep: [/Logs and visit counts of the service in front of the site/],
    cookie: [/service in front of the site may set a cookie of its own/i],
  },
  zh: {
    what: [/网站前面的服务记录和统计的内容/],
    from: [/网站前面的服务记录和统计的内容也来自你的浏览器/],
    for: [/网站前面的服务负责传送页面/],
    see: [/公司以及记录和统计的内容：/],
    keep: [/网站前面服务的日志和访问统计/],
    cookie: [/网站前面的服务可能会设置一个自己的\s*Cookie/],
  },
  ms: {
    what: [/direkodkan dan dikira oleh perkhidmatan di hadapan laman web/i],
    from: [
      /direkodkan dan dikira oleh perkhidmatan di hadapan laman web juga datang daripada pelayar anda/i,
    ],
    for: [/perkhidmatan di hadapan laman web menyampaikan halamannya/i],
    see: [/Syarikat serta perkara yang direkodkan dan dikira:/],
    keep: [/Log dan kiraan lawatan perkhidmatan di hadapan laman web/],
    cookie: [
      /perkhidmatan di hadapan laman web mungkin menetapkan kukinya sendiri/i,
    ],
  },
};

const leadVisitCounting: Record<PrivacyLanguage, RegExp> = {
  en: /\bcount page visits\b/i,
  zh: /统计页面访问/,
  ms: /\bmengira lawatan halaman\b/i,
};

const mailSharedDisclosures: Record<
  PrivacyLanguage,
  Record<"what" | "from" | "for", RegExp[]>
> = {
  en: {
    what: [
      /company that sends our email logs/i,
      /invisible image/i,
      /counts? of opened emails/i,
      /list of addresses that get no more emails/i,
    ],
    from: [
      /company that sends our email/i,
      /delivery logs/i,
      /invisible image/i,
      /list of blocked addresses/i,
    ],
    for: [
      /company that sends our email/i,
      /delivery logs/i,
      /invisible image/i,
      /count how many emails are opened/i,
      /blocked list/i,
    ],
  },
  zh: {
    what: [
      /代发邮件的公司/,
      /发信记录/,
      /看不见的图片/,
      /开信次数/,
      /不再收信的邮箱名单/,
    ],
    from: [/代发邮件的公司/, /发信与送达记录/, /看不见的图片/, /拒发名单/],
    for: [/代发邮件的公司/, /发信记录/, /看不见的图片/, /开信次数/, /拒发名单/],
  },
  ms: {
    what: [
      /syarikat penghantar e-mel/i,
      /imej yang tidak kelihatan/i,
      /kiraan e-mel yang dibuka/i,
      /senarai alamat yang tidak lagi menerima e-mel/i,
    ],
    from: [
      /syarikat penghantar e-mel/i,
      /log penghantaran/i,
      /pemuatan imej yang tidak kelihatan/i,
      /senarai sekatan/i,
    ],
    for: [
      /syarikat penghantar e-mel/i,
      /log penghantaran/i,
      /imej yang tidak kelihatan/i,
      /mengira berapa banyak e-mel yang dibuka/i,
      /senarai sekatan/i,
    ],
  },
};

const mailLiveDisclosures: Record<
  PrivacyLanguage,
  Record<"see" | "keep" | "ask", RegExp[]>
> = {
  en: {
    see: [
      /invisible image/i,
      /without recording who opened them/i,
      /by accident/i,
      /spam/i,
      /verification and password-reset emails/i,
      /taken off the blocked list/i,
    ],
    keep: [
      /Records of the company that sends our email/,
      /don’t record who opened them/i,
      /no end date/i,
      /after your account is erased/i,
    ],
    ask: [
      /verification or password-reset emails/i,
      /blocked list/i,
      /accidental unsubscribe/i,
      /spam/i,
      /blocks verification and password-reset emails/i,
      /taken off the list/i,
    ],
  },
  zh: {
    see: [
      /看不见的图片/,
      /不记录是谁打开的/,
      /误点退订/,
      /垃圾邮件/,
      /验证邮箱和重设密码的邮件/,
      /请求移出名单/,
    ],
    keep: [
      /代发邮件公司的记录/,
      /不记录是谁打开的/,
      /没有到期时间/,
      /账号已经抹掉/,
    ],
    ask: [
      /收不到验证或重设密码邮件/,
      /误点退订/,
      /垃圾邮件/,
      /拒发名单/,
      /收不到验证邮箱和重设密码邮件/,
      /请求移出名单/,
    ],
  },
  ms: {
    see: [
      /imej yang tidak kelihatan/i,
      /tidak merekodkan siapa yang membukanya/i,
      /secara tidak sengaja/i,
      /spam/i,
      /e-mel pengesahan dan tetapan semula kata laluan/i,
      /dikeluarkan daripada senarai sekatan/i,
    ],
    keep: [
      /Rekod syarikat penghantar e-mel/,
      /tidak merekodkan siapa yang membukanya/i,
      /tiada tarikh tamat/i,
      /selepas akaun anda dihapuskan/i,
    ],
    ask: [
      /tidak menerima e-mel pengesahan atau tetapan semula kata laluan/i,
      /senarai sekatan/i,
      /secara tidak sengaja/i,
      /spam/i,
      /menyekat e-mel pengesahan dan tetapan semula kata laluan/i,
      /dikeluarkan daripada senarai itu/i,
    ],
  },
};

const proxyKeepsChecks: Record<
  PrivacyLanguage,
  { always: RegExp[]; withVisitCounts: RegExp[]; avoid: RegExp }
> = {
  en: {
    always: [/dashboard/i, /request logs/i, /random sample/i],
    withVisitCounts: [/visit counts/i],
    avoid: /\blook back\b/i,
  },
  zh: {
    always: [/后台/, /请求日志/, /随机抽样/],
    withVisitCounts: [/访问统计/],
    avoid: /回看/,
  },
  ms: {
    always: [/papan pemuka/i, /log permintaan/i, /sampel rawak/i],
    withVisitCounts: [/kiraan lawatan/i],
    avoid: /\bmelihat semula\b/i,
  },
};

/**
 * Matches negative claims saying the site has no visitor statistics / analytics
 * or does not count visits, without false-positiving on cookie negation such as
 * "Cloudflare sets no cookie to count visits".
 */
const noAnalyticsPatterns: Record<PrivacyLanguage, readonly RegExp[]> = {
  en: [
    /\b(?:no|without)\s+(?:ads?\s+(?:and|or)\s+)?(?:visitor\s+statistics|visit\s+counts?|web\s+analytics|analytics)\b/i,
    /\b(?:don['’]t|do\s+not|doesn['’]t|does\s+not|never|no\s+longer)\s+(?:use\b[^.!?]{0,60}\b(?:visitor\s+statistics|visit\s+counts?|analytics)|counts?\s+visits?|collects?\s+(?:visitor\s+statistics|analytics))\b/i,
  ],
  zh: [
    /(?:没有|无|不做|不进行|不收集|不开展)\s*(?:广告[、或和与]?)?(?:访问统计|流量统计)/,
    /不会?用于[^。！？\n]{0,20}(?:访问统计|流量统计)/,
    /(?:不再|不会?|未|从未)[^，,；;。！？\n]{0,6}统计访问/,
  ],
  ms: [
    /\b(?:tiada|tanpa)\s+(?:iklan\s+(?:dan|atau)\s+)?(?:statistik\s+pelawat|analitik|kiraan\s+lawatan)\b/i,
    /\btidak(?:\s+(?:lagi|pernah))?\s+(?:menggunakan\b[^.!?]{0,60}\b(?:statistik\s+pelawat|analitik)|mengira\s+lawatan|mengumpul\s+(?:statistik\s+pelawat|analitik))\b/i,
  ],
};

function findNoAnalyticsClaim(
  language: PrivacyLanguage,
  text: string,
): string | null {
  for (const pattern of noAnalyticsPatterns[language]) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

const visitCountSentenceChecks: Record<
  PrivacyLanguage,
  {
    positive: RegExp;
    cookieNegation: RegExp;
    visitNegation: RegExp;
  }
> = {
  en: {
    positive: /\bcounts?\s+visits\b/i,
    cookieNegation: /\bno\s+cookies?\b[^.!?]*\bcount\s+visits\b/i,
    visitNegation:
      /\b(?:never|no\s+longer|doesn['’]t|does\s+not|don['’]t|do\s+not|not)\s+(?:[\w'’]+\s+){0,2}counts?\s+visits\b/i,
  },
  zh: {
    positive: /(?:统计访问|访问统计)/,
    cookieNegation: /(?:统计访问|访问统计)[^，,；;。！？]{0,6}不设\s*Cookie/i,
    visitNegation:
      /(?:不|未|没有|无|不再|从未)[^，,；;。！？]{0,6}(?:统计访问|访问统计)/,
  },
  ms: {
    positive: /\bmengira\s+lawatan\b/i,
    cookieNegation:
      /\b(?:tidak\s+menetapkan|tanpa)\s+kuki\b[^.!?]*\bmengira\s+lawatan\b/i,
    visitNegation:
      /\b(?:tidak(?:\s+(?:lagi|pernah))?|bukan|tanpa)\s+(?:\w+\s+){0,2}mengira\s+lawatan\b/i,
  },
};

/**
 * Returns true only when at least one non-negated sentence in `proxyLogs`
 * affirms that the front service counts visits (ignoring cookie-negation and
 * turned-off statistics sentences).
 */
function proxyCountsVisits(language: PrivacyLanguage, text: string): boolean {
  const { positive, cookieNegation, visitNegation } =
    visitCountSentenceChecks[language];
  for (const raw of text.split(/[.!?。！？\n]+/)) {
    const sentence = compact(raw);
    if (!sentence || !positive.test(sentence)) continue;
    if (cookieNegation.test(sentence)) continue;
    if (
      visitNegation.test(sentence) ||
      findNoAnalyticsClaim(language, sentence) !== null
    )
      continue;
    return true;
  }
  return false;
}

test("every language of the privacy notice discloses the service in front of the site in what, from, for, see, keep and cookie", () => {
  const { proxyLogs, proxyKeeps } = siteFacts();
  for (const language of ["en", "zh", "ms"] as const) {
    const { lead, sections } = renderPrivacyText(language);
    for (const [section, patterns] of Object.entries(
      proxyDisclosures[language],
    )) {
      const text = sections[section];
      assert.ok(text, `privacy.${language} is missing section "${section}"`);
      for (const pattern of patterns)
        assert.match(
          text,
          pattern,
          `privacy.${language} section "${section}" dropped its disclosure for the service in front of the site`,
        );
    }
    const countsVisits =
      proxyLogs !== null && proxyCountsVisits(language, proxyLogs[language]);
    if (countsVisits)
      assert.match(
        lead,
        leadVisitCounting[language],
        `privacy.${language} lead must mention counting page visits`,
      );
    if (proxyKeeps !== null) {
      const { always, withVisitCounts, avoid } = proxyKeepsChecks[language];
      for (const pattern of [
        ...always,
        ...(countsVisits ? withVisitCounts : []),
      ])
        assert.match(
          proxyKeeps[language],
          pattern,
          `proxyKeeps.${language} missing expected factual retention detail`,
        );
      assert.doesNotMatch(
        proxyKeeps[language],
        avoid,
        `proxyKeeps.${language} must avoid indirect look-back phrasing`,
      );
    }
  }
});

test("every language discloses the mail provider across what, from, for, see, keep and ask, with suppression recovery and #see links", () => {
  const { email, mailCompany, mailKeeps } = siteFacts();
  const emptyFacts = {
    ...siteFacts(),
    noticeFrom: null,
    mailCompany: null,
    mailKeeps: null,
    serverCompany: null,
    serverCountry: null,
    leavesMalaysia: null,
    proxyLogs: null,
    proxyKeeps: null,
  };
  for (const language of ["en", "zh", "ms"] as const) {
    // Shared prose stays vendor-agnostic when site facts are unknown.
    const shared = renderPrivacyText(language, emptyFacts);
    assert.doesNotMatch(
      shared.lead,
      /\b(?:Brevo|Cloudflare)\b/i,
      `privacy.${language} lead must not hardcode provider names outside siteFacts()`,
    );
    for (const [section, text] of Object.entries(shared.sections))
      assert.doesNotMatch(
        text,
        /\b(?:Brevo|Cloudflare)\b/i,
        `privacy.${language} section "${section}" must not hardcode provider names outside siteFacts()`,
      );
    for (const [section, patterns] of Object.entries(
      mailSharedDisclosures[language],
    )) {
      const text = shared.sections[section];
      assert.ok(text, `privacy.${language} is missing section "${section}"`);
      for (const pattern of patterns)
        assert.match(
          text,
          pattern,
          `privacy.${language} section "${section}" missing vendor-agnostic mail-provider disclosure`,
        );
    }

    // With live site facts, #see, #keep and #ask carry complete disclosures and
    // suppression recovery guidance with clickable contact-email links.
    const live = renderPrivacyText(language);
    if (mailCompany !== null)
      for (const pattern of mailLiveDisclosures[language].see)
        assert.match(
          live.sections.see,
          pattern,
          `privacy.${language} section "see" missing mail-provider disclosure`,
        );
    if (mailKeeps !== null)
      for (const pattern of mailLiveDisclosures[language].keep)
        assert.match(
          live.sections.keep,
          pattern,
          `privacy.${language} section "keep" missing mail-provider retention disclosure`,
        );
    for (const pattern of mailLiveDisclosures[language].ask)
      assert.match(
        live.sections.ask,
        pattern,
        `privacy.${language} section "ask" missing suppression recovery guidance`,
      );

    // Intra-page #see links and contact-email links in rendered HTML.
    const article = privacyByLanguage[language]({
      Fact: factIn(siteFacts(), language),
      privacy: "",
    });
    const seeHeading = article.sections.find(({ id }) => id === "see")!.heading;
    const expectedSeeLinks: Record<string, number> = {
      what: 2,
      from: 1,
      for: 2,
      cookie: 1,
    };
    for (const section of article.sections) {
      const html = renderToStaticMarkup(section.body);
      const seeLinks = [...html.matchAll(/<a\b[^>]*\bhref="#see"[^>]*>/g)];
      assert.equal(
        seeLinks.length,
        expectedSeeLinks[section.id] ?? 0,
        `privacy.${language} section "${section.id}" #see link count`,
      );
      if (section.id !== "see") {
        const withoutSeeLinks = plain(
          html.replace(/<a\b[^>]*\bhref="#see"[^>]*>[\s\S]*?<\/a>/g, ""),
        );
        assert.ok(
          !withoutSeeLinks.includes(seeHeading),
          `privacy.${language} section "${section.id}" still mentions "${seeHeading}" as plain text instead of linking to #see`,
        );
      }
      if (section.id === "see")
        assert.ok(
          html.includes(`href="mailto:${email}"`),
          `privacy.${language} section "see" missing contact email recovery link`,
        );
      if (section.id === "ask")
        assert.equal(
          [
            ...html.matchAll(
              new RegExp(
                `href="mailto:${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`,
                "g",
              ),
            ),
          ].length,
          2,
          `privacy.${language} section "ask" should link contact email in both general requests and suppression recovery row`,
        );
    }
  }
});

test("while the service in front of the site counts visits, no language claims there are no visitor statistics", () => {
  const { proxyLogs } = siteFacts();
  if (proxyLogs !== null) {
    const counting = (["en", "zh", "ms"] as const).map((language) => ({
      language,
      counts: proxyCountsVisits(language, proxyLogs[language]),
    }));
    // All three languages agree on whether the front service counts visits.
    assert.equal(
      new Set(counting.map(({ counts }) => counts)).size,
      1,
      `proxyLogs disagrees across languages on whether visits are counted: ${JSON.stringify(counting)}`,
    );
    for (const { language, counts } of counting) {
      if (!counts) continue;
      const { lead, sections } = renderPrivacyText(language);
      assert.equal(
        findNoAnalyticsClaim(language, lead),
        null,
        `privacy.${language} lead contradicts proxyLogs by claiming no visitor statistics`,
      );
      for (const [section, text] of Object.entries(sections))
        assert.equal(
          findNoAnalyticsClaim(language, text),
          null,
          `privacy.${language} section "${section}" contradicts proxyLogs by claiming no visitor statistics`,
        );
    }
  }

  // Live proxyLogs affirms visit counting in all three languages; turned-off
  // or cookie-negation statements return false.
  if (proxyLogs !== null)
    for (const language of ["en", "zh", "ms"] as const)
      assert.equal(
        proxyCountsVisits(language, proxyLogs[language]),
        true,
        `expected live proxyLogs.${language} to affirm visit counting`,
      );
  const turnedOffProxyLogs: [PrivacyLanguage, string][] = [
    ["en", "Cloudflare delivers the pages. Cloudflare does not count visits."],
    ["en", "Cloudflare never counts visits."],
    ["en", "Cloudflare no longer counts visits."],
    ["en", "Cloudflare sets no cookie to count visits."],
    ["zh", "Cloudflare 负责传送页面，不统计访问。"],
    ["zh", "Cloudflare 不再统计访问，也不做访问统计。"],
    ["zh", "统计访问不设 Cookie。"],
    ["ms", "Cloudflare menyampaikan halaman dan tidak mengira lawatan."],
    ["ms", "Cloudflare tidak lagi mengira lawatan."],
    ["ms", "Cloudflare tidak menetapkan kuki untuk mengira lawatan."],
  ];
  for (const [language, sample] of turnedOffProxyLogs)
    assert.equal(
      proxyCountsVisits(language, sample),
      false,
      `expected proxyCountsVisits(${language}) to return false for: ${sample}`,
    );

  // Adjacent <dt>...</dt><dd>...</dd> blocks keep word boundaries so a claim at
  // the very start of <dd> is caught in renderPrivacyText().
  for (const [language, term, dd] of [
    ["en", "Analytics", "No visitor statistics are kept."],
    ["ms", "Statistik", "Tiada statistik pelawat disimpan."],
  ] as const) {
    const rendered = renderPrivacyText(language, siteFacts(), () => ({
      lead: "",
      date: "",
      sections: [
        {
          id: "see",
          heading: "See",
          body: React.createElement(
            "dl",
            null,
            React.createElement(
              "div",
              null,
              React.createElement("dt", null, term),
              React.createElement("dd", null, dd),
            ),
          ),
        },
      ],
    }));
    assert.notEqual(
      findNoAnalyticsClaim(language, rendered.sections.see),
      null,
      `expected ${language} claim at start of <dd> to be caught`,
    );
  }

  // Guard unit tests: historical removed lines are rejected across all three
  // languages, while legitimate cookie-negation sentences in proxyLogs pass.
  const removedClaims: [PrivacyLanguage, string][] = [
    [
      "en",
      "We collect only what the site needs to run your account, write and publish your geofeed file, and stop abuse. There are no ads and no visitor statistics. We don’t sell your data.",
    ],
    [
      "en",
      "We don’t use your data for ads or visitor statistics, and we don’t sell it.",
    ],
    ["en", "We don't count visits and use no analytics."],
    [
      "zh",
      "网站只收集维护账号、生成并发布 geofeed 文件以及防止滥用所需的数据。没有广告，不做访问统计，也不会出售你的数据。",
    ],
    ["zh", "不会用于广告或访问统计，也不会出售你的数据。"],
    ["zh", "本网站不统计访问，也没有访问统计。"],
    [
      "ms",
      "Kami hanya mengumpul maklumat yang diperlukan oleh laman web ini untuk mengendalikan akaun anda, menulis dan menerbitkan fail geofeed anda, serta menghalang penyalahgunaan. Tiada iklan dan tiada statistik pelawat. Kami tidak menjual data anda.",
    ],
    [
      "ms",
      "Kami tidak menggunakan data anda untuk iklan atau statistik pelawat, dan kami tidak menjualnya.",
    ],
    ["ms", "Laman ini tidak mengira lawatan dan tiada analitik."],
  ];
  for (const [language, sample] of removedClaims)
    assert.notEqual(
      findNoAnalyticsClaim(language, sample),
      null,
      `expected ${language} contradiction guard to reject: ${sample}`,
    );

  const allowedSentences: [PrivacyLanguage, string][] = [
    ["en", "Cloudflare sets no cookie to count visits."],
    ["zh", "统计访问不设 Cookie。"],
    ["ms", "Cloudflare tidak menetapkan kuki untuk mengira lawatan."],
  ];
  for (const [language, sample] of allowedSentences)
    assert.equal(
      findNoAnalyticsClaim(language, sample),
      null,
      `expected ${language} contradiction guard not to reject cookie negation: ${sample}`,
    );
});

const monotonicTimerDirectives = new Set([
  "OnActiveSec",
  "OnBootSec",
  "OnStartupSec",
  "OnUnitActiveSec",
  "OnUnitInactiveSec",
]);

/**
 * Evaluates `OnCalendar=` and additive monotonic trigger directives inside
 * `[Timer]` in order (an empty assignment clears prior values of that directive
 * per systemd.timer(5)) and returns why the timer is not strictly once-daily,
 * or `null` when it runs once every day.
 */
function notOnceDaily(unit: string): string | null {
  const schedules: string[] = [];
  const monotonic = new Map<string, string[]>();
  let inTimer = false;
  for (const raw of unit.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inTimer = line === "[Timer]";
      continue;
    }
    if (!inTimer) continue;
    const match = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.trim();
    if (key === "OnCalendar") {
      if (value === "") schedules.length = 0;
      else schedules.push(value);
    } else if (monotonicTimerDirectives.has(key)) {
      if (value === "") monotonic.delete(key);
      else {
        const list = monotonic.get(key) ?? [];
        list.push(value);
        monotonic.set(key, list);
      }
    }
  }
  if (monotonic.size > 0) {
    const extra = [...monotonic.entries()]
      .flatMap(([key, values]) => values.map((v) => `${key}=${v}`))
      .join("; ");
    return `has active monotonic trigger(s) (${extra}); expected only a single once-daily OnCalendar= schedule`;
  }
  if (schedules.length === 0)
    return "has no active OnCalendar= schedule (missing or cleared by empty OnCalendar=)";
  if (schedules.length > 1)
    return `has ${schedules.length} active OnCalendar= schedules (${schedules.join("; ")}); expected exactly 1`;

  const [schedule] = schedules;
  if (schedule === "daily") return null;

  const match =
    /^\*-\*-\*\s+(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:\s+([A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*))?$/.exec(
      schedule,
    );
  if (!match)
    return `OnCalendar=${schedule} is not "daily" or an exact "*-*-* HH:MM[:SS[.frac]][ TZ]" schedule`;
  const [, hourText, minuteText, secondText, , tz] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);
  if (hour > 23 || minute > 59 || second > 59)
    return `OnCalendar=${schedule} has out-of-range time ${hourText}:${minuteText}${secondText === undefined ? "" : `:${secondText}`}`;
  if (tz !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      return `OnCalendar=${schedule} has unknown timezone ${tz}`;
    }
  }
  return null;
}

function checkDailyTimerFiles(dir: string, names: readonly string[]) {
  for (const timer of names) {
    const file = join(dir, `${timer}.timer`);
    const shown = relative(root, file).startsWith("..")
      ? file
      : relative(root, file);
    assert.ok(
      existsSync(file),
      `missing server timer copy ${timer}.timer (${shown}) — cannot verify ${timer} runs once daily`,
    );
    const reason = notOnceDaily(readFileSync(file, "utf8"));
    assert.equal(
      reason,
      null,
      `${timer}.timer no longer runs once daily (${reason}), so “Published files” or “Backups” in the notice is not true`,
    );
  }
}

test("the once-daily timer validator accepts only a single exact daily schedule and flags missing copies", () => {
  const unit = (...lines: string[]) => `[Timer]\n${lines.join("\n")}\n`;

  for (const valid of [
    unit("OnCalendar=*-*-* 02:30:00 UTC"),
    unit("OnCalendar=*-*-* 03:30:00 UTC"),
    unit("OnCalendar=daily"),
    unit("OnCalendar=*-*-* 00:00"),
    unit("OnCalendar=*-*-* 23:59:59.5 Asia/Singapore"),
    unit("OnCalendar=hourly", "OnCalendar=", "OnCalendar=daily"),
    unit("OnUnitActiveSec=1h", "OnUnitActiveSec=", "OnCalendar=daily"),
  ])
    assert.equal(notOnceDaily(valid), null, valid);

  for (const [label, invalid] of [
    ["hourly wildcard without date", unit("OnCalendar=*:00:00")],
    ["hourly wildcard hour", unit("OnCalendar=*-*-* *:00:00")],
    ["comma list", unit("OnCalendar=*-*-* 02,14:30:00")],
    ["range", unit("OnCalendar=*-*-* 02..04:00:00")],
    ["step hour", unit("OnCalendar=*-*-* */6:00:00")],
    ["step seconds", unit("OnCalendar=*-*-* 02:30:00/30")],
    [
      "multiple OnCalendar lines",
      unit("OnCalendar=*-*-* 02:30:00 UTC", "OnCalendar=*-*-* 14:30:00 UTC"),
    ],
    ["duplicate daily", unit("OnCalendar=daily", "OnCalendar=daily")],
    ["trailing empty reset", unit("OnCalendar=daily", "OnCalendar=")],
    ["missing OnCalendar", unit("Persistent=true")],
    [
      "OnCalendar outside [Timer]",
      "[Unit]\nOnCalendar=daily\n[Timer]\nPersistent=true\n",
    ],
    [
      "active OnActiveSec alongside daily",
      unit("OnCalendar=daily", "OnActiveSec=1h"),
    ],
    [
      "active OnBootSec alongside daily",
      unit("OnCalendar=daily", "OnBootSec=5m"),
    ],
    [
      "active OnStartupSec alongside daily",
      unit("OnCalendar=daily", "OnStartupSec=5m"),
    ],
    [
      "active OnUnitActiveSec alongside daily",
      unit("OnCalendar=daily", "OnUnitActiveSec=1h"),
    ],
    [
      "active OnUnitInactiveSec alongside daily",
      unit("OnCalendar=daily", "OnUnitInactiveSec=1h"),
    ],
    ["monotonic trigger instead of OnCalendar", unit("OnUnitActiveSec=24h")],
    [
      "cleared one monotonic trigger while another remains active",
      unit(
        "OnUnitActiveSec=1h",
        "OnUnitActiveSec=",
        "OnBootSec=5m",
        "OnCalendar=daily",
      ),
    ],
    ["invalid hour 24", unit("OnCalendar=*-*-* 24:00:00 UTC")],
    ["invalid minute 60", unit("OnCalendar=*-*-* 02:60:00 UTC")],
    ["invalid second 60", unit("OnCalendar=*-*-* 02:30:60 UTC")],
    ["weekly", unit("OnCalendar=Mon *-*-* 02:30:00 UTC")],
    ["monthly", unit("OnCalendar=*-*-01 02:30:00 UTC")],
    ["unknown timezone", unit("OnCalendar=*-*-* 02:30:00 Not/ATimezone")],
  ] as const)
    assert.notEqual(
      notOnceDaily(invalid),
      null,
      `expected timer validator to reject ${label}`,
    );

  const dir = mkdtempSync(join(tmpdir(), "geofeed-daily-timers-"));
  try {
    writeFileSync(join(dir, "geofeed-feed-gc.timer"), unit("OnCalendar=daily"));
    assert.throws(
      () => checkDailyTimerFiles(dir, ["geofeed-feed-gc", "geofeed-backup"]),
      (error: unknown) =>
        error instanceof assert.AssertionError &&
        /missing server timer copy geofeed-backup\.timer/.test(error.message),
    );

    writeFileSync(
      join(dir, "geofeed-backup.timer"),
      unit("OnCalendar=*-*-* 02:30:00 UTC"),
    );
    assert.doesNotThrow(() =>
      checkDailyTimerFiles(dir, ["geofeed-feed-gc", "geofeed-backup"]),
    );

    writeFileSync(
      join(dir, "geofeed-backup.timer"),
      unit("OnCalendar=*-*-* */6:00:00"),
    );
    assert.throws(
      () => checkDailyTimerFiles(dir, ["geofeed-feed-gc", "geofeed-backup"]),
      (error: unknown) =>
        error instanceof assert.AssertionError &&
        /geofeed-backup\.timer no longer runs once daily/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// How often the server does something is in its timers and not in the code. They
// are this site's own: copies are kept beside the code but not in git, so a clone
// from GitHub has none and leaves this test out.
const timers = "deploy/server";
test(
  "the server clears old files away and makes a backup every day, as the notice has it",
  { skip: !existsSync(join(root, timers)) && `there is no ${timers}/ here` },
  () => {
    checkDailyTimerFiles(join(root, timers), [
      "geofeed-feed-gc",
      "geofeed-backup",
    ]);
  },
);
