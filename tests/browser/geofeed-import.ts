// After npm run build. As for focus-kept.ts, use PG_TEST_DATABASE_URL and
// PLAYWRIGHT_MODULE, optionally SHARED_BROWSER and SHARED_PORT. Real HTTPS,
// a disposable database and real owner requests, including the competing tab.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { catalogRows } from "../postgres/catalog-fixture";

const load = createRequire(import.meta.url);
const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const engine = process.env.SHARED_BROWSER ?? "chromium";
const port = Number(process.env.SHARED_PORT) || 34811;
const origin = `https://localhost:${port}`;
const cidr = "192.0.2.0/24";
const v6 = "2001:db8::/48";
const sample = `${cidr},US,US-CA,Oakland,94607\n${v6},JP,,,`;
const mixed = [
  "# geofeed",
  "",
  "192.0.2.0/24,US,US-MA,Boston,02108",
  "invalid,US,US-CA,Oakland,94607",
  "2001:db8::/48,US,US-CA,San Jose,95113",
  "2001:0DB8:0000::/48,US,US-CA,San Diego,92101",
  "198.51.100.0/24,,,,",
  "203.0.113.0/24,US,US-NY,Albany,12207",
  "2001:db8:1::/48,US,US-CA,Sacramento,95814",
].join("\n");

