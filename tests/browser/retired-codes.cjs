/* eslint-disable @typescript-eslint/no-require-imports -- CJS harness patches pg before loading the production Next server. */
// Run after npm run build. Requires PG_TEST_DATABASE_URL and PLAYWRIGHT_MODULE
// (CHROMIUM_EXECUTABLE optional), the same two variables tests/browser/dictionary.cjs reads.
// Epic 10 story 3: codes ISO 3166 no longer lists, on the production server, against an
// isolated random schema holding the bundled seed with HK-NKT, HK-NIS and AQ retired. At
// 1280px, 1024px with the sidebar open, and 390px: the Overview's hint under the record's
// strip; the record's sentence keeping only "N have no location." and its draft tail, with
// the retired count on a line at the top of the prefix list instead, and at 1024px with
// the sidebar open (lg) a masthead that stays 106px (12 unlocated, 9 retired and a draft
// would push it to a third line if the count were back in the sentence); the marks in the
// owner's prefix list; the editor keeping the stored HK-NKT selected and marked while
// offering no other retired code, and re-picking the country, the subdivision (by Enter
// too) or the city clearing nothing below; a change and a clear taking the count down; a
// save that keeps HK-NKT while the city changes; the city and zipcode tables' marks; the
// city form offering valid codes only and refusing a code retired behind its back; the
// administrator's list and editor; no horizontal scroll. Then, nothing retired: no mark,
// no hint, the pickers as before. Last, Replace… (review finding A13) at 1280px and
// 390px, with ISO's HK-KI beside the retired HK-NKT and the record's nine routed prefixes
// on HK-NKT (the first on the private city Kwai Chung and its zipcode 999077, both made in
// HK-NKT), the inactive one too: the toggle on the retired line, Cancel, one picker
// opening on HK-NKT marked, Save waiting for another choice; replacing with Kwai Tsing
// (KI), then clearing, each moving all ten with the city and the zipcode in one save
// (read back from the database: the old city and zipcode gone, new ones in the chosen
// subdivision), the line naming the prefixes, the city and the zipcode, focus on it once
// the toggle has gone, the count, its line and the marks gone, the first prefix still in
// Kwai Chung and 999077, the Locations tables without a mark (the cells on screen: at
// 390px the zipcode table folds its subdivision into the country's cell), and the
// Overview's hint without the retired fact; after the replace its draft prints HK-KI
// beside the city and zipcode. A clear's draft cannot tell the two apart (a retired
// subdivision already prints an empty region), so the stored codes are what that walk
// checks. Then Replace… after review (ticket 4), each case from the production-like
// record: five tabs opened before another moves everything to KI, whose Save ("No prefix
// is on that subdivision any more. Nothing changed."), search, sort, Load more (a row
// of its first page on the same city and zipcode keeping their names) and the list read
// after Refresh from registry (its own request answered with a canned result) draw the
// first prefix with its city and zipcode from the first render that shows it; a search
// typed just before Save that takes over Replace…'s own read (the clock paused, that
// read held), landing rows and names together or, answered 500, leaving the rows and the
// result line as they were; the reload after a confirmed move failing at the list, the
// cities, the zipcodes, an unreadable page or a throw, the line then the
// result and the reload sentence, never "Couldn't tell", the rows unchanged; leaving the
// record while the POST is held, after which nothing is read; and at 390px a merge of a
// long city name and its zipcode, named "999077 (city)", with no side scroll. Finally,
// with Hong Kong itself retired (review
// findings A4 and A8), at 1280px, 1024px and 390px: the Overview's legend reads "Hong
// Kong retired" with its count, the draft prints the first prefix with no location
// at all, and the inspector card pinned from the keyboard titles it "Kwai Chung, Hong
// Kong retired" (the stored city kept, the mark ink-secondary 12px) over that line;
// the ruler, the chip, the strip's label and its live region mark Hong Kong too.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const root = process.cwd();
const locations = require(root + "/seed/locations.json");
const pg = require("pg");
const OriginalPool = pg.Pool;
const schema = "browser_retired_" + randomUUID().replaceAll("-", "");
const database = process.env.PG_TEST_DATABASE_URL;
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const dir = fs.mkdtempSync("/tmp/opencode/retired-browser-");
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
const port = 34463;
const origin = "https://localhost:" + port;
const key = randomBytes(32).toString("base64");
const alpha2 = new Map(locations.countries.map((c) => [c.id, c.alpha2]));
// The seed's 18 HK districts, two of them retired here.
const hongKongCodes = locations.subdivisions.filter(
  (s) => alpha2.get(s.countryId) === "HK",
).length;
const retiredMessage =
  "That country or region or subdivision is retired: ISO 3166 no longer lists it. Reload and choose a current one.";

