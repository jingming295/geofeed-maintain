/* eslint-disable @typescript-eslint/no-require-imports -- CJS harness patches pg before loading the production Next server. */
// Run after npm run build. Requires PG_TEST_DATABASE_URL and PLAYWRIGHT_MODULE
// (CHROMIUM_EXECUTABLE optional), the same two variables tests/browser/passkey.cjs reads.
// Epic 10 stories 1 and 2: /admin/dictionary on the production server, against an
// isolated random schema holding the bundled seed and a loopback iso-codes upstream. At
// 1280px and 390px: the never-synced sentence, Check for updates (spinner), the preview
// with its added, renamed and retired groups, what uses each code to retire and how
// much of it is routed, the records the apply will give a pending change, no
// confirmation for a usual release, Cancel; a release that also retires a country or
// region (the warning line, and Apply waiting for the checkbox), Apply (spinner), the
// success line with the records it bumped, the new version and "by", the retired marks,
// the record they bump and what the sync row records, Check again (up to date), a later
// release restoring a code under ISO's own name, the upstream-failure line, and no
// horizontal scroll; a non-admin gets 404 and an anonymous visitor the sign-in page.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const root = process.cwd();
const locations = require(root + "/seed/locations.json");
const pg = require("pg");
const OriginalPool = pg.Pool;
const schema = "browser_dictionary_" + randomUUID().replaceAll("-", "");
const database = process.env.PG_TEST_DATABASE_URL;
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const dir = fs.mkdtempSync("/tmp/opencode/dictionary-browser-");
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    dir + "/key.pem",
    "-out",
    dir + "/cert.pem",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
  ],
  { stdio: "ignore" },
);
const port = 34461;
const origin = "https://localhost:" + port;
const key = randomBytes(32).toString("base64");

// The release the loopback upstream serves: the seed itself, with ISO's name for
// CI, ISO's local form of DE-BY (never a rename), the real top-level codes of
// Singapore and Taiwan, which the seed lacks, and without three seed codes no
// level of ISO 3166-2 lists, which a sync retires. That is a usual release. The
// large one also leaves out Bouvet Island (BV, no subdivisions), and retiring a
// country or region asks for the operator's confirmation. 4.20.2 lists HK-NKT
// again under ISO's own name.
const alpha2 = new Map(locations.countries.map((c) => [c.id, c.alpha2]));
const retiring = ["GT-AV", "HK-NIS", "HK-NKT"];
const dropped = "BV";
const added = [
  ["SG-01", "Central Singapore"],
  ["SG-02", "North East"],
  ["SG-03", "North West"],
  ["SG-04", "South East"],
  ["SG-05", "South West"],
  ["TW-CHA", "Changhua"],
  ["TW-CYI", "Chiayi"],
  ["TW-CYQ", "Chiayi"],
  ["TW-HSQ", "Hsinchu"],
  ["TW-HSZ", "Hsinchu"],
  ["TW-HUA", "Hualien"],
  ["TW-ILA", "Yilan"],
  ["TW-KEE", "Keelung"],
  ["TW-KHH", "Kaohsiung"],
  ["TW-KIN", "Kinmen"],
  ["TW-LIE", "Lienchiang"],
  ["TW-MIA", "Miaoli"],
  ["TW-NAN", "Nantou"],
  ["TW-NWT", "New Taipei"],
  ["TW-PEN", "Penghu"],
  ["TW-PIF", "Pingtung"],
  ["TW-TAO", "Taoyuan"],
  ["TW-TNN", "Tainan"],
  ["TW-TPE", "Taipei"],
  ["TW-TTT", "Taitung"],
  ["TW-TXG", "Taichung"],
  ["TW-YUN", "Yunlin"],
];
const usual = {
  "3166-1": locations.countries
    .filter((c) => c.alpha2 !== "XK")
    .map((c) => ({
      alpha_2: c.alpha2,
      name: c.alpha2 === "CI" ? "Côte d'Ivoire" : c.name,
    })),
  "3166-2": [
    ...locations.subdivisions
      .map((s) => {
        const code = alpha2.get(s.countryId) + "-" + s.code;
        return { code, name: code === "DE-BY" ? "Bayern" : s.name };
      })
      .filter((entry) => !retiring.includes(entry.code)),
    ...added.map(([code, name]) => ({ code, name })),
  ],
};
const large = {
  "3166-1": usual["3166-1"].filter((c) => c.alpha_2 !== dropped),
  "3166-2": usual["3166-2"],
};
const restoring = {
  "3166-1": large["3166-1"],
  "3166-2": [...large["3166-2"], { code: "HK-NKT", name: "Kwai Tsing" }],
};
const tagsPath =
  "/api/v4/projects/iso-codes-team%2Fiso-codes/repository/tags?order_by=version&sort=desc&per_page=100";