async function main() {
  const root = new Pool({ connectionString: database });
  const name = "geofeed_test_import_" + randomUUID().replaceAll("-", "");
  const url = new URL(database);
  url.pathname = "/" + name;
  const dir = mkdtempSync(join(tmpdir(), "import-walk-"));
  const db = new Pool({ connectionString: url.toString() });
  db.on("error", () => {});
  const key = randomBytes(32).toString("base64");
  Object.assign(process.env, {
    NODE_ENV: "production",
    PG_DATABASE_URL: url.toString(),
    IDENTITY_ORIGIN: origin,
    IDENTITY_MFA_KEY_ID: "walk",
    IDENTITY_MFA_KEYS: JSON.stringify({ walk: key }),
    IDENTITY_MAIL_KEY_ID: "walk",
    IDENTITY_MAIL_KEYS: JSON.stringify({ walk: key }),
    IDENTITY_PASSKEY_RP_ID: "localhost",
    SESSION_SECRET: randomBytes(48).toString("base64"),
    DATA_DIR: dir,
    FEED_STORAGE_DIR: join(dir, "feeds"),
  });
  const app = load("next")({
    dev: false,
    dir: process.cwd(),
    hostname: "localhost",
    port,
  });
  const browser = await load(process.env.PLAYWRIGHT_MODULE ?? "playwright")[
    engine
  ].launch(
    engine === "chromium"
      ? {
          executablePath: process.env.CHROMIUM_EXECUTABLE,
          args: ["--no-sandbox"],
        }
      : {},
  );
  const errors: string[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  try {
    await root.query(`CREATE DATABASE "${name}"`);
    const client = await db.connect();
    await migrateConnection(client).finally(() => client.release());
    const identity = new PostgresIdentityStore(db);
    const rows = catalogRows(db, identity);
    const user = await rows.user();
    const token = await rows.full(user);
    await db.query(
      "INSERT INTO countries (code,name) VALUES ('US','United States'),('JP','Japan')",
    );
    await db.query(
      "INSERT INTO subdivisions (country_code,code,name) VALUES ('US','CA','California'),('US','MA','Massachusetts'),('US','NY','New York')",
    );
    await db.query(
      "INSERT INTO cities (user_id,country_code,subdivision_code,name) VALUES ($1,'US','CA','Oakland')",
      [user],
    );
    await db.query(
      "INSERT INTO zipcodes (user_id,country_code,subdivision_code,city_id,code) SELECT user_id,country_code,subdivision_code,id,'94607' FROM cities",
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
      ],
      { stdio: "ignore" },
    );
    await app.prepare();
    const site = createServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
      },
      app.getRequestHandler(),
    );
    server = site;
    await new Promise<void>((resolve, reject) =>
      site.once("error", reject).listen(port, "127.0.0.1", resolve),
    );
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 900 },
    });
    context.setDefaultTimeout(30_000);
    await context.addCookies([
      { name: "geofeed_pg_session", value: token, url: origin },
    ]);
    context.on(
      "page",
      (tab: { on: (event: string, fn: (error: Error) => void) => void }) =>
        tab.on("pageerror", (e) => errors.push(e.message)),
    );
    const page = await context.newPage();
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog");
    const boxes = dialog.getByRole("checkbox");
    const textarea = page.getByLabel("Geofeed text");
    const open = async () => {
      await button("Import geofeed").click();
      await textarea.waitFor();
    };
    const preview = async (value: string, file = false) => {
      if (file) {
        await page.getByLabel("Geofeed file").setInputFiles({
          name: "geofeed.csv",
          mimeType: "text/csv",
          buffer: Buffer.from(value.replaceAll("\n", "\r\n")),
        });
        await page.waitForFunction(
          (text: string) => document.querySelector("textarea")?.value === text,
          value,
        );
      } else await textarea.fill(value);
      await button("Preview").press("Enter");
      await dialog.locator("ol").waitFor();
      assert.equal(
        await dialog.evaluate(
          (el: HTMLElement) =>
            el.scrollWidth <= el.clientWidth &&
            [...el.querySelectorAll("ol,li")].every(
              (item) => item.scrollWidth <= item.clientWidth,
            ),
        ),
        true,
      );
      assert.equal(await button("Import selected").isEnabled(), false);
      return (await dialog.locator("li").allTextContents()) as string[];
    };
    const close = async () => {
      await dialog.waitFor({ state: "detached" });
      await page.waitForFunction(
        () =>
          document.activeElement?.textContent?.includes("Import geofeed") &&
          document.activeElement?.tagName === "BUTTON",
      );
    };
    const commit = async () => {
      await button("Import selected").press("Enter");
      await close();
    };
    const counts = async () =>
      (
        await db.query(
          "SELECT (SELECT count(*)::int FROM cities) AS cities,(SELECT count(*)::int FROM zipcodes) AS zipcodes",
        )
      ).rows[0];
    let firstPreview: string[] | undefined;
    let id = "";
    for (const file of [true, false]) {
      id = (await rows.record(user, file ? 64500 : 64501)).id;
      await db.query(
        `INSERT INTO prefixes(user_id,user_asn_id,canonical_cidr) SELECT $1,$2,n FROM unnest($3::cidr[]) n`,
        [
          user,
          id,
          [
            cidr,
            ...Array.from({ length: 50 }, (_, i) => `198.18.${i}.0/24`),
            v6,
          ],
        ],
      );
      await page.goto(`${origin}/manage/asns/${id}`);
      await page.getByRole("button", { name: "Load more" }).waitFor();
      await page.locator("#prefix-search").fill("192.0.2");
      await page
        .getByRole("button", { name: "Load more" })
        .waitFor({ state: "detached" });
      await open();
      const result = await preview(sample, file);
      assert.equal(result.length, 2);
      assert.match(result[0], /Oakland.*94607/);
      assert.match(result[1], /No location yet.*JP/);
      if (firstPreview) assert.deepEqual(result, firstPreview);
      firstPreview = result;
      assert.equal(await boxes.count(), 2);
      for (const i of [0, 1]) {
        assert.equal(await boxes.nth(i).isChecked(), false);
        await boxes.nth(i).press("Space");
      }
      await commit();
      await page.getByText(/Imported 2 locations/).waitFor();
      await page
        .locator("tbody")
        .getByText(/Oakland/)
        .first()
        .waitFor();
      await page
        .getByRole("heading", { level: 1 })
        .getByText("A draft is waiting.")
        .waitFor();
      await page.reload();
      await page.locator("tbody").getByText(/94607/).first().waitFor();
      await button("Load more").click();
      await page
        .locator("tbody tr")
        .filter({ hasText: v6 })
        .getByText(/Japan/)
        .waitFor();
      await page
        .locator("tbody tr")
        .filter({ hasText: v6 })
        .getByRole("button", { name: `Edit location of ${v6}`, exact: true })
        .click();
      await button("Save location").waitFor();
      await button("Cancel").click();
      assert.deepEqual(await counts(), { cities: 1, zipcodes: 1 });
      console.log(
        `ok - ${file ? "file" : "paste"} matches across search and pages, refreshes the draft and remains editable`,
      );
    }
    await page.setViewportSize({ width: 390, height: 820 });
    await open();
    await page.getByLabel("Geofeed file").setInputFiles({
      name: "empty.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("\r\n"),
    });
    await dialog.getByText(/No data lines/).waitFor();
    await page.getByLabel("Geofeed file").setInputFiles({
      name: "broken.csv",
      mimeType: "text/csv",
      buffer: Buffer.from([0xff]),
    });
    await dialog.getByText(/Could not read/).waitFor();
    await textarea.fill("# ignored\n");
    await button("Preview").click();
    await dialog.getByText(/No data lines/).waitFor();
    const replace = `${cidr},JP,,,\n${v6},US,US-MA,Boston,02108`;
    await preview(replace);
    assert.deepEqual(
      await dialog.locator("li").first().locator("s").allTextContents(),
      ["US", "CA", "Oakland", "94607"],
    );
    await button("Select all 2").click();
    await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
    await close();
    assert.deepEqual(await counts(), { cities: 1, zipcodes: 1 });
    await open();
    await preview(replace);
    for (const i of [0, 1, 0]) await boxes.nth(i).press("Space");
    await commit();
    assert.deepEqual(await counts(), { cities: 2, zipcodes: 2 });
    const state = async () =>
      (
        await db.query(
          "SELECT country_code FROM prefixes WHERE user_asn_id=$1 AND canonical_cidr=ANY($2::cidr[]) ORDER BY canonical_cidr",
          [id, [cidr, v6]],
        )
      ).rows.map((r) => r.country_code);
    assert.deepEqual(await state(), ["US", "US"]);
    console.log(
      "ok - invalid UTF-8, comments, old values being cleared, cancel and keyboard deselection on a phone",
    );
    await open();
    await preview(cidr + ",JP,,,");
    await boxes.first().press("Space");
    const other = await context.newPage();
    await other.goto(`${origin}/manage/asns/${id}`);
    await other
      .locator("tbody tr")
      .filter({ hasText: cidr })
      .getByRole("button", { name: "Clear" })
      .click();
    await other.getByText(/location saved/).waitFor();
    await other.close();
    await button("Import selected").click();
    await dialog.getByText(/Preview again/).waitFor();
    assert.deepEqual(await state(), [null, "US"]);
    await button("Preview").click();
    await boxes.first().press("Space");
    await commit();
    assert.deepEqual(await state(), ["JP", "US"]);
    console.log(
      "ok - another tab saves first, only a fresh preview can change its result",
    );
    await open();
    const long = [
      `${cidr},US,,,`,
      ...Array.from({ length: 49 }, (_, i) => `10.0.${i}.0/24,JP,,,`),
      `${v6},JP,,,`,
    ].join("\n");
    await preview(long);
    await boxes.first().press("Space");
    await button("Next").click();
    await dialog.getByText("Line 51").waitFor();
    assert.equal(await boxes.first().isChecked(), false);
    await boxes.first().press("Space");
    await button("Previous").click();
    assert.equal(await boxes.first().isChecked(), true);
    await dialog.getByText("2 selected").waitFor();
    await button("Edit input").press("Enter");
    assert.equal(await textarea.inputValue(), long);
    await preview(cidr + ",US,,,");
    assert.equal(await boxes.first().isChecked(), false);
    await page.keyboard.press("Escape");
    await close();
    assert.deepEqual(await state(), ["JP", "US"]);
    console.log(
      "ok - selections survive paging, but editing the input and Escape discard them",
    );
    const record = await rows.record(user, 64502);
    await db.query(
      `INSERT INTO prefixes(user_id,user_asn_id,canonical_cidr,country_code) SELECT $1,$2,n,'JP' FROM unnest($3::cidr[]) n`,
      [user, record.id, [cidr, v6, "198.51.100.0/24", "2001:db8:1::/48"]],
    );
    const sync = new PostgresPrefixSync(identity, { list: async () => [] }, db);
    await sync.sync(token, record.id, new Date());
    await page.goto(`${origin}/manage/asns/${record.id}`);
    await button("Confirm deactivation").waitFor();
    await open();
    const byFile = await preview(mixed, true);
    await button("Edit input").click();
    assert.deepEqual(await preview(mixed), byFile);
    assert.deepEqual(await boxes.count(), 2);
    for (const [i, pattern] of [
      /Line 3.*Boston/,
      /Line 4.*Invalid/,
      /Line 5.*Duplicate/,
      /Line 6.*Duplicate/,
      /Line 7.*Empty location/,
      /Line 8.*No exact match/,
      /Line 9.*Sacramento/,
    ].entries())
      assert.match(byFile[i], pattern);
    await boxes.first().press("Space");
    await commit();
    assert.equal(await button("Confirm deactivation").count(), 0);
    await page.getByText(/this confirmation is out of date/).waitFor();
    await page
      .locator("tbody")
      .getByText(/Boston/)
      .first()
      .waitFor();
    assert.deepEqual(await counts(), { cities: 2, zipcodes: 2 });
    console.log(
      "ok - mixed file and pasted text show the same rows and skip reasons, and no page errors",
    );
    await open();
    await preview("invalid,US,,,\n".repeat(50));
    assert.equal(await boxes.count(), 0);
    await dialog.locator("ol").press("PageDown");
    await page.waitForFunction(
      () => (document.querySelector("ol[tabindex]")?.scrollTop ?? 0) > 0,
    );
    await button("Edit input").click();

    const path = "**/prefixes/import";
    const brokenReply = (status: number, json: object) =>
      page.route(
        path,
        (route: { fulfill(options: object): Promise<void> }) =>
          route.fulfill({ status, json }),
        { times: 1 },
      );
    const change = cidr + ",JP,,,";
    await brokenReply(200, {
      code: 0,
      data: { previewId: "f".repeat(64), rows: [null] },
    });
    await textarea.fill(change);
    await button("Preview").click();
    await dialog.getByText(/Try again in a moment/).waitFor();
    assert.equal(await textarea.inputValue(), change);
    await db.query(
      "UPDATE subdivisions SET retired_at=now() WHERE country_code='US' AND code='MA'",
    );
    await preview(change);
    await dialog.getByText("retired", { exact: true }).waitFor();
    await boxes.first().press("Space");
    await brokenReply(503, { code: "unavailable" });
    await button("Import selected").click();
    await dialog.getByText(/Reload the page to check/).waitFor();
    assert.equal(await textarea.inputValue(), change);

    // Expire the next list read immediately. The real save still commits
    // and the dialog must close with the confirmed result intact.
    await preview(change);
    await boxes.first().press("Space");
    await page.evaluate(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) =>
        ms === 30_000 ? AbortSignal.abort() : timeout(ms);
    });
    await commit();
    await page
      .getByText(/Imported 1 location.*The list could not be reloaded/)
      .waitFor();
    await page.reload();
    await page
      .locator("tbody tr")
      .filter({ hasText: cidr })
      .getByText(/Japan/)
      .waitFor();
    assert.equal(await button("Confirm deactivation").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      "ok - focusable skipped lines, retired mark, stale prompt, invalid reply, 503 and reload timeout",
    );
  } finally {
    await browser.close();
    server?.closeAllConnections();
    server?.close();
    await app.close();
    await db.end();
    await dropDatabase(root, name);
    await root.end();
    rmSync(dir, { recursive: true, force: true });
  }
}
void main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