pg.Pool = class extends OriginalPool {
  constructor(options) {
    super({ ...options, options: `-c search_path=${schema} -c timezone=UTC` });
  }
};
const pool = new pg.Pool({ connectionString: database });
let next, server, browser;
(async () => {
  Object.assign(process.env, {
    NODE_ENV: "production",
    PG_DATABASE_URL: database,
    IDENTITY_ORIGIN: origin,
    IDENTITY_MFA_KEY_ID: "browser",
    IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
    IDENTITY_MAIL_KEY_ID: "browser",
    IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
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
  // A ten-digit number, as 32-bit ASNs are (a private-use one, RFC 6996): it
  // keeps the record's sentence from fitting "12 have no location." on its
  // first line at 1024px beside the open sidebar, which is where a retired
  // clause in the sentence would push the draft tail to a third line.
  const recordId = (
    await pool.query(
      "INSERT INTO user_asns (user_id, as_number) VALUES ($1, 4200000000) RETURNING id",
      [member.id],
    )
  ).rows[0].id;
  // A city and a zipcode the member made while HK-NKT was valid, made again by
  // every reset: Replace… moves them to new rows and deletes these.
  let kwaiChung, kwaiChungZip;
  async function madeInNkt() {
    kwaiChung = (
      await pool.query(
        "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, 'HK', 'NKT', 'Kwai Chung') RETURNING id",
        [member.id],
      )
    ).rows[0].id;
    kwaiChungZip = (
      await pool.query(
        "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1, 'HK', 'NKT', $2, '999077') RETURNING id",
        [member.id, kwaiChung],
      )
    ).rows[0].id;
  }
  // Nine live prefixes on HK-NKT (the first in Kwai Chung), as production's HK
  // record has, an inactive one and one on a valid code.
  async function prefix(cidr, active, subdivision) {
    return (
      await pool.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code, subdivision_code)
         VALUES ($1, $2, $3::cidr, $4, 'HK', $5) RETURNING id`,
        [member.id, recordId, cidr, active, subdivision],
      )
    ).rows[0].id;
  }
  const nkt = [];
  for (let index = 1; index <= 9; index += 1)
    nkt.push(await prefix(`198.18.${index}.0/24`, true, "NKT"));
  const inactive = await prefix("198.18.10.0/24", false, "NKT");
  await prefix("198.18.11.0/24", true, "KKC");
  // Twelve live prefixes with no location yet: the record's sentence then reads
  // "AS4200000000 announces 22 prefixes. 12 have no location. A draft is
  // waiting.", two lines at 1024px beside the open sidebar, as the masthead
  // allows; with "9 use a retired code." in it, it would take three.
  for (let index = 20; index < 32; index += 1)
    await pool.query(
      `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active)
       VALUES ($1, $2, $3::cidr, true)`,
      [member.id, recordId, `198.18.${index}.0/24`],
    );
  // What each walk starts from: HK-NKT and HK-NIS retired (NIS stored
  // nowhere), Antarctica retired, the prefixes as seeded, and the member's
  // only city and zipcode Kwai Chung and 999077 in HK-NKT.
  async function reset() {
    await pool.query("UPDATE subdivisions SET retired_at = NULL");
    await pool.query("UPDATE countries SET retired_at = NULL");
    await pool.query(
      "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code IN ('NKT', 'NIS')",
    );
    await pool.query(
      "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'AQ'",
    );
    await pool.query(
      "UPDATE prefixes SET city_id = NULL, zipcode_id = NULL WHERE user_id = $1",
      [member.id],
    );
    await pool.query("DELETE FROM zipcodes WHERE user_id = $1", [member.id]);
    await pool.query("DELETE FROM cities WHERE user_id = $1", [member.id]);
    await madeInNkt();
    await pool.query(
      `UPDATE prefixes SET country_code = 'HK', subdivision_code = 'NKT',
              city_id = CASE WHEN id = $1 THEN $2::uuid END
        WHERE id = ANY($3::uuid[])`,
      [nkt[0], kwaiChung, [...nkt, inactive]],
    );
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const statusLine = (text) =>
    page.getByRole("status").filter({ hasText: text });
  const row = (text) => page.getByRole("row").filter({ hasText: text });
  // The owner's list: Network, State, Last seen, Location, Actions. On a phone
  // the state rides in the location cell, so it is left out here.
  const locationOf = async (cidr) =>
    (await row(cidr).locator("td").nth(3).innerText())
      .replace(/^Inactive\s*/, "")
      .trim();
  // The text of a row's cells as a person sees them: a hidden cell is skipped,
  // where `innerText` on it alone would still read its text.
  const shownCells = (locator) =>
    locator
      .locator("td")
      .evaluateAll((cells) =>
        cells
          .filter((cell) => getComputedStyle(cell).display !== "none")
          .map((cell) => cell.innerText.replace(/\s+/g, " ").trim()),
      );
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
  // The mark and the hint: ink-secondary, never red; the mark is 12px and in
  // the text face, even beside a mono code.
  async function looks(locator) {
    return locator.evaluate((node) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted-foreground)";
      node.parentElement.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(node);
      return {
        secondary: style.color === expected,
        size: style.fontSize,
        textFace:
          style.fontFamily === getComputedStyle(document.body).fontFamily,
      };
    });
  }
  // The one picker list open at a time. By role, so a closed list, which waits
  // hidden beside its picker, is never found.
  const openList = () => page.getByRole("listbox");
  // A picker's whole list, read and closed again.
  async function options(trigger) {
    await trigger.click();
    const list = openList();
    await list.getByRole("option").first().waitFor();
    // A row's label and its mark are separate boxes, so their text is joined
    // back into one line.
    const labels = (await list.getByRole("option").allInnerTexts()).map(
      (text) => text.replace(/\s+/g, " ").trim(),
    );
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    return labels;
  }
  async function choose(trigger, name) {
    await trigger.click();
    const list = openList();
    await list.getByRole("option").first().waitFor();
    // The country list is searched, as a person would; the search box has the
    // focus as the list opens.
    if ((await list.getByRole("option").count()) > 40)
      await page.keyboard.type(name);
    await list.getByRole("option", { name, exact: true }).click();
    await trigger.filter({ hasText: name }).waitFor();
  }
  // Choosing the row that is already chosen: the list only closes.
  async function repick(trigger, name) {
    await trigger.click();
    const list = openList();
    await list.getByRole("option").first().waitFor();
    if ((await list.getByRole("option").count()) > 40)
      await page.keyboard.type(name);
    await list.getByRole("option", { name, exact: true }).click();
    await list.waitFor({ state: "detached" });
  }
  const retiredOnes = (labels) =>
    labels.filter((label) => /retired/.test(label));
  // The retired count at the top of the owner's prefix list.
  const retiredLine = (count) =>
    page.getByText(
      count === 1
        ? "1 prefix uses a retired code"
        : `${count} prefixes use a retired code`,
      { exact: true },
    );
  // The record's sentence speaks of locations and drafts, never of retired
  // codes: their count heads the list, above the rows it marks.
  async function countHeadsTheList(count) {
    const line = retiredLine(count);
    await line.waitFor();
    assert.doesNotMatch(await heading().innerText(), /retired/);
    assert.deepEqual(await looks(line), {
      secondary: true,
      size: "12px",
      textFace: true,
    });
    const box = await line.boundingBox();
    const table = await page.locator("table").first().boundingBox();
    assert.ok(
      box.y + box.height <= table.y,
      `the retired count is not above the list: ${box.y + box.height} > ${table.y}`,
    );
  }
  // The masthead is 106px high while the sentence takes two lines beside a
  // one-line note; a third line would add 39px. Walked at 1280px and at
  // 1024px with the sidebar open (lg). Layout can land a hair off the whole
  // pixel, so the height is rounded.
  async function mastheadHolds(width) {
    if (width < 768) return;
    const height = await heading().evaluate(
      (h1) => h1.closest("header").getBoundingClientRect().height,
    );
    assert.equal(
      Math.round(height),
      106,
      `the masthead is ${height}px at ${width}px: "${await heading().innerText()}"`,
    );
  }

  async function walk(width) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });

    // The Overview: the hint under the record's strip.
    await page.goto(origin + "/app");
    const hint = page.getByText(
      "12 prefixes have no location · 9 prefixes use a retired code",
      { exact: true },
    );
    await hint.waitFor();
    assert.deepEqual(await looks(hint), {
      secondary: true,
      size: "12px",
      textFace: true,
    });
    await noSideScroll();

    // The record: a sentence of two lines at most and the retired count at
    // the top of its list, then the marks in the list. The masthead check
    // that matters runs at 1024px with the sidebar open (lg).
    await page.goto(origin + "/manage/asns/" + recordId);
    await heading().filter({ hasText: "12 have no location." }).waitFor();
    if (width === 1024)
      assert.equal(
        await page
          .locator("aside")
          .evaluate((sidebar) => sidebar.getBoundingClientRect().width),
        216,
      );
    await mastheadHolds(width);
    // At 768px beside the open sidebar the sentence's column is about 440px:
    // the sentence drops to the phone's 27px there (DESIGN.md Typography) and
    // is back to 30px once the column is 560px or wider, as at 1024px.
    if (width === 1024) {
      const size = () =>
        heading().evaluate((h1) => getComputedStyle(h1).fontSize);
      assert.equal(await size(), "30px");
      await page.setViewportSize({ width: 768, height: 900 });
      assert.equal(
        await page
          .locator("aside")
          .evaluate((sidebar) => sidebar.getBoundingClientRect().width),
        216,
      );
      assert.equal(await size(), "27px");
      // Every clause may wrap: a no-wrap clause is what pushed the sentence
      // to a third line here (the fixture's 10-digit ASN takes three anyway).
      assert.deepEqual(
        await heading().evaluate((h1) =>
          [h1, ...h1.querySelectorAll("*")]
            .filter((el) => getComputedStyle(el).whiteSpace === "nowrap")
            .map((el) => el.textContent),
        ),
        [],
      );
      await noSideScroll();
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await size(), "30px");
    }
    assert.equal(
      (await heading().innerText()).replace(/\s+/g, " ").trim(),
      "AS4200000000 announces 22 prefixes. 12 have no location. A draft is waiting.",
    );
    await row("198.18.1.0/24").waitFor();
    await countHeadsTheList(9);
    assert.equal(
      await locationOf("198.18.1.0/24"),
      "Hong Kong · NKT retired · Kwai Chung",
    );
    // An inactive prefix is marked where it is shown, though it is not counted.
    assert.equal(await locationOf("198.18.10.0/24"), "Hong Kong · NKT retired");
    assert.equal(await locationOf("198.18.11.0/24"), "Hong Kong · KKC");
    const mark = row("198.18.1.0/24")
      .locator("td")
      .nth(3)
      .getByText("retired", { exact: true });
    assert.deepEqual(await looks(mark), {
      secondary: true,
      size: "12px",
      textFace: true,
    });
    await noSideScroll();

    // The editor keeps the stored HK-NKT selected and marked, and offers no
    // other retired code; the country list has no retired country.
    await button("Edit location of 198.18.1.0/24").click();
    const first = (level) => page.locator(`#prefix-${nkt[0]}-${level}`);
    await first("subdivision")
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    assert.equal((await first("country").innerText()).trim(), "Hong Kong");
    assert.equal((await first("city").innerText()).trim(), "Kwai Chung");
    // The picker's mark is its own ink-secondary 12px element after the label,
    // in the field and in the list, and a screen reader hears no dot.
    const markLooks = { secondary: true, size: "12px", textFace: true };
    const fieldMark = first("subdivision").getByText("· retired", {
      exact: true,
    });
    assert.deepEqual(await looks(fieldMark), markLooks);
    await first("subdivision").click();
    const storedRow = openList().getByRole("option", {
      name: "Kwai Tsing District (NKT) retired",
    });
    assert.deepEqual(
      await looks(storedRow.getByText("· retired", { exact: true })),
      markLooks,
    );
    await page.keyboard.press("Escape");
    await openList().waitFor({ state: "detached" });
    // Too narrow for the label, the field cuts the label and keeps the mark.
    const squeezed = await first("subdivision").evaluate((trigger) => {
      trigger.style.width = "140px";
      const [label, mark] = trigger.firstElementChild.children;
      const field = trigger.getBoundingClientRect();
      const box = mark.getBoundingClientRect();
      const result = {
        labelCut: label.scrollWidth > label.clientWidth,
        markWhole:
          box.width > 0 &&
          box.right <= field.right &&
          mark.scrollWidth <= mark.clientWidth + 1 &&
          getComputedStyle(mark).flexShrink === "0",
      };
      trigger.style.width = "";
      return result;
    });
    assert.deepEqual(squeezed, { labelCut: true, markWhole: true });
    const offered = await options(first("subdivision"));
    assert.deepEqual(retiredOnes(offered), [
      "Kwai Tsing District (NKT) · retired",
    ]);
    assert.ok(!offered.some((label) => label.includes("(NIS)")));
    // No subdivision, the 16 valid districts and the stored one.
    assert.equal(offered.length, 1 + (hongKongCodes - 2) + 1);
    const countries = await options(first("country"));
    assert.ok(countries.includes("Hong Kong"));
    assert.ok(!countries.some((label) => label.startsWith("Antarctica")));
    assert.deepEqual(retiredOnes(countries), []);
    await noSideScroll();

    // Choosing what is already chosen only closes the list: re-picking Hong
    // Kong keeps the stored HK-NKT, which would otherwise leave the list for
    // good, and its city; re-picking the subdivision, by mouse or by Enter on
    // the row the list opens on, or the city clears nothing below them either.
    const levels = async () => {
      const shown = {};
      for (const level of ["country", "subdivision", "city", "zipcode"])
        shown[level] = (await first(level).innerText())
          .replace(/\s+/g, " ")
          .trim();
      return shown;
    };
    await choose(first("zipcode"), "999077");
    const chosen = {
      country: "Hong Kong",
      subdivision: "Kwai Tsing District (NKT) · retired",
      city: "Kwai Chung",
      zipcode: "999077",
    };
    assert.deepEqual(await levels(), chosen);
    await repick(first("country"), "Hong Kong");
    assert.deepEqual(await levels(), chosen);
    await repick(first("subdivision"), "Kwai Tsing District (NKT) retired");
    assert.deepEqual(await levels(), chosen);
    await first("subdivision").click();
    const highlighted = openList()
      .getByRole("option")
      .and(page.locator("[data-highlighted]"));
    await highlighted.waitFor();
    assert.equal(
      (await highlighted.innerText()).replace(/\s+/g, " ").trim(),
      "Kwai Tsing District (NKT) · retired",
    );
    await page.keyboard.press("Enter");
    await openList().waitFor({ state: "detached" });
    assert.deepEqual(await levels(), chosen);
    await repick(first("city"), "Kwai Chung");
    assert.deepEqual(await levels(), chosen);
    await noSideScroll();

    // Change it: the stored code leaves the list, its city and zipcode go with
    // it, and the save takes one off the count at the top of the list.
    await choose(first("subdivision"), "Kowloon City (KKC)");
    assert.ok(
      !(await options(first("subdivision"))).some((label) =>
        label.includes("(NKT)"),
      ),
    );
    assert.equal((await first("city").innerText()).trim(), "No city");
    assert.equal((await first("zipcode").innerText()).trim(), "No zipcode");
    await button("Save location").click();
    await statusLine("198.18.1.0/24 location saved.").waitFor();
    assert.equal(await locationOf("198.18.1.0/24"), "Hong Kong · KKC");
    await countHeadsTheList(8);

    // Clear one: another off, and it joins the unlocated in the sentence.
    await button("Clear location of 198.18.2.0/24").click();
    await statusLine("198.18.2.0/24 location saved.").waitFor();
    assert.equal(await locationOf("198.18.2.0/24"), "No location");
    await heading().filter({ hasText: "13 have no location." }).waitFor();
    await countHeadsTheList(7);
    await mastheadHolds(width);

    // Keep it while the city changes: allowed, still marked, still counted.
    await button("Edit location of 198.18.3.0/24").click();
    const third = (level) => page.locator(`#prefix-${nkt[2]}-${level}`);
    await third("subdivision")
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    await choose(third("city"), "Kwai Chung");
    await noSideScroll();
    await button("Save location").click();
    await statusLine("198.18.3.0/24 location saved.").waitFor();
    assert.equal(
      await locationOf("198.18.3.0/24"),
      "Hong Kong · NKT retired · Kwai Chung",
    );
    await page.goto(origin + "/app");
    await page
      .getByText(
        "13 prefixes have no location · 7 prefixes use a retired code",
        {
          exact: true,
        },
      )
      .waitFor();
    await noSideScroll();

    // Cities and zipcodes: the marks in both tables, and a form that offers
    // only valid codes.
    await page.goto(origin + "/manage/locations");
    // The zipcode's row names the city too.
    const cityRow = row("Kwai Chung").filter({ hasNotText: "999077" });
    await cityRow.waitFor();
    assert.equal(
      (await cityRow.locator("td").nth(1).innerText()).trim(),
      "Hong Kong",
    );
    assert.equal(
      (await cityRow.locator("td").nth(2).innerText()).trim(),
      "NKT retired",
    );
    assert.deepEqual(
      await looks(
        cityRow.locator("td").nth(2).getByText("retired", { exact: true }),
      ),
      { secondary: true, size: "12px", textFace: true },
    );
    assert.equal(
      (await row("999077").locator("td").nth(2).innerText()).trim(),
      "NKT retired",
    );
    const city = (level) => page.locator(`#city-${level}`);
    const formCountries = await options(city("country"));
    assert.ok(!formCountries.some((label) => label.startsWith("Antarctica")));
    await choose(city("country"), "Hong Kong");
    const formSubdivisions = await options(city("subdivision"));
    // No subdivision and the 16 valid districts: a new city has nothing stored.
    assert.equal(formSubdivisions.length, 1 + (hongKongCodes - 2));
    assert.deepEqual(retiredOnes(formSubdivisions), []);
    assert.ok(!formSubdivisions.some((label) => /\((NKT|NIS)\)/.test(label)));
    // A code retired behind this tab's back is refused with its own sentence.
    await choose(city("subdivision"), "Kowloon City (KKC)");
    await page.locator("#city-name").fill("Stale Tab");
    await pool.query(
      "UPDATE subdivisions SET retired_at = clock_timestamp() WHERE country_code = 'HK' AND code = 'KKC'",
    );
    await button("Add city").click();
    await statusLine(retiredMessage).waitFor();
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM cities WHERE name = 'Stale Tab'",
        )
      ).rows[0].n,
      0,
    );
    await pool.query(
      "UPDATE subdivisions SET retired_at = NULL WHERE country_code = 'HK' AND code = 'KKC'",
    );
    await noSideScroll();

    // The administrator's list marks it too, and their editor keeps it.
    await context.clearCookies();
    await signIn(operator);
    await page.goto(origin + "/admin/users");
    await row(member.email).getByRole("button", { name: "Inspect" }).click();
    const adminRow = row("198.18.3.0/24");
    await adminRow.waitFor();
    // Network, ASN, Location, Actions.
    assert.equal(
      (await adminRow.locator("td").nth(2).innerText()).trim(),
      "Hong Kong · NKT retired · Kwai Chung",
    );
    assert.equal(
      (await row("198.18.1.0/24").locator("td").nth(2).innerText()).trim(),
      "Hong Kong · KKC",
    );
    await button("Edit location of 198.18.3.0/24").click();
    const admin = (level) => page.locator(`#admin-prefix-${nkt[2]}-${level}`);
    await admin("subdivision")
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    assert.deepEqual(retiredOnes(await options(admin("subdivision"))), [
      "Kwai Tsing District (NKT) · retired",
    ]);
    await noSideScroll();
    await button("Save location").click();
    await statusLine("198.18.3.0/24 location saved and audited.").waitFor();
    await noSideScroll();
    await context.clearCookies();
    await signIn(member);
  }

  await signIn(member);
  for (const width of [1280, 1024, 390]) {
    await reset();
    await walk(width);
  }

  // Nothing retired: no mark, no hint, the pickers as before.
  await pool.query("UPDATE subdivisions SET retired_at = NULL");
  await pool.query("UPDATE countries SET retired_at = NULL");
  await page.goto(origin + "/app");
  await page
    .getByText("13 prefixes have no location", { exact: true })
    .waitFor();
  assert.equal(await page.getByText(/retired/).count(), 0);
  await page.goto(origin + "/manage/asns/" + recordId);
  await row("198.18.4.0/24").waitFor();
  assert.equal(await locationOf("198.18.4.0/24"), "Hong Kong · NKT");
  assert.equal(await page.getByText(/retired/).count(), 0);
  await button("Edit location of 198.18.4.0/24").click();
  const fourth = (level) => page.locator(`#prefix-${nkt[3]}-${level}`);
  await fourth("subdivision")
    .filter({ hasText: "Kwai Tsing District (NKT)" })
    .waitFor();
  const allOffered = await options(fourth("subdivision"));
  assert.equal(allOffered.length, 1 + hongKongCodes);
  assert.deepEqual(retiredOnes(allOffered), []);

  // Replace… (review finding A13): one save moves every prefix of the record
  // on HK-NKT, with the private city and zipcode they use. ISO's Kwai Tsing
  // (KI) sits beside the retired GeoNames code, as production has it after
  // 4.20.1. The first prefix is on Kwai Chung and its zipcode 999077, both
  // made in HK-NKT, as production's record is on its private city; the
  // inactive one on HK-NKT moves too, but prints no line.
  await pool.query(
    "INSERT INTO subdivisions (country_code, code, name) VALUES ('HK', 'KI', 'Kwai Tsing')",
  );
  async function productionLike() {
    await reset();
    await pool.query("UPDATE prefixes SET zipcode_id = $2 WHERE id = $1", [
      nkt[0],
      kwaiChungZip,
    ]);
  }
  // `stored` is the subdivision every moved prefix, the city and the zipcode
  // must hold afterwards, read from the database; `location` how the list
  // shows a moved prefix with neither; `line` a draft line only the move can
  // print, if any.
  async function replaceWalk(width, choice, result, location, stored, line) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(origin + "/manage/asns/" + recordId);
    await row("198.18.1.0/24").waitFor();
    await countHeadsTheList(9);
    // The toggle on the retired line opens the panel; Cancel closes it with
    // nothing changed.
    const toggle = button("Replace…");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    const picker = page.getByRole("combobox", {
      name: "Hong Kong · NKT retired",
      exact: true,
    });
    await picker
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await button("Cancel").click();
    await picker.waitFor({ state: "detached" });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await countHeadsTheList(9);
    // One picker, for the one retired subdivision the record uses (HK-NIS is
    // retired too, but stored nowhere), opening on HK-NKT itself, marked; Save
    // waits for another choice.
    await toggle.click();
    await picker
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    assert.equal(
      await page.locator('[role="combobox"][id^="retired-"]').count(),
      1,
    );
    assert.equal(await button("Save").isDisabled(), true);
    // It offers No subdivision and the current districts, KI among them, and
    // no retired code but the one it replaces.
    const offered = await options(picker);
    assert.equal(offered[0], "No subdivision");
    assert.ok(offered.includes("Kwai Tsing (KI)"));
    assert.deepEqual(retiredOnes(offered), [
      "Kwai Tsing District (NKT) · retired",
    ]);
    // No subdivision, the 17 valid districts and the one it replaces.
    assert.equal(offered.length, 1 + (hongKongCodes + 1 - 2) + 1);
    await choose(picker, choice);
    assert.equal(await button("Save").isDisabled(), false);
    await noSideScroll();
    await button("Save").click();
    // The result in ink-secondary, never red, under the line it replaces.
    const status = statusLine(result);
    await status.waitFor();
    assert.equal((await status.innerText()).trim(), result);
    assert.equal((await looks(status)).secondary, true);
    // Every prefix that was on HK-NKT holds the new code: the nine routed
    // ones and the inactive one, all still in Hong Kong.
    assert.deepEqual(
      (
        await pool.query(
          `SELECT DISTINCT country_code, subdivision_code FROM prefixes
            WHERE id = ANY($1::uuid[])`,
          [[...nkt, inactive]],
        )
      ).rows,
      [{ country_code: "HK", subdivision_code: stored }],
    );
    // The city and the zipcode moved with them: new rows in the chosen
    // subdivision, under the first prefix still, and the old ones gone.
    assert.deepEqual(
      (
        await pool.query(
          `SELECT c.name, c.subdivision_code AS city_subdivision,
                  z.code, z.subdivision_code AS zipcode_subdivision,
                  z.city_id = c.id AS zipcode_in_city,
                  c.id = $2 AS old_city, z.id = $3 AS old_zipcode
             FROM prefixes p
             JOIN cities c ON c.id = p.city_id
             JOIN zipcodes z ON z.id = p.zipcode_id
            WHERE p.id = $1`,
          [nkt[0], kwaiChung, kwaiChungZip],
        )
      ).rows,
      [
        {
          name: "Kwai Chung",
          city_subdivision: stored,
          code: "999077",
          zipcode_subdivision: stored,
          zipcode_in_city: true,
          old_city: false,
          old_zipcode: false,
        },
      ],
    );
    assert.deepEqual(
      (
        await pool.query(
          `SELECT (SELECT count(*)::int FROM cities WHERE user_id = $1) AS cities,
                  (SELECT count(*)::int FROM zipcodes WHERE user_id = $1) AS zipcodes`,
          [member.id],
        )
      ).rows[0],
      { cities: 1, zipcodes: 1 },
    );
    // The panel folds, the count and its line go, and the list reads again
    // without a mark: every prefix on the code moved, the inactive one too.
    await picker.waitFor({ state: "detached" });
    await retiredLine(9).waitFor({ state: "detached" });
    await page
      .locator("table")
      .getByText("retired", { exact: true })
      .first()
      .waitFor({ state: "detached" });
    assert.equal(await button("Replace…").count(), 0);
    // The toggle went with the last marked row, so focus is on the result.
    await page.waitForFunction(
      (text) => document.activeElement?.textContent?.trim() === text,
      result,
    );
    // The first prefix keeps its city and zipcode, read again under their
    // new ids.
    assert.equal(
      await locationOf("198.18.1.0/24"),
      `${location} · Kwai Chung · 999077`,
    );
    for (const cidr of ["198.18.9.0/24", "198.18.10.0/24"])
      assert.equal(await locationOf(cidr), location, cidr);
    assert.equal(await locationOf("198.18.11.0/24"), "Hong Kong · KKC");
    assert.equal(await page.getByText(/retired/).count(), 0);
    await noSideScroll();
    // Locations lists the city and the zipcode once each, in the chosen
    // subdivision ("—" after a clear) and without a mark, the zipcode still
    // under the city. Only the cells on screen count: in a zipcode table
    // narrower than 27rem (390px) the Subdivision column is hidden and the
    // subdivision follows the country or region in its cell.
    await page.goto(origin + "/manage/locations");
    const cityRow = row("Kwai Chung").filter({ hasNotText: "999077" });
    await cityRow.waitFor();
    assert.equal(await cityRow.count(), 1);
    assert.deepEqual(await shownCells(cityRow), [
      "Kwai Chung",
      "Hong Kong",
      stored ?? "—",
      "Delete",
    ]);
    const zipcodeRow = row("999077");
    assert.equal(await zipcodeRow.count(), 1);
    const zipcodeCells = await shownCells(zipcodeRow);
    const folded = zipcodeCells.length === 4;
    if (width < 768) assert.ok(folded, "390px shows the Subdivision column");
    assert.deepEqual(
      zipcodeCells,
      folded
        ? [
            "999077",
            stored ? `Hong Kong · ${stored}` : "Hong Kong",
            "Kwai Chung",
            "Delete",
          ]
        : ["999077", "Hong Kong", stored ?? "—", "Kwai Chung", "Delete"],
    );
    assert.equal(await page.getByText(/retired/).count(), 0);
    await noSideScroll();
    // The Overview: the record's hint keeps its unlocated prefixes only, and
    // after a replace its draft prints the region the move chose.
    await page.goto(origin + "/app");
    await page
      .getByText("12 prefixes have no location", { exact: true })
      .waitFor();
    assert.equal(await page.getByText(/use a retired code/).count(), 0);
    if (line) await page.getByText(line, { exact: true }).waitFor();
    await noSideScroll();
  }
  for (const width of [1280, 390]) {
    await productionLike();
    await replaceWalk(
      width,
      "Kwai Tsing (KI)",
      "Moved 10 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI).",
      "Hong Kong · KI",
      "KI",
      "198.18.1.0/24,HK,HK-KI,Kwai Chung,999077",
    );
    await productionLike();
    // Cleared, the draft prints what HK-NKT printed while retired.
    await replaceWalk(
      width,
      "No subdivision",
      "Removed the subdivision from 10 prefixes, 1 city and 1 zipcode.",
      "Hong Kong",
      null,
      null,
    );
  }

  /*
   * Replace… after review (ticket 4): a row is never drawn without the names
   * of its city and zipcode, whichever read of the list brings it and
   * whichever tab moved them; once the server has answered, the line starts
   * with the result whatever fails after it; leaving the page stops the move's
   * reads. Each case starts from the production-like record and drives tabs
   * of its own, so these helpers take the tab.
   */
  const record = origin + "/manage/asns/" + recordId;
  const namedBefore = "Hong Kong · NKT retired · Kwai Chung · 999077";
  const namedAfter = "Hong Kong · KI · Kwai Chung · 999077";
  const movedToKi =
    "Moved 10 prefixes, 1 city and 1 zipcode to Kwai Tsing (KI).";
  const reloadFailed =
    "The list could not be reloaded; reload the page to see it.";
  const rowOn = (tab, text) => tab.getByRole("row").filter({ hasText: text });
  const locationCell = (tab, cidr) => rowOn(tab, cidr).locator("td").nth(3);
  const locationOn = async (tab, cidr) =>
    (await locationCell(tab, cidr).innerText())
      .replace(/^Inactive\s*/, "")
      .trim();
  // The tab's list with no mark left: the read after the move has landed.
  const marksGone = (tab) =>
    tab
      .locator("table")
      .getByText("retired", { exact: true })
      .first()
      .waitFor({ state: "detached" });
  // Replace… open on HK-NKT with `choice` picked; Save is the caller's.
  async function replaceTo(tab, choice) {
    await tab.getByRole("button", { name: "Replace…", exact: true }).click();
    const picker = tab.getByRole("combobox", {
      name: "Hong Kong · NKT retired",
      exact: true,
    });
    await picker
      .filter({ hasText: "Kwai Tsing District (NKT) · retired" })
      .waitFor();
    await picker.click();
    const list = tab.getByRole("listbox");
    await list.getByRole("option").first().waitFor();
    await list.getByRole("option", { name: choice, exact: true }).click();
    await picker.filter({ hasText: choice }).waitFor();
  }
  // Every text the first prefix's location cell shows from now on, once per
  // change. A render that drew the row without its names would be seen: the
  // observer runs after each change to the table.
  async function watchFirst(tab) {
    await tab.evaluate(() => {
      const seen = [];
      window.firstSeen = seen;
      const look = () => {
        for (const row of document.querySelectorAll("tr")) {
          const cells = row.querySelectorAll("td");
          if (cells.length < 4) continue;
          if (cells[0].textContent.trim() !== "198.18.1.0/24") continue;
          const text = cells[3].innerText.replace(/^Inactive\s*/, "").trim();
          if (seen[seen.length - 1] !== text) seen.push(text);
        }
      };
      new MutationObserver(look).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      look();
    });
  }
  const firstSeen = (tab) => tab.evaluate(() => window.firstSeen);
  const listPath = `/api/manage/asns/${recordId}/prefixes`;
  const unavailable = {
    status: 500,
    contentType: "application/json",
    body: JSON.stringify({ code: "unavailable", message: "Unavailable." }),
  };
  // Replace… ends when the search box is back.
  const moveOver = (tab) =>
    tab.locator("#prefix-search:not([disabled])").waitFor();

  // Another tab moved first (repro 1): five tabs open on the record before
  // this one moves everything to KI. One saves Replace… and finds nothing,
  // one searches, one sorts, one loads more and one refreshes from the
  // registry; each of their reads brings rows whose city and zipcode are new
  // to that tab, and each draws them with their names, from the first render
  // that shows them.
  async function otherTabMovedFirst() {
    await productionLike();
    // A row on the Load more tab's first page on the same city and zipcode:
    // the page Load more adds must not take their names from it.
    await pool.query(
      "UPDATE prefixes SET city_id = $2, zipcode_id = $3 WHERE id = $1",
      [inactive, kwaiChung, kwaiChungZip],
    );
    const tabs = [];
    try {
      for (let index = 0; index < 5; index += 1)
        tabs.push(await context.newPage());
      const [saving, searching, sorting, loading, refreshing] = tabs;
      // Twenty rows a page, the highest network first: the first prefix is on
      // the second page, which Load more reads after the move.
      await loading.route(
        (url) => url.pathname === listPath,
        (route) => {
          const url = new URL(route.request().url());
          url.searchParams.set("limit", "20");
          return route.continue({ url: url.toString() });
        },
      );
      // No refresh runs and the registry is never asked: the page's own sync
      // request gets a canned result (every network unchanged). What is
      // tested is the read of the list that follows, as after any refresh.
      await refreshing.route(
        (url) => url.pathname === `/api/manage/asns/${recordId}/prefix-sync`,
        (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              code: 0,
              message: "Prefixes refreshed.",
              data: {
                sync: { added: 0, refreshed: 0, deactivated: 0, unchanged: 23 },
              },
            }),
          }),
      );
      for (const tab of tabs) {
        if (tab === loading) {
          await tab.goto(`${record}?sort=-network`);
          await locationCell(tab, "198.18.10.0/24")
            .filter({ hasText: namedBefore })
            .waitFor();
          assert.equal(await rowOn(tab, "198.18.1.0/24").count(), 0);
        } else {
          await tab.goto(record);
          await locationCell(tab, "198.18.1.0/24")
            .filter({ hasText: namedBefore })
            .waitFor();
        }
        await watchFirst(tab);
      }
      await page.goto(record);
      await replaceTo(page, "Kwai Tsing (KI)");
      await button("Save").click();
      await statusLine(movedToKi).waitFor();
      await replaceTo(saving, "Kwai Tsing (KI)");
      await saving.getByRole("button", { name: "Save", exact: true }).click();
      await saving
        .getByRole("status")
        .filter({
          hasText:
            "No prefix is on that subdivision any more. Nothing changed.",
        })
        .waitFor();
      await searching.locator("#prefix-search").fill("198.18.1.");
      await sorting
        .getByRole("button", { name: "Location", exact: true })
        .click();
      await loading
        .getByRole("button", { name: "Load more", exact: true })
        .click();
      await refreshing
        .getByRole("button", { name: "Refresh from registry", exact: true })
        .click();
      await refreshing
        .getByRole("status")
        .filter({ hasText: "Registry refresh: 0 added" })
        .waitFor();
      const shown = [];
      const seen = [];
      for (const tab of tabs) {
        // The rows Load more added sit under the first page's, which keep
        // the marks they were drawn with.
        if (tab === loading) await rowOn(tab, "198.18.1.0/24").waitFor();
        else await marksGone(tab);
        shown.push(await locationOn(tab, "198.18.1.0/24"));
        seen.push(await firstSeen(tab));
      }
      assert.deepEqual(
        shown,
        tabs.map(() => namedAfter),
      );
      assert.deepEqual(
        seen,
        tabs.map((tab) =>
          tab === loading ? [namedAfter] : [namedBefore, namedAfter],
        ),
      );
      // Load more added the entries it read to those the first page names:
      // that row keeps the names it was drawn with.
      assert.equal(await locationOn(loading, "198.18.10.0/24"), namedBefore);
    } finally {
      for (const tab of tabs) await tab.close();
    }
  }

  // A search takes over Replace…'s own read of the list (repro 2): typed
  // just before Save, its pause (150ms) runs out only after the move's read
  // has gone out, which is held. The tab has a context of its own, as its
  // clock stands still meanwhile. When the search lands, its rows come with
  // their names; when it fails, the rows on screen keep theirs, the list
  // says it failed, and the result line stays as it was.
  async function searchTakesOver(searchAnswer) {
    await productionLike();
    const own = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 900 },
    });
    try {
      await own.addCookies([
        { name: "geofeed_pg_session", value: member.token, url: origin },
      ]);
      await own.clock.install();
      const tab = await own.newPage();
      await tab.goto(record);
      await locationCell(tab, "198.18.1.0/24")
        .filter({ hasText: namedBefore })
        .waitFor();
      await watchFirst(tab);
      await replaceTo(tab, "Kwai Tsing (KI)");
      let held;
      let seen;
      const moveRead = new Promise((resolve) => (seen = resolve));
      let reads = 0;
      await tab.route(
        (url) => url.pathname === listPath,
        async (route) => {
          reads += 1;
          if (reads === 1) {
            held = route;
            seen();
          } else if (searchAnswer === 500) await route.fulfill(unavailable);
          else await route.continue();
        },
      );
      await tab.clock.pauseAt((await tab.evaluate(() => Date.now())) + 1000);
      await tab.locator("#prefix-search").fill("198.18.");
      await tab.getByRole("button", { name: "Save", exact: true }).click();
      await moveRead;
      await tab.clock.runFor(200);
      if (searchAnswer === 500)
        await tab
          .getByRole("status")
          .filter({ hasText: "Something went wrong. Try again in a moment." })
          .waitFor();
      else await marksGone(tab);
      await held.continue();
      await moveOver(tab);
      await tab.clock.resume();
      const line = tab.getByRole("status").filter({ hasText: movedToKi });
      assert.equal((await line.innerText()).trim(), movedToKi);
      const shown = searchAnswer === 500 ? namedBefore : namedAfter;
      assert.equal(await locationOn(tab, "198.18.1.0/24"), shown);
      assert.deepEqual(
        await firstSeen(tab),
        searchAnswer === 500 ? [namedBefore] : [namedBefore, namedAfter],
      );
      assert.equal(await tab.getByText(/Couldn't tell/).count(), 0);
    } finally {
      await own.close();
    }
  }

  // The move went through, and then the list could not be read again (repro
  // 3): its rows answered 500, the owner's cities or zipcodes answered 500,
  // a page came back that is not a page of rows, or a step after the answer
  // threw. The throw is the list's own bookkeeping, which reads the scroll
  // position of a sorted list as its rows go in: armed as the list is read,
  // it throws once and steps aside. The line is the result and the reload
  // sentence, and the rows on screen keep their names.
  async function reloadFails(what) {
    await productionLike();
    await page.goto(what === "throw" ? `${record}?sort=location` : record);
    await locationCell(page, "198.18.1.0/24")
      .filter({ hasText: namedBefore })
      .waitFor();
    await watchFirst(page);
    await replaceTo(page, "Kwai Tsing (KI)");
    const reads =
      what === "cities" || what === "zipcodes"
        ? (url) => url.pathname === `/api/manage/${what}`
        : (url) => url.pathname === listPath;
    await page.route(reads, async (route) => {
      if (what !== "throw")
        return route.fulfill(
          what === "page"
            ? {
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                  code: 0,
                  message: "Prefixes",
                  data: { prefixes: [null], nextAfter: null },
                }),
              }
            : unavailable,
        );
      await page.evaluate(() => {
        const shown = Object.getOwnPropertyDescriptor(window, "scrollY");
        Object.defineProperty(window, "scrollY", {
          configurable: true,
          get() {
            if (shown) Object.defineProperty(window, "scrollY", shown);
            else delete window.scrollY;
            throw new Error("A step after the answer failed.");
          },
        });
      });
      return route.continue();
    });
    try {
      await button("Save").click();
      // The line the move ends on, whichever it is.
      const line = page
        .getByRole("status")
        .filter({ hasText: /^(Moved|Couldn't tell)/ });
      await line.waitFor();
      await moveOver(page);
      assert.equal(
        (await line.innerText()).trim(),
        `${movedToKi} ${reloadFailed}`,
        what,
      );
      assert.equal(await locationOf("198.18.1.0/24"), namedBefore, what);
      assert.deepEqual(await firstSeen(page), [namedBefore], what);
      assert.equal(await page.getByText(/Couldn't tell/).count(), 0, what);
    } finally {
      await page.unroute(reads);
    }
  }

  // Leaving the record while the move is out (repro 4): the answer still
  // comes back to the page's script, which reads nothing more for a page
  // nobody sees: no cities, no zipcodes, no list.
  async function leaveMidMove() {
    await productionLike();
    await page.goto(record);
    await row("198.18.1.0/24").waitFor();
    await replaceTo(page, "Kwai Tsing (KI)");
    const movePath = `${listPath}/retired-subdivision`;
    const moving = (url) => url.pathname === movePath;
    let release;
    const released = new Promise((resolve) => (release = resolve));
    let posted;
    const sent = new Promise((resolve) => (posted = resolve));
    await page.route(moving, async (route) => {
      posted();
      await released;
      await route.continue();
    });
    const after = [];
    const watch = (request) => {
      const { pathname } = new URL(request.url());
      if (
        [listPath, "/api/manage/cities", "/api/manage/zipcodes"].includes(
          pathname,
        )
      )
        after.push(pathname);
    };
    try {
      await button("Save").click();
      await sent;
      // Inside the app, so the page's script lives on.
      await page
        .locator("aside")
        .getByRole("link", { name: "Overview", exact: true })
        .click();
      await page.waitForURL(origin + "/app");
      await page.locator("#prefix-search").waitFor({ state: "detached" });
      page.on("request", watch);
      const answered = page.waitForResponse((response) =>
        moving(new URL(response.url())),
      );
      release();
      assert.equal((await answered).status(), 200);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.deepEqual(after, []);
    } finally {
      page.off("request", watch);
      await page.unroute(moving);
    }
  }

  // A long name with nowhere to break (an owner may store 120 characters),
  // merged with its zipcode at 390px: the line names the zipcode by its old
  // city, as every merged zipcode with a city is named, and the page does
  // not scroll sideways.
  async function longNameMerge() {
    await productionLike();
    const longName = "Ha" + "KwaiChung".repeat(13) + "X";
    await pool.query("UPDATE cities SET name = $2 WHERE id = $1", [
      kwaiChung,
      longName,
    ]);
    const existing = (
      await pool.query(
        "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, 'HK', 'KI', $2) RETURNING id",
        [member.id, longName.toUpperCase()],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1, 'HK', 'KI', $2, '999077')",
      [member.id, existing],
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(record);
    await row("198.18.1.0/24").waitFor();
    await replaceTo(page, "Kwai Tsing (KI)");
    await button("Save").click();
    const line = statusLine(movedToKi);
    await line.waitFor();
    await marksGone(page);
    await moveOver(page);
    assert.equal(
      await locationOf("198.18.1.0/24"),
      `Hong Kong · KI · ${longName.toUpperCase()} · 999077`,
    );
    await noSideScroll();
    assert.equal(
      (await line.innerText()).trim(),
      `${movedToKi} ${longName} and 999077 (${longName}) were merged into the existing ones.`,
    );
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  await otherTabMovedFirst();
  for (const searchAnswer of ["landed", 500])
    await searchTakesOver(searchAnswer);
  for (const what of ["list", "cities", "zipcodes", "page", "throw"])
    await reloadFails(what);
  await leaveMidMove();
  await longNameMerge();

  // A retired country or region (review findings A4 and A8): Hong Kong
  // itself, as a later release could retire it. On the Overview the legend
  // and the inspector card's title wear the mark, the title keeps the stored
  // city (Kwai Chung), and the card's line prints, as the draft does, nothing
  // but the prefix.
  async function countryWalk(width) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(origin + "/app");
    // Nine prefixes on HK-NKT and one on HK-KKC, each counted once.
    await page
      .getByText(
        "12 prefixes have no location · 10 prefixes use a retired code",
        { exact: true },
      )
      .waitFor();
    const markLooks = { secondary: true, size: "12px", textFace: true };
    const legend = page
      .getByRole("heading", { level: 2, name: "Address space" })
      .locator("xpath=following-sibling::p[1]")
      .getByText("Hong Kong retired", { exact: true });
    await legend.waitFor();
    assert.equal(
      (
        await legend.locator("xpath=following-sibling::span[1]").innerText()
      ).trim(),
      "10",
    );
    assert.deepEqual(
      await looks(legend.getByText("retired", { exact: true })),
      markLooks,
    );
    // The strip's runs: Kwai Chung (a city, no mark) and Hong Kong itself,
    // marked in the ruler and in the label a screen reader hears.
    const strip = page.getByRole("group", {
      name: /^AS4200000000 address space/,
    });
    assert.match(
      await strip.evaluate(
        (group) =>
          document.getElementById(group.getAttribute("aria-labelledby"))
            .textContent,
      ),
      /, 10 prefixes · Hong Kong retired 9 · Kwai Chung 1\. /,
    );
    const ruler = strip.locator('[title="Hong Kong retired · 9"]');
    assert.equal((await ruler.innerText()).trim(), "Hong Kong retired");
    assert.deepEqual(
      await looks(ruler.getByText("retired", { exact: true })),
      markLooks,
    );
    // The draft (a first publish) prints the first prefix with no location.
    await page.getByText("198.18.1.0/24,,,,", { exact: true }).waitFor();
    // Pin the strip's first block from the keyboard: its card opens at once.
    await strip.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    const line = page.locator('p[title="198.18.1.0/24,,,,"]');
    await line.waitFor();
    assert.equal((await line.innerText()).trim(), "198.18.1.0/24,,,,");
    const title = page.getByText("Kwai Chung, Hong Kong retired", {
      exact: true,
    });
    await title.waitFor();
    assert.deepEqual(
      await looks(title.getByText("retired", { exact: true })),
      markLooks,
    );
    // The chip names the code, marked; the live region speaks the word (and,
    // the record being a first publish, the block's draft mark).
    const chip = strip.getByText("HK retired", { exact: true });
    await chip.waitFor();
    assert.deepEqual(
      await looks(chip.getByText("retired", { exact: true })),
      markLooks,
    );
    const spoken = strip.locator('p[aria-live="polite"]');
    assert.equal(
      (await spoken.textContent()).trim(),
      "198.18.1.0/24, Kwai Chung, HK retired, added in draft",
    );
    // The next block is named by the country itself, and says so.
    await strip.focus();
    await page.keyboard.press("ArrowRight");
    const next = page.locator('p[title="198.18.2.0/24,,,,"]');
    await next.waitFor();
    assert.equal(
      (await spoken.textContent()).trim(),
      "198.18.2.0/24, Hong Kong retired, HK retired, added in draft",
    );
    await noSideScroll();
    await page.keyboard.press("Escape");
    await next.waitFor({ state: "detached" });
  }
  await reset();
  await pool.query(
    "UPDATE countries SET retired_at = clock_timestamp() WHERE code = 'HK'",
  );
  for (const width of [1280, 1024, 390]) await countryWalk(width);

  console.log(
    "PASS: retired codes at 1280px, 1024px with the sidebar open, and 390px on the production server (the record sentence at 27px at 768px beside the open sidebar, 30px at 1024px): the Overview's hint (12 unlocated and 9 retired, then 13 and 7), the record's sentence keeping only its unlocated clause and draft tail while the retired count (9, 8, 7) heads the prefix list above its marked rows in ink-secondary 12px, a 106px masthead at 1280px and 1024px, the marks in the owner's list (inactive rows too) in ink-secondary 12px, the editor keeping the stored HK-NKT selected and marked with no other retired code or country offered, re-picking the country, the subdivision (by mouse and by Enter) and the city clearing nothing below, a change and a clear taking the count down, a save keeping HK-NKT while the city changes, the city and zipcode tables' marks, the city form offering valid codes only and refusing a code retired behind its back with its own sentence, the administrator's list and editor (keep and save), no horizontal scroll; then nothing retired: no mark, no hint, every district offered; then Replace… at 1280px and 390px: the toggle and Cancel, one picker opening on HK-NKT marked, Save waiting for a choice, Kwai Tsing (KI) and then No subdivision each moving all ten prefixes with the private city Kwai Chung and its zipcode 999077 in one save (the inactive one too; the stored codes read back from the database, the old city and zipcode gone) with the result line naming the prefixes, the city and the zipcode in ink-secondary and focused once the toggle has gone, the count, its line and every mark gone, the first prefix still in Kwai Chung and 999077, the Locations tables listing each once without a mark, the Overview's hint without the retired fact, and after the replace its draft printing HK-KI beside the city and zipcode; then Replace… after review: five tabs opened before another moved everything (its Save finding nothing, a search, a sort, Load more with a first-page row on the same city and zipcode keeping their names, and the list read after a Refresh from registry answered with a canned result) each drawing the first prefix with its city and zipcode from its first render, a search taking over Replace…'s own read landing rows and names together or, answered 500, leaving the rows and the result line as they were, a reload failing after the move (the list, the cities, the zipcodes, an unreadable page, a throw) keeping the result line with the reload sentence and the rows, nothing read once the record is left mid-move, and a long-name merge at 390px naming the zipcode by its old city with no side scroll; then Hong Kong retired at 1280px, 1024px and 390px: the legend's \"Hong Kong retired 10\", the draft and the inspector card's line printing 198.18.1.0/24,,,, and the card titled \"Kwai Chung, Hong Kong retired\" with the mark in ink-secondary 12px, the ruler's \"Hong Kong retired\", the chip's \"HK retired\", and the strip's label and live region speaking \"retired\" after Hong Kong and HK; real server libraries and isolated PostgreSQL",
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
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(process.exitCode || 0);
  });