const rawPath = /^\/iso-codes-team\/iso-codes\/-\/raw\/v([0-9.]+)\/data\/iso_3166-([12])\.json$/;
// The newest tag, and which 4.20.1 the upstream serves.
let latest = "4.20.1";
let shape = "usual";
const releaseFiles = (version) =>
  version === "4.20.2"
    ? restoring
    : version === "4.20.1"
      ? shape === "large"
        ? large
        : usual
      : null;
let down = false;
let gate = null;
function hold() {
  let open;
  gate = new Promise((resolve) => (open = resolve));
  return () => {
    gate = null;
    open();
  };
}
const upstream = http.createServer(async (request, response) => {
  if (gate && request.url.includes("/-/raw/")) await gate;
  const [, version, part] = rawPath.exec(request.url) ?? [];
  const files = version ? releaseFiles(version) : null;
  const body = down
    ? null
    : request.url === tagsPath
      ? [
          { name: "v" + latest },
          { name: "v4.20.0" },
          { name: "iso-codes-4.7.0" },
        ]
      : files
        ? { ["3166-" + part]: files["3166-" + part] }
        : null;
  response.writeHead(body ? 200 : down ? 503 : 404, {
    "content-type": "text/plain; charset=utf-8",
  });
  response.end(JSON.stringify(body ?? { message: "unavailable" }));
});

