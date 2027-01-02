// Run after `npm run build`, with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/prefix-search.ts
// What only a real server and page can show: manual add answers 405 over HTTP and
// writes nothing, the search box behaves as the plan's matrix says, and the
// Network and Location headers sort the whole record (by click, Enter and
// Space), keep the order in the address across a reload, back and forward,
// continue it through Load more, a search and a deep link, open `?sort=junk`
// as the default, and leave no horizontal scroll at 390px. The database's
// public schema must be migrated; the five countries it needs are added when
// missing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34561;
// Use the HTTP listener directly. The localhost origin redirects to HTTPS.
const origin = `http://127.0.0.1:${port}`;
const pageSize = 50;

const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "ok" : "NOT OK"} - ${label} ${detail}`);
  assert.ok(ok, label);
};

async function main() {
  const pool = new Pool({ connectionString: database });
  const admin = await pool.connect();
  const rows = catalogRows(admin, new PostgresIdentityStore(pool));
  const user = await rows.user();
  const asNumber = 4_000_000_000 + Math.floor(Math.random() * 100_000_000);
  const record = await rows.record(user, asNumber);
  const empty = await rows.record(user, asNumber + 1);
  // Five countries or regions, in name order; the first three networks have
  // no location, the rest go round the five, so every group spans the page
  // boundary somewhere.
  const codes = ["DE", "HK", "JP", "SG", "US"];
  const names = ["Germany", "Hong Kong", "Japan", "Singapore", "United States"];
  await admin.query(
    "INSERT INTO countries (code, name) SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (code) DO NOTHING",
    [codes, names],
  );
  assert.deepEqual(
    (
      await admin.query(
        "SELECT name FROM countries WHERE code = ANY($1) ORDER BY code",
        [codes],
      )
    ).rows.map((row) => row.name),
    names,
  );
  const countryOf = (i: number) => (i < 3 ? null : codes[i % 5]);
  for (let i = 0; i < pageSize + 20; i++)
    await admin.query(
      "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, country_code) VALUES ($1, $2, $3::cidr, true, $4)",
      [user, record.id, `10.0.${i}.0/24`, countryOf(i)],
    );
  const all = Array.from({ length: pageSize + 20 }, (_, i) => i);
  const inGroup = (code: string | null) =>
    all.filter((i) => countryOf(i) === code).map((i) => `10.0.${i}.0/24`);
  const byLocation = [null, ...codes].flatMap(inGroup);
  const byLocationDesc = [...[...codes].reverse(), null].flatMap(inGroup);
  const token = await rows.full(user);
  const count = async () =>
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM prefixes WHERE user_asn_id = $1",
        [record.id],
      )
    ).rows[0].n as number;
  const revision = async () =>
    (
      await admin.query("SELECT revision FROM user_asns WHERE id = $1", [
        record.id,
      ])
    ).rows[0].revision as string;

  const server = spawn("node", [".next/standalone/server.js"], {
    env: {
      ...process.env,
      PG_DATABASE_URL: database,
      IDENTITY_ORIGIN: `https://localhost:${port}`,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
    },
    stdio: "ignore",
  });
  const load = createRequire(import.meta.url);
  const { chromium } = load(process.env.PLAYWRIGHT_MODULE ?? "playwright");
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ["--no-sandbox"],
  });
  try {
    for (let i = 0; i < 60; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/api/health`).catch(
        () => null,
      );
      if (up?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Manual add is gone for everyone, with a valid Origin and session or without.
    const before = [await count(), await revision()];
    const api = `http://127.0.0.1:${port}/api/manage/asns/${record.id}/prefixes`;
    const body = JSON.stringify({ asnId: record.id, cidr: "192.0.2.0/24" });
    for (const [who, cookie] of [
      ["signed in", `geofeed_pg_session=${token}`],
      ["anonymous", ""],
    ]) {
      const response = await fetch(api, {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          Origin: `https://localhost:${port}`,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      check(`POST ${who} is 405`, response.status === 405, response.status);
    }
    assert.deepEqual([await count(), await revision()], before);
    check("POST wrote nothing", true);

    const context = await browser.newContext({
      viewport: { width: 1440, height: 800 },
    });
    await context.addCookies([
      { name: "geofeed_pg_session", value: token, url: origin },
    ]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(String(error)));
    await page.goto(`${origin}/manage/asns/${record.id}`);
    const box = page.getByRole("searchbox");
    await box.waitFor();
    await page.locator("main tbody tr").first().waitFor();
    const cells = () => page.locator("main tbody tr td:first-child");
    const settle = () => page.waitForTimeout(450);

    check(
      "no add control",
      (await page.getByRole("button", { name: /add prefix/i }).count()) === 0,
    );
    check("first page only", (await cells().count()) === pageSize);

    const toolbar = () => box.boundingBox();
    const start = await toolbar();
    await box.pressSequentially("10.0.65");
    await settle();
    check(
      "finds a row beyond the first page",
      (await cells().allTextContents()).join() === "10.0.65.0/24",
      await cells().allTextContents(),
    );
    check(
      "focus stays",
      await box.evaluate((e: Element) => e === document.activeElement),
    );
    assert.deepEqual(await toolbar(), start);
    check("toolbar does not move", true);

    await box.fill("");
    await settle();
    check("clearing restores the list", (await cells().count()) === pageSize);

    await box.fill("%");
    await settle();
    check("a wildcard is literal", (await cells().count()) === 0);
    check(
      "no match is said",
      (await page.getByText("No prefixes match").count()) === 1,
    );

    // A slow answer to an older search must not overwrite a newer one.
    await box.fill("");
    await settle();
    await page.route(
      /[?&]q=10\.0\.1(&|$)/,
      async (route: { continue(): void }) => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        route.continue();
      },
    );
    await box.fill("10.0.1");
    await page.waitForTimeout(250);
    await box.fill("10.0.2.");
    await page.waitForTimeout(1300);
    check(
      "the newest search wins",
      (await cells().allTextContents()).join() === "10.0.2.0/24",
      await cells().allTextContents(),
    );

    // Sorting. The headers are buttons inside the column headers.
    await box.fill("");
    await settle();
    const header = (name: string) =>
      page.locator("main thead th", {
        has: page.getByRole("button", { name, exact: true }),
      });
    const sortButton = (name: string) =>
      page.locator("main thead").getByRole("button", { name, exact: true });
    const ariaSort = async () => [
      await header("Network").getAttribute("aria-sort"),
      await header("Location").getAttribute("aria-sort"),
    ];
    const sortParam = () => new URL(page.url()).searchParams.getAll("sort");
    const locations = () =>
      page.locator("main tbody tr td:nth-child(4)").allTextContents();
    check(
      "network ascending by default",
      JSON.stringify(await ariaSort()) === JSON.stringify(["ascending", null]),
      await ariaSort(),
    );
    check("no sort in the address", sortParam().length === 0, page.url());

    await sortButton("Location").click();
    await settle();
    check(
      "Location sorts the whole record, unlocated first",
      (await cells().allTextContents()).join() ===
        byLocation.slice(0, pageSize).join(),
      await cells().allTextContents(),
    );
    const firstLocations: string[] = await locations();
    check(
      "the location column reads in name order",
      firstLocations.slice(0, 3).every((text) => text === "No location") &&
        firstLocations[3].includes("Germany"),
      firstLocations.slice(0, 5),
    );
    check(
      "aria-sort follows Location",
      JSON.stringify(await ariaSort()) === JSON.stringify([null, "ascending"]),
      await ariaSort(),
    );
    check(
      "the address says location",
      sortParam().join() === "location",
      page.url(),
    );
    check(
      "focus stays on the header",
      await sortButton("Location").evaluate(
        (e: Element) => e === document.activeElement,
      ),
    );

    // The second click turns it round; the rows stay, without Loading, until
    // the answer lands.
    await page.route(
      /[?&]sort=-location(&|$)/,
      async (route: { continue(): void }) => {
        await new Promise((resolve) => setTimeout(resolve, 700));
        route.continue();
      },
    );
    await sortButton("Location").click();
    await page.waitForTimeout(250);
    check(
      "rows stay while the new order loads",
      (await cells().count()) === pageSize &&
        (await page.getByText("Loading…").count()) === 0 &&
        (await cells().first().textContent()) === byLocation[0],
    );
    await page.waitForTimeout(900);
    await page.unroute(/[?&]sort=-location(&|$)/);
    check(
      "the second click reverses the countries, unlocated last",
      (await cells().allTextContents()).join() ===
        byLocationDesc.slice(0, pageSize).join(),
      await cells().allTextContents(),
    );
    check(
      "aria-sort descending",
      JSON.stringify(await ariaSort()) === JSON.stringify([null, "descending"]),
      await ariaSort(),
    );
    check("the address says -location", sortParam().join() === "-location");

    await page.reload();
    await page.locator("main tbody tr").first().waitFor();
    await settle();
    check(
      "a reload keeps the order",
      JSON.stringify(await ariaSort()) ===
        JSON.stringify([null, "descending"]) &&
        (await cells().first().textContent()) === byLocationDesc[0],
      await ariaSort(),
    );

    await page.getByRole("button", { name: "Load more" }).click();
    await page
      .getByRole("button", { name: "Load more" })
      .waitFor({ state: "detached" });
    await settle();
    const loaded = await cells().allTextContents();
    check(
      "Load more continues the order to the end, every row once",
      loaded.join() === byLocationDesc.join() &&
        new Set(loaded).size === loaded.length,
      loaded.length,
    );

    // Back and forward reopen the order the address holds.
    await page.goto(`${origin}/manage/asns/${empty.id}`);
    await page.getByText("Refresh from registry").last().waitFor();
    await page.goBack();
    await page.locator("main tbody tr").first().waitFor();
    await settle();
    check(
      "back reopens the order",
      sortParam().join() === "-location" &&
        JSON.stringify(await ariaSort()) ===
          JSON.stringify([null, "descending"]) &&
        (await cells().first().textContent()) === byLocationDesc[0],
      await ariaSort(),
    );

    // The keyboard: Enter on the other column starts it ascending, which is
    // the default and leaves the address; Space turns it round.
    await sortButton("Network").focus();
    await page.keyboard.press("Enter");
    await settle();
    check(
      "Enter sorts by network ascending",
      JSON.stringify(await ariaSort()) ===
        JSON.stringify(["ascending", null]) &&
        (await cells().first().textContent()) === "10.0.0.0/24",
      await ariaSort(),
    );
    check("the default leaves the address", sortParam().length === 0);
    await page.keyboard.press("Space");
    await settle();
    check(
      "Space reverses it",
      JSON.stringify(await ariaSort()) ===
        JSON.stringify(["descending", null]) &&
        (await cells().first().textContent()) === `10.0.${pageSize + 19}.0/24`,
      await ariaSort(),
    );
    const focused = sortButton("Network");
    check(
      "focus stays, with the solid ring",
      (await focused.evaluate((e: Element) => e === document.activeElement)) &&
        // The Button ring: an opaque 3px ring in the accent colour.
        /rgb\(\d+, \d+, \d+\) 0px 0px 0px 3px/.test(
          await focused.evaluate((e: Element) => getComputedStyle(e).boxShadow),
        ),
      await focused.evaluate((e: Element) => getComputedStyle(e).boxShadow),
    );
    check("the address says -network", sortParam().join() === "-network");

    // A search keeps the order and the order keeps the search.
    await sortButton("Location").click();
    await settle();
    await box.fill("10.0.6");
    await settle();
    const matches = (list: string[]) =>
      list.filter((cidr) => cidr.includes("10.0.6"));
    check(
      "a search answers in the current order",
      (await cells().allTextContents()).join() === matches(byLocation).join(),
      await cells().allTextContents(),
    );
    await sortButton("Location").click();
    await settle();
    check(
      "a new order keeps the search",
      (await cells().allTextContents()).join() ===
        matches(byLocationDesc).join(),
      await cells().allTextContents(),
    );
    await box.fill("");
    await settle();

    // A deep link finds its row in any order and leaves the order in the
    // address; 10.0.64.0/24 is past the first page in location order.
    await page.goto(
      `${origin}/manage/asns/${record.id}?sort=location&prefix=10.0.64.0%2F24`,
    );
    const marked = page.locator("main tbody tr.ring-2");
    await marked.waitFor();
    check(
      "the deep link finds its row in location order",
      (await marked.locator("td").first().textContent()) === "10.0.64.0/24",
    );
    check(
      "only the deep link leaves the address",
      sortParam().join() === "location" &&
        !new URL(page.url()).searchParams.has("prefix"),
      page.url(),
    );

    await page.goto(`${origin}/manage/asns/${record.id}?sort=junk`);
    await page.locator("main tbody tr").first().waitFor();
    await settle();
    check(
      "an unreadable order opens the default",
      JSON.stringify(await ariaSort()) ===
        JSON.stringify(["ascending", null]) &&
        (await cells().first().textContent()) === "10.0.0.0/24" &&
        (await page.getByText("could not be read").count()) === 0,
      await ariaSort(),
    );

    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`${origin}/manage/asns/${record.id}?sort=-location`);
    await page.locator("main tbody tr").first().waitFor();
    await settle();
    check(
      "no horizontal scroll at 390px",
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    );
    check(
      "both sort headers fit their table at 390px",
      await page.evaluate(() => {
        const table = document.querySelector("main table");
        const wrap = table?.parentElement;
        return !!wrap && wrap.scrollWidth <= wrap.clientWidth;
      }),
    );
    await page.setViewportSize({ width: 1440, height: 800 });

    await page.goto(`${origin}/manage/asns/${empty.id}`);
    await page.getByText("Refresh from registry").last().waitFor();
    await settle();
    check(
      "an empty record points at the registry",
      (await page.getByText(/Use Refresh from registry/).count()) === 1,
    );
    check("no page errors", errors.length === 0, errors);
  } finally {
    await browser.close();
    server.kill();
    admin.release();
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