pg.Pool = class extends OriginalPool {
  constructor(options) {
    super({ ...options, options: `-c search_path=${schema} -c timezone=UTC` });
  }
};
const pool = new pg.Pool({ connectionString: database });
let next, server, browser;
(async () => {
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    NODE_ENV: "production",
    PG_DATABASE_URL: database,
    IDENTITY_ORIGIN: origin,
    IDENTITY_MFA_KEY_ID: "browser",
    IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
    IDENTITY_MAIL_KEY_ID: "browser",
    IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
    ISO_CODES_URL: "http://127.0.0.1:" + upstream.address().port,
    DATA_DIR: dir + "/data",
    SESSION_SECRET: randomBytes(48).toString("base64"),
  });
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const journal = JSON.parse(
    fs.readFileSync(root + "/drizzle/meta/_journal.json", "utf8"),
  );
  for (const migration of journal.entries)
    for (const sql of fs
      .readFileSync(root + "/drizzle/" + migration.tag + ".sql", "utf8")
      .split("--> statement-breakpoint"))
      await pool.query(sql.replaceAll('"public".', `"${schema}".`));
  // The bundled seed, as `npm run locations:seed` writes it.
  await pool.query(
    "INSERT INTO countries (code, name) SELECT * FROM unnest($1::text[], $2::text[])",
    [
      locations.countries.map((c) => c.alpha2),
      locations.countries.map((c) => c.name),
    ],
  );
  await pool.query(
    "INSERT INTO subdivisions (country_code, code, name) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])",
    [
      locations.subdivisions.map((s) => alpha2.get(s.countryId)),
      locations.subdivisions.map((s) => s.code),
      locations.subdivisions.map((s) => s.name),
    ],
  );
  // A verified account with a `full` session, inserted directly: the cookie is
  // the token, the row holds its SHA-256.
  async function account(role) {
    const email = randomUUID() + "@example.test";
    const id = (
      await pool.query(
        "INSERT INTO users(email,password_hash,credential_scheme,status,role,email_verified_at,verification_source) VALUES($1,'test-only','argon2id','active',$2,clock_timestamp(),'email') RETURNING id",
        [email, role],
      )
    ).rows[0].id;
    const token = randomBytes(32).toString("base64url");
    await pool.query(
      `INSERT INTO sessions (user_id, token_digest, purpose, auth_version, expires_at, password_verified_at, mfa_verified_at)
       VALUES ($1, $2, 'full', 1, clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp())`,
      [id, createHash("sha256").update(token).digest("hex")],
    );
    return { id, email, token };
  }
  const operator = await account("platform_admin");
  const member = await account("user");
  // What uses the codes to retire: two of a member's prefixes on HK-NKT, one
  // routed and one not, in one live record, and their own city on GT-AV. HK-NIS
  // and BV are unused.
  const recordId = (
    await pool.query(
      "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 64500) RETURNING id",
      [member.id],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, country_code, subdivision_code, route_active)
     VALUES ($1, $2, '198.51.100.0/24', 'HK', 'NKT', true),
            ($1, $2, '203.0.113.0/24', 'HK', 'NKT', false)`,
    [member.id, recordId],
  );
  await pool.query(
    "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, 'GT', 'AV', 'Cobán')",
    [member.id],
  );
  // Every retired code: a country or region as `XX`, a subdivision in ISO form.
  async function retired() {
    return (
      await pool.query(
        `SELECT code FROM countries WHERE retired_at IS NOT NULL
         UNION ALL
         SELECT country_code || '-' || code FROM subdivisions WHERE retired_at IS NOT NULL`,
      )
    ).rows
      .map((row) => row.code)
      .sort();
  }
  async function revision() {
    return (
      await pool.query(
        "SELECT revision || '/' || input_revision AS at FROM user_asns WHERE id = $1",
        [recordId],
      )
    ).rows[0].at;
  }

  next = require("next")({
    dev: false,
    dir: root,
    hostname: "localhost",
    port,
  });
  await next.prepare();
  server = https.createServer(
    {
      key: fs.readFileSync(dir + "/key.pem"),
      cert: fs.readFileSync(dir + "/cert.pem"),
    },
    next.getRequestHandler(),
  );
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    headless: true,
    args: ["--no-sandbox"],
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const signIn = (who) =>
    context.addCookies([
      { name: "geofeed_pg_session", value: who.token, url: origin },
    ]);

  const heading = () => page.getByRole("heading", { level: 1 });
  // The page header's one-line note sits right after its sentence.
  const note = () => page.locator("h1 + p");
  const button = (name) => page.getByRole("button", { name, exact: true });
  // A busy button also carries its spinner's "Loading" label.
  const busy = (name) => page.getByRole("button", { name });
  const statusLine = (text) =>
    page.getByRole("status").filter({ hasText: text });
  async function noSideScroll() {
    const { scroll, width } = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      width: document.documentElement.clientWidth,
    }));
    assert.ok(
      scroll <= width,
      `the page scrolls sideways: ${scroll} > ${width}`,
    );
  }
  async function syncs() {
    return (
      await pool.query(
        "SELECT version, synced_by FROM location_dictionary_syncs ORDER BY synced_at",
      )
    ).rows;
  }
  // Whether a node's text (or another of its colours) is in ink-secondary, by
  // a probe in the same place.
  const inkSecondary = (locator, property = "color") =>
    locator.evaluate((node, property) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted-foreground)";
      node.parentElement.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(node)[property] === expected;
    }, property);
  // Whether a line runs through a node's text: also when it is an element
  // around it that is struck.
  const struck = (locator) =>
    locator.evaluate((node) => {
      let at = node;
      while (at && getComputedStyle(at).textDecorationLine !== "line-through")
        at = at.parentElement;
      return at !== null;
    });
  // A group's rows as read aloud: a screen reader hears a comma between a name
  // and what follows it.
  const rowTexts = async (list) =>
    (await list.getByRole("listitem").allInnerTexts()).map((text) =>
      text.replace(/\s+/g, " ").replace(/ ,/g, ","),
    );
  const confirmBox = () =>
    page.getByRole("checkbox", { name: "I've checked the list.", exact: true });
  const countryWarning =
    "This release retires a country or region, which is rare. Check the list before you apply.";

  async function walk(width) {
    latest = "4.20.1";
    shape = "usual";
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(origin + "/admin/dictionary");
    await heading()
      .filter({ hasText: "The dictionary has never been synced." })
      .waitFor();
    assert.equal(
      (await note().innerText()).trim(),
      "It still holds the bundled GeoNames snapshot.",
    );
    // The nav row of the current page, in the sidebar or the phone's nav row.
    const nav = page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", {
        name: "Dictionary",
      });
    assert.equal(await nav.getAttribute("aria-current"), "page");
    await noSideScroll();

    // Check: the spinner while the upstream answers, then the preview of a
    // usual release.
    let open = hold();
    await button("Check for updates").click();
    await busy("Checking…").waitFor();
    assert.ok(await busy("Checking…").isDisabled());
    open();
    const preview = page.getByRole("heading", {
      level: 2,
      name: "iso-codes 4.20.1",
    });
    await preview.waitFor();
    // Focus moves to the preview, so the next Tab reaches its list.
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent),
      "iso-codes 4.20.1",
    );
    // The count line ends with what the apply does to the owners' records.
    await page
      .getByText(
        "1 country or region renamed · 27 subdivisions added · 3 subdivisions retired · 1 record of 1 owner will get a pending change",
        { exact: true },
      )
      .waitFor();
    const list = page.getByRole("region", {
      name: "Changes in iso-codes 4.20.1",
    });
    const renamed = list.getByRole("list", {
      name: "Countries or regions renamed",
    });
    assert.match(
      (await renamed.innerText()).replace(/\s+/g, " "),
      /CI .*Ivory Coast.*Côte d'Ivoire/,
    );
    assert.ok(await struck(renamed.getByText("Ivory Coast", { exact: true })));
    const subdivisions = list.getByRole("list", { name: "Subdivisions added" });
    assert.equal(
      await subdivisions.getByRole("listitem").count(),
      added.length,
    );
    assert.match(
      (await subdivisions.getByRole("listitem").first().innerText()).replace(
        /\s+/g,
        " ",
      ),
      /^\+ SG-01 Central Singapore$/,
    );
    // Names and levels: DE-BY keeps its name, so it is not in the diff.
    assert.equal(await list.getByText("DE-BY").count(), 0);
    // The codes to retire come last: each name struck through, then what uses
    // it in ink-secondary, with how many of its prefixes a feed prints.
    const retiredList = list.getByRole("list", {
      name: "Subdivisions retired",
    });
    assert.deepEqual(await rowTexts(retiredList), [
      "− GT-AV Alta Verapaz, used by 1 city",
      "− HK-NIS Islands District, unused",
      "− HK-NKT Kwai Tsing District, used by 2 prefixes (1 routed)",
    ]);
    assert.ok(
      await struck(
        retiredList.getByText("Kwai Tsing District", { exact: true }),
      ),
    );
    const usage = retiredList.getByText("used by 2 prefixes (1 routed)", {
      exact: true,
    });
    assert.ok(!(await struck(usage)));
    assert.ok(await inkSecondary(usage));
    // A usual release asks nothing more: no warning, no checkbox.
    assert.equal(await confirmBox().count(), 0);
    assert.equal(await page.getByText(countryWarning).count(), 0);
    assert.ok(await button("Apply iso-codes 4.20.1").isEnabled());
    // The list scrolls on its own beyond 24rem.
    const box = await list.evaluate((node) => ({
      max: getComputedStyle(node).maxHeight,
      client: node.clientHeight,
      scroll: node.scrollHeight,
    }));
    assert.equal(box.max, "384px");
    assert.ok(
      box.client <= 384 && box.scroll > box.client,
      JSON.stringify(box),
    );
    await noSideScroll();

    // Cancel drops the preview and gives focus back to Check for updates.
    await button("Cancel").click();
    await preview.waitFor({ state: "detached" });
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent),
      "Check for updates",
    );

    // The same release leaving out a country or region as well: the card asks
    // for the operator's confirmation, and Apply waits for it.
    shape = "large";
    await button("Check for updates").click();
    await preview.waitFor();
    await page
      .getByText(
        "1 country or region renamed · 27 subdivisions added · 1 country or region retired · 3 subdivisions retired · 1 record of 1 owner will get a pending change",
        { exact: true },
      )
      .waitFor();
    assert.deepEqual(
      await rowTexts(
        list.getByRole("list", { name: "Countries or regions retired" }),
      ),
      ["− BV Bouvet Island, unused"],
    );
    const warning = page.getByText(countryWarning, { exact: true });
    await warning.waitFor();
    assert.ok(await inkSecondary(warning));
    const confirm = confirmBox();
    assert.equal(await confirm.isChecked(), false);
    // The unticked box's edge stands out from the sunken ground.
    assert.ok(await inkSecondary(confirm, "borderTopColor"));
    assert.ok(await button("Apply iso-codes 4.20.1").isDisabled());
    await noSideScroll();
    // Its label ticks it as well.
    await page.getByText("I've checked the list.", { exact: true }).click();
    assert.equal(await confirm.isChecked(), true);
    assert.ok(await button("Apply iso-codes 4.20.1").isEnabled());

    // Apply: the spinner, then the line with the records it bumped, the new
    // sentence and "by".
    const counted = await revision();
    open = hold();
    await button("Apply iso-codes 4.20.1").click();
    await busy("Applying…").waitFor();
    assert.ok(await busy("Applying…").isDisabled());
    assert.ok(await button("Cancel").isDisabled());
    assert.ok(await button("Check for updates").isDisabled());
    assert.ok(await confirm.isDisabled());
    open();
    await statusLine(
      "Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change.",
    ).waitFor();
    await heading()
      .filter({ hasText: "The dictionary follows iso-codes 4.20.1." })
      .waitFor();
    await page.waitForFunction(
      (email) =>
        /^Last synced \d{1,2} [A-Z][a-z]{2,3} \d{4} \d{2}:\d{2} UTC by .+\.$/.test(
          document.querySelector("h1 + p")?.textContent ?? "",
        ) && document.querySelector("h1 + p").textContent.includes(email),
      operator.email,
    );
    await preview.waitFor({ state: "detached" });
    await noSideScroll();
    assert.deepEqual(await syncs(), [
      { version: "4.20.1", synced_by: operator.id },
    ]);
    const ci = (await pool.query("SELECT name FROM countries WHERE code='CI'"))
      .rows[0];
    assert.equal(ci.name, "Côte d'Ivoire");
    const bavaria = (
      await pool.query(
        "SELECT name FROM subdivisions WHERE country_code='DE' AND code='BY'",
      )
    ).rows[0];
    assert.equal(bavaria.name, "Bavaria");
    // The country or region and the three codes are retired, and the record
    // printing HK-NKT moved like a location edit, so its owner sees a draft.
    assert.deepEqual(await retired(), [dropped, ...retiring]);
    const [revisionBefore, inputBefore] = counted.split("/").map(Number);
    assert.equal(await revision(), `${revisionBefore + 1}/${inputBefore + 1}`);
    // The sync row keeps what it retired and the record it bumped.
    assert.deepEqual(
      (
        await pool.query(
          `SELECT countries_retired_codes, countries_restored_codes, subdivisions_retired_codes,
                  subdivisions_restored_codes, bumped_record_ids
             FROM location_dictionary_syncs`,
        )
      ).rows,
      [
        {
          countries_retired_codes: [dropped],
          countries_restored_codes: [],
          subdivisions_retired_codes: retiring,
          subdivisions_restored_codes: [],
          bumped_record_ids: [recordId],
        },
      ],
    );

    // Check again: up to date, nothing written.
    await button("Check for updates").click();
    await statusLine("Already up to date.").waitFor();
    assert.equal(await preview.count(), 0);
    assert.equal((await syncs()).length, 1);

    // 4.20.2 lists HK-NKT again under ISO's own name: the row keeps the
    // dictionary's, shows ISO's beside it in ink-secondary, and nothing asks
    // for a confirmation. Cancelled: nothing written.
    latest = "4.20.2";
    await button("Check for updates").click();
    const later = page.getByRole("heading", {
      level: 2,
      name: "iso-codes 4.20.2",
    });
    await later.waitFor();
    await page
      .getByText(
        "1 subdivision restored · 1 record of 1 owner will get a pending change",
        { exact: true },
      )
      .waitFor();
    const restoredList = page
      .getByRole("region", { name: "Changes in iso-codes 4.20.2" })
      .getByRole("list", { name: "Subdivisions restored" });
    assert.deepEqual(await rowTexts(restoredList), [
      "+ HK-NKT Kwai Tsing District, ISO: Kwai Tsing",
    ]);
    assert.ok(
      await inkSecondary(
        restoredList.getByText("ISO: Kwai Tsing", { exact: true }),
      ),
    );
    assert.equal(await confirmBox().count(), 0);
    await noSideScroll();
    await button("Cancel").click();
    await later.waitFor({ state: "detached" });
    latest = "4.20.1";
    assert.equal((await syncs()).length, 1);

    // The upstream is down: the one honest line.
    down = true;
    await button("Check for updates").click();
    await statusLine("Couldn't reach iso-codes. Nothing changed.").waitFor({
      timeout: 15_000,
    });
    down = false;
    await noSideScroll();
    assert.equal((await syncs()).length, 1);
  }

  await signIn(operator);
  await walk(1280);
  // Back to the bundled snapshot for the phone walk.
  await pool.query("DELETE FROM location_dictionary_syncs");
  await pool.query(
    "UPDATE countries SET name = 'Ivory Coast' WHERE code = 'CI'",
  );
  await pool.query("UPDATE countries SET retired_at = NULL");
  await pool.query("UPDATE subdivisions SET retired_at = NULL");
  await pool.query(
    "DELETE FROM subdivisions WHERE (country_code, code) IN (SELECT * FROM unnest($1::text[], $2::text[]))",
    [
      added.map(([code]) => code.slice(0, 2)),
      added.map(([code]) => code.slice(3)),
    ],
  );
  await walk(390);

  // Not an admin: the page does not exist. Anonymous: the sign-in page.
  await context.clearCookies();
  await signIn(member);
  const missing = await page.goto(origin + "/admin/dictionary");
  assert.equal(missing.status(), 404);
  await page.goto(origin + "/app");
  assert.equal(
    await page.getByRole("link", { name: "Dictionary", exact: true }).count(),
    0,
  );
  await context.clearCookies();
  await page.goto(origin + "/admin/dictionary");
  assert.equal(new URL(page.url()).pathname, "/identity/login");

  console.log(
    "PASS: /admin/dictionary at 1280px and 390px on the production server: never-synced sentence, Check for updates with its spinner, the preview (CI renamed with the old name struck through, 27 top-level codes added, DE-BY left alone, 3 codes to retire with their names struck through and what uses each in ink-secondary, prefixes with how many are routed, the count line ending with the records the apply will give a pending change, no confirmation for a usual release, a list that scrolls on its own beyond 24rem, focus on the preview), Cancel, a release that also retires a country or region (its warning line in ink-secondary, Apply disabled until the checkbox is ticked, by the box or its label), Apply with its spinner, the success line with the records it bumped, the new version and who applied it, the codes retired, the record printing one bumped and the sync row recording both, Check again up to date, a later release restoring HK-NKT with ISO's name beside the dictionary's, the upstream-failure line, no horizontal scroll; a non-admin gets 404 and no nav item, an anonymous visitor the sign-in page; real server libraries, isolated PostgreSQL and a loopback iso-codes upstream",
  );
})()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await next?.close();
    await new Promise((resolve) => upstream.close(resolve));
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(process.exitCode || 0);
  });
