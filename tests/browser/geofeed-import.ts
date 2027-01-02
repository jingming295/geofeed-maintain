// After npm run build. As for focus-kept.ts, use PG_TEST_DATABASE_URL and
// PLAYWRIGHT_MODULE, optionally SHARED_BROWSER and SHARED_PORT. Real HTTPS,
// a disposable database and real owner requests, including the competing tab.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostgresPool } from "../../src/infra/db/client";
import { readPostgresConfig } from "../../src/infra/db/config";
import { dropDatabase } from "../../src/infra/db/drop-database";
import { PostgresFeedSource } from "../../src/infra/db/feed-source";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { migrateConnection } from "../../src/infra/db/migrate";
import { PostgresPrefixSync } from "../../src/infra/db/prefix-sync";
import { LegacyFeedGenerator } from "../../src/modules/publication/application/generate";
import { catalogRows } from "../postgres/catalog-fixture";

const load = createRequire(import.meta.url);
const probe = process.argv[2];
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

// Run these separately with --resources, or as part of the Chromium walk.
// A separate process exercises the real command's exit status, stdout and
// stderr, and keeps the deliberately invalid configuration out of this walk.
async function resourceChecks(root: ReturnType<typeof createPostgresPool>) {
  for (const fault of ["--config", "--launch", "--cleanup"]) {
    const marker = "fake-import-credential";
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", process.argv[1], fault],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          SHARED_BROWSER: "chromium",
          PLAYWRIGHT_MODULE:
            process.env.REAL_PLAYWRIGHT_MODULE ?? process.env.PLAYWRIGHT_MODULE,
          ...(fault === "--config" && {
            PG_TEST_DATABASE_URL: `postgres://tester:${marker}@localhost:bad-port/geofeed_test_bad`,
          }),
        },
      },
    );
    const output = result.stdout + result.stderr;
    assert.ok(
      !output.includes(marker),
      "the invalid configuration was exposed",
    );
    assert.equal(result.status, 1);
    if (fault === "--config") {
      assert.match(output, /PG_TEST_DATABASE_URL/);
      assert.doesNotMatch(output, /created|released/);
      console.log(
        "ok - 20. invalid test configuration rejected without credentials",
      );
      continue;
    }
    if (fault === "--launch") assert.match(output, /missing-test-browser/);
    else {
      assert.match(output, /injected context failure/);
      assert.match(output, /could not release browser/);
      assert.match(output, /injected close failure/);
    }
    for (const step of [
      "HTTPS connections",
      "HTTPS server",
      "Next",
      "key",
      "certificate",
      "test pool",
      "database",
      "directory",
      "control pool",
    ])
      assert.ok(
        output.includes("released " + step),
        `${fault}: did not release ${step}`,
      );
    const name = output.match(
      /created (geofeed_test_import_[0-9a-f]{32})/i,
    )?.[1];
    const dir = output.match(/directory (.+)/)?.[1];
    assert.ok(name && dir);
    assert.equal(existsSync(dir), false);
    assert.equal(
      (await root.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]))
        .rowCount,
      0,
    );
    console.log(`ok - 19. independent cleanup after ${fault.slice(2)} failure`);
  }
}

async function main() {
  const config = readPostgresConfig(process.env, "test");
  const releases: { label: string; release: () => unknown }[] = [];
  const defer = (label: string, release: () => unknown) =>
    releases.push({ label, release });
  const problems: unknown[] = [];
  const testingFailure = probe === "--launch" || probe === "--cleanup";
  const run = async () => {
    const root = createPostgresPool(config);
    defer("control pool", () => root.end());
    if (
      probe === "--resources" ||
      (!probe &&
        engine === "chromium" &&
        !process.env.TRANSLATED &&
        process.env.REAL_PLAYWRIGHT_MODULE)
    )
      await resourceChecks(root);
    if (probe === "--resources") return;
    const name = "geofeed_test_import_" + randomUUID().replaceAll("-", "");
    const url = new URL(config.connectionString);
    url.pathname = "/" + name;
    const dir = mkdtempSync(join(tmpdir(), "import-walk-"));
    defer("directory", () => rmSync(dir, { recursive: true, force: true }));
    if (testingFailure) console.log("directory " + dir);
    await root.query(`CREATE DATABASE "${name}"`);
    // Register the drop only after CREATE succeeded. A collision can never
    // cause this walk to drop another walk's database.
    defer("database", () => dropDatabase(root, name));
    if (testingFailure) console.log("created " + name);
    const db = createPostgresPool({
      ...config,
      database: name,
      connectionString: url.toString(),
    });
    defer("test pool", () => db.end());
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
    const errors: string[] = [];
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
    for (const [label, file] of [
      ["key", "key.pem"],
      ["certificate", "cert.pem"],
    ])
      defer(label, () => rmSync(join(dir, file), { force: true }));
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
    const app = load("next")({
      dev: false,
      dir: process.cwd(),
      hostname: "localhost",
      port,
    });
    defer("Next", () => app.close());
    await app.prepare();
    const site = createServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
      },
      app.getRequestHandler(),
    );
    await new Promise<void>((resolve, reject) =>
      site.once("error", reject).listen(port, "127.0.0.1", resolve),
    );
    defer(
      "HTTPS server",
      () =>
        new Promise<void>((resolve, reject) =>
          site.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    defer("HTTPS connections", () => site.closeAllConnections());
    const browser = await load(process.env.PLAYWRIGHT_MODULE ?? "playwright")[
      engine
    ].launch(
      engine === "chromium"
        ? {
            executablePath:
              probe === "--launch"
                ? join(dir, "missing-test-browser")
                : process.env.CHROMIUM_EXECUTABLE,
            args: ["--no-sandbox"],
          }
        : {},
    );
    defer("browser", async () => {
      await browser.close();
      if (probe === "--cleanup") throw new Error("injected close failure");
    });
    if (probe === "--cleanup") throw new Error("injected context failure");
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
      ["US", "US-CA", "Oakland", "94607"],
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
    await dialog
      .getByText(/Could not read this preview.*Preview again/)
      .waitFor();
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

    // One owner per case. The database and the HTTPS server are shared only
    // within this walk. A failed assertion must not hide the other cases.
    await db.query(
      "UPDATE subdivisions SET retired_at=NULL WHERE country_code='US' AND code='MA'",
    );
    await db.query(
      "INSERT INTO countries (code,name) VALUES ('AU','Australia')",
    );
    await db.query(
      "INSERT INTO subdivisions (country_code,code,name,retired_at) VALUES ('US','WA','Washington',now()),('AU','WA','Western Australia',NULL)",
    );
    const failures: unknown[] = [];
    const only = new RegExp(process.env.ONLY ?? "");
    const scenario = async (
      title: string,
      check: (
        owner: string,
        session: string,
        go: () => Promise<void>,
      ) => Promise<void>,
    ) => {
      if (!only.test(title)) return;
      const owner = await rows.user();
      const session = await rows.full(owner);
      id = (await rows.record(owner, 64503)).id;
      await db.query(
        "INSERT INTO prefixes(user_id,user_asn_id,canonical_cidr) SELECT $1,$2,n FROM unnest($3::cidr[]) n",
        [owner, id, [cidr, v6]],
      );
      await context.addCookies([
        { name: "geofeed_pg_session", value: session, url: origin },
      ]);
      try {
        await check(owner, session, async () => {
          await page.goto(`${origin}/manage/asns/${id}`);
          await page
            .locator("button:enabled")
            .filter({ hasText: "Import geofeed" })
            .waitFor();
        });
        // Leave no pending route prefetch when switching owners. WebKit
        // reports a navigation that cuts one off as a page error.
        if (engine === "webkit") await page.waitForLoadState("networkidle");
        console.log(`ok - ${title}`);
      } catch (error) {
        failures.push(error);
        console.error(`NOT OK - ${title}`, error);
      } finally {
        await page.unrouteAll();
      }
    };
    const fileInput = page.getByLabel("Geofeed file");
    const status = dialog.locator('p[role="status"]');
    const previewAction = dialog.getByRole("button", { name: /Preview$/ });
    const location = async () =>
      (
        await db.query(
          `SELECT p.country_code, p.subdivision_code, c.name, z.code FROM prefixes p
       LEFT JOIN cities c ON c.id=p.city_id LEFT JOIN zipcodes z ON z.id=p.zipcode_id
       WHERE user_asn_id=$1 ORDER BY canonical_cidr`,
          [id],
        )
      ).rows.map((r) => [r.country_code, r.subdivision_code, r.name, r.code]);
    const blank = [null, null, null, null];
    const ready = () => dialog.locator("textarea:not([readonly])").waitFor();
    const original = "# edited\n " + cidr + ",US,,, ";
    const filename = () =>
      fileInput.evaluate((el: HTMLInputElement) => el.files?.[0]?.name ?? "");
    const choose = async (name: string, value: string, keyboard: boolean) => {
      const next = page.waitForEvent("filechooser");
      if (keyboard) await fileInput.press("Enter");
      else await fileInput.click();
      await (
        await next
      ).setFiles({ name, mimeType: "text/csv", buffer: Buffer.from(value) });
    };

    // Hold only the completion of the local read. Simulate both a failed
    // read and an abort, including a completion delivered after the timeout.
    const holdFiles = () =>
      page.evaluate(() => {
        const timers = window.setTimeout;
        window.setTimeout = ((
          fn: TimerHandler,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms === 30_000 && typeof fn === "function") {
            document.addEventListener("expire-file", () => fn(), {
              once: true,
            });
            return 0;
          }
          return timers(fn, ms, ...args);
        }) as typeof window.setTimeout;
        let sequence = 0;
        FileReader.prototype.readAsArrayBuffer = function (file: File) {
          const bytes = file.arrayBuffer();
          const done = {
            reader: this,
            send(result: ArrayBuffer | null) {
              Object.defineProperty(this.reader, "result", {
                value: result,
                configurable: true,
              });
              this.reader.dispatchEvent(new ProgressEvent("loadend"));
            },
          };
          this.abort = () => done.send(null);
          const name =
            file.name === "retry.csv" ? file.name + ++sequence : file.name;
          document.addEventListener(
            name,
            async (event) => {
              done.send((event as CustomEvent).detail ? null : await bytes);
              document.documentElement.dataset.answered = name;
            },
            { once: true },
          );
        };
      });
    const releaseFile = async (name: string, fail = false) => {
      await page.evaluate(
        ([name, fail]: [string, boolean]) => {
          document.dispatchEvent(new CustomEvent(name, { detail: fail }));
        },
        [name, fail],
      );
      if (name !== "expire-file")
        await page.waitForFunction(
          (name: string) => document.documentElement.dataset.answered === name,
          name,
        );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    };
    for (const order of ["first", "last", "error", "new error", "mouse"]) {
      await scenario(
        `1. second file wins when old read finishes ${order}`,
        async (_, __, go) => {
          await go();
          await open();
          await textarea.fill(original);
          await holdFiles();
          const keyboard = order !== "mouse";
          await choose("one.csv", cidr + ",US,,,", keyboard);
          assert.match(await status.innerText(), /Reading/);
          assert.equal(await previewAction.isEnabled(), false);
          if (!keyboard) assert.equal(await fileInput.isEnabled(), true);
          await choose("two.csv", change, keyboard);
          if (order === "first") {
            await releaseFile("one.csv");
            assert.equal(await previewAction.isEnabled(), false);
            assert.match(await status.innerText(), /Reading/);
          }
          await releaseFile("two.csv", order === "new error");
          await ready();
          if (order !== "first")
            await releaseFile("one.csv", order === "error");
          if (order === "new error") {
            assert.equal(await textarea.inputValue(), original);
            assert.match(await status.innerText(), /Could not read/);
            return;
          }
          assert.equal(await filename(), "two.csv");
          assert.equal(await textarea.inputValue(), change);
          assert.equal((await status.textContent()).trim(), "");
          await button("Preview").press("Enter");
          await boxes.first().waitFor();
          assert.match(await dialog.locator("li").innerText(), /JP/);
          await boxes.first().press("Space");
          await commit();
          assert.deepEqual(await state(), ["JP", null]);
        },
      );
    }
    for (const [kind, reason] of [
      ["size", /1 MiB/],
      ["encoding", /UTF-8/],
      ["read", /Could not read/],
      ["timeout", /30 seconds/],
    ] as const) {
      await scenario(
        `2. preserve paste and retry same path after ${kind}`,
        async (_, __, go) => {
          await go();
          await open();
          await textarea.fill(original);
          const path = join(dir, "retry.csv");
          writeFileSync(
            path,
            kind === "size"
              ? Buffer.alloc(1024 * 1024 + 1)
              : Buffer.from([255]),
          );
          const held = kind === "read" || kind === "timeout";
          if (held) await holdFiles();
          await fileInput.setInputFiles(path);
          if (held)
            await releaseFile(
              kind === "read" ? "retry.csv1" : "expire-file",
              true,
            );
          await ready();
          assert.deepEqual(
            [await textarea.inputValue(), await filename()],
            [original, ""],
          );
          assert.match(await status.innerText(), reason);
          writeFileSync(path, change);
          await fileInput.setInputFiles(path);
          if (held) await releaseFile("retry.csv2");
          if (kind === "timeout") await releaseFile("retry.csv1");
          await ready();
          assert.equal(await textarea.inputValue(), change);
          assert.equal(await filename(), "retry.csv");
        },
      );
    }
    const select = async (field: string, label: string) => {
      await page.locator(`form [id$="-${field}"]`).click();
      await page.getByRole("option", { name: label }).click();
    };
    await scenario("3. import A while editing B", async (_, __, go) => {
      await go();
      await button(`Edit location of ${v6}`).click();
      await select("country", "Japan");
      await open();
      await preview(cidr + ",US,,,\n2001:0DB8:0::/48,US,,,");
      await boxes.first().press("Space");
      await commit();
      assert.deepEqual(await state(), ["US", null]);
      assert.equal(await button("Save location").count(), 1);
      assert.match(
        await page.locator('form [id$="-country"]').innerText(),
        /Japan/,
      );
      await button("Cancel").press("Enter");
      assert.deepEqual(await state(), ["US", null]);
    });
    for (const hidden of [false, true]) {
      await scenario(
        `3. close the ${hidden ? "hidden" : "visible"} editor when its network is imported`,
        async (_, __, go) => {
          await go();
          const edit = button(`Edit location of ${v6}`);
          await edit.click();
          const search = page.locator("#prefix-search");
          if (hidden) {
            await select("country", "Japan");
            await search.fill("192.0.2");
            await edit.waitFor({ state: "detached" });
          }
          await open();
          await preview("2001:0DB8:0::/48,US,,,");
          await boxes.first().press("Space");
          await commit();
          if (hidden) await search.fill("");
          await edit.waitFor();
          assert.equal(await button("Save location").count(), 0);
          await edit.click();
          assert.match(
            await page.locator('form [id$="-country"]').innerText(),
            /United States/,
          );
          assert.deepEqual(await state(), [null, "US"]);
        },
      );
    }

    for (const file of [true, false]) {
      await scenario(
        `4. generated lines remain intact via ${file ? "file" : "paste"}`,
        async (owner, _, go) => {
          for (const [network, city, code, subdivision] of [
            [cidr, "Old, Town", "02108", "MA"],
            ["198.51.100.0/24", "Boston", "AB#12", "MA"],
            ["203.0.113.0/24", '"Town"', '"012"', "MA"],
            ["2001:db8:1::/48", "Tacoma", "98401", "WA"],
          ]) {
            if (network !== cidr) await rows.prefix(owner, id, network);
            await db.query(
              `WITH city AS (INSERT INTO cities(user_id,country_code,subdivision_code,name)
             VALUES ($1,'US',$2,$3) RETURNING id),
             zipcode AS (INSERT INTO zipcodes(user_id,country_code,subdivision_code,city_id,code)
             SELECT $1,'US',$2,id,$4 FROM city RETURNING id,city_id)
             UPDATE prefixes SET country_code='US',subdivision_code=$2,city_id=z.city_id,zipcode_id=z.id
             FROM zipcode z WHERE user_asn_id=$5 AND canonical_cidr=$6`,
              [owner, subdivision, city, code, id, network],
            );
          }
          const output = await new LegacyFeedGenerator().build(
            await new PostgresFeedSource(db).load(id),
            {
              overview: async () => ({ relatedPrefixes: [], originAsn: null }),
            },
            new AbortController().signal,
          );
          const before = await location();
          await go();
          await open();
          const lines = await preview(
            new TextDecoder().decode(output.bytes).replaceAll("\r\n", "\n") +
              v6 +
              ",JP,,,",
            file,
          );
          assert.deepEqual(
            lines.slice(0, 4).map((s) => s.includes("Already up to date")),
            [true, true, true, true],
          );
          assert.equal(await boxes.count(), 1);
          await boxes.first().press("Space");
          await commit();
          before[3] = ["JP", null, null, null];
          assert.deepEqual(await location(), before);
        },
      );
      await scenario(
        `5. extra columns in ${file ? "file" : "paste"}`,
        async (_, __, go) => {
          await go();
          await open();
          for (const [fields, city, zip, extra] of [
            ["US,US-NY,New,York,10001", "New", "York", "10001"],
            ["US,US-CA,Oakland,94607,extra", "Oakland", "94607", "extra"],
          ]) {
            const [line] = await preview(
              "# header\n\n" + cidr + "," + fields,
              file,
            );
            assert.match(line, /Line 3/);
            assert.match(line, /ignor/i);
            for (const value of [city, zip, extra])
              assert.ok(line.includes(value));
            assert.deepEqual(await location(), [blank, blank]);
            if (zip === "York") await button("Edit input").press("Enter");
          }
          await boxes.first().press("Space");
          await commit();
          assert.deepEqual(await location(), [
            ["US", "CA", "Oakland", "94607"],
            blank,
          ]);
        },
      );
    }
    await scenario(
      "7. line limits, other rows remain importable",
      async (_, __, go) => {
        await go();
        await open();
        const sample = cidr + ",US,US-NY,Albany,12207";
        for (const limit of [4096, 4097]) {
          const lines = await preview(
            sample.replace(
              "Albany",
              " ".repeat(limit - sample.length) + "Albany",
            ) +
              "\n" +
              v6 +
              ",JP,,,",
          );
          assert.equal(await boxes.count(), limit === 4096 ? 2 : 1);
          if (limit === 4096) await button("Edit input").press("Enter");
          else assert.match(lines[0], /Line 1.*4,?096.*UTF-16/);
        }
        await boxes.first().press("Space");
        await commit();
        assert.deepEqual(await state(), [null, "JP"]);
      },
    );
    await page.emulateMedia({ colorScheme: "dark" });
    const keyboardOpen = async () => {
      await button("Import geofeed").press("Enter");
      await textarea.waitFor();
      assert.equal(
        await page.evaluate(() =>
          document.documentElement.classList.contains("dark"),
        ),
        true,
      );
    };
    const focused = async (selector: string) => {
      await page.waitForFunction(
        (selector: string) => {
          const el = document.activeElement;
          if (!el?.matches(selector + ":focus-visible")) return false;
          const style = getComputedStyle(el);
          return style.boxShadow !== "none" || style.outlineStyle !== "none";
        },
        selector,
        { timeout: 3000 },
      );
    };
    await scenario(
      "8. distinguish retired US-WA from AU-WA and literal Empty from blank",
      async (owner, _, go) => {
        await db.query(
          `WITH city AS (INSERT INTO cities(user_id,country_code,subdivision_code,name)
          VALUES ($1,'US','WA','Empty') RETURNING id),
          zipcode AS (INSERT INTO zipcodes(user_id,country_code,subdivision_code,city_id,code)
          SELECT $1,'US','WA',id,'Empty' FROM city RETURNING id,city_id)
          UPDATE prefixes SET country_code='US',subdivision_code='WA',city_id=z.city_id,zipcode_id=z.id
          FROM zipcode z WHERE user_asn_id=$2 AND canonical_cidr=$3`,
          [owner, id, cidr],
        );
        await db.query(
          "UPDATE prefixes SET country_code='JP' WHERE user_asn_id=$1 AND canonical_cidr=$2",
          [id, v6],
        );
        await go();
        await keyboardOpen();
        await preview(cidr + ",AU,AU-WA,,\n" + v6 + ",JP,,Empty,Empty");
        await focused("p[tabindex]");
        for (const i of [0, 1]) {
          const box = boxes.nth(i);
          await box.press("Space");
          await focused('[role="checkbox"]');
          const description = await box.evaluate((el: HTMLElement) =>
            document
              .getElementById(el.getAttribute("aria-describedby")!)!
              .textContent!.replace(/\s+/g, " "),
          );
          const line = dialog.locator("li").nth(i);
          if (!i) {
            assert.match(
              description,
              /Current US-WA retired.*After import AU-WA/,
            );
            assert.equal((description.match(/retired/g) ?? []).length, 1);
          }
          for (const j of [2, 3]) {
            const field = line.locator("dd").nth(j);
            const values = await field.locator(":scope > span").allInnerTexts();
            assert.notEqual(values[0], values[1]);
            assert.match(
              description,
              i
                ? /Current Empty.*After import Text “Empty”/
                : /Current Text “Empty”.*After import Empty/,
            );
          }
        }
        await commit();
        assert.deepEqual(await location(), [
          ["AU", "WA", null, null],
          ["JP", null, "Empty", "Empty"],
        ]);
        // The next value itself contains curly quotes. Compare it with
        // both a blank and the word Empty, excluding screen-reader labels.
        await keyboardOpen();
        await preview(
          cidr + ",AU,AU-WA,“Empty”,“Empty”\n" + v6 + ",JP,,“Empty”,“Empty”",
        );
        for (const i of [0, 1]) {
          const line = dialog.locator("li").nth(i);
          for (const j of [2, 3]) {
            const field = line.locator("dd").nth(j);
            const visible = await field.evaluate((el: HTMLElement) => {
              const copy = el.cloneNode(true) as HTMLElement;
              copy
                .querySelectorAll(".sr-only")
                .forEach((label) => label.remove());
              return [...copy.children].map((child) => child.textContent);
            });
            assert.deepEqual(visible, [i ? "“Empty”" : "Empty", "““Empty””"]);
            assert.match(
              await field.textContent(),
              /After import Quoted text ““Empty””/,
            );
          }
        }
      },
    );
    const usable = {
      line: 1,
      cidr,
      current: null,
      next: { country: "JP", subdivision: null, city: null, zipcode: null },
    };
    for (const kind of [
      "duplicate",
      "backwards",
      "over limit",
      "contradictory",
    ]) {
      await scenario(`9. reject ${kind} preview rows`, async (_, __, go) => {
        await go();
        await keyboardOpen();
        const text = change + "\n# comment\n\n" + v6 + ",US,,,";
        await preview(text);
        await boxes.first().press("Space");
        await button("Edit input").press("Enter");
        await focused("textarea");
        const later = { ...usable, cidr: v6, line: 4 };
        const rows =
          kind === "duplicate"
            ? [usable, { ...later, line: 1 }]
            : kind === "backwards"
              ? [later, usable]
              : kind === "over limit"
                ? Array.from({ length: 10_001 }, (_, i) => ({
                    ...usable,
                    line: i + 1,
                  }))
                : [{ ...usable, issue: "empty" }, later];
        await brokenReply(200, {
          code: 0,
          data: { previewId: "a".repeat(64), rows },
        });
        await button("Preview").press("Enter");
        await dialog.locator("ol,textarea:not([readonly])").first().waitFor();
        assert.equal(await boxes.count(), 0);
        assert.equal(await button("Import selected").count(), 0);
        assert.equal(await button("Select all 2").count(), 0);
        assert.equal(await textarea.inputValue(), text);
        assert.match(await status.innerText(), /preview again/i);
        await focused("button");
        await button("Preview").press("Enter");
        await dialog.getByText("Line 4").waitFor();
        assert.equal(await boxes.first().isChecked(), false);
        await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
        await close();
      });
    }
    for (const confirm of [false, true]) {
      await scenario(
        `10. real HTTP 413 on ${confirm ? "confirmation" : "preview"}`,
        async (_, __, go) => {
          await go();
          await keyboardOpen();
          const text =
            cidr +
            ",US,US-CA,Oakland,94607\n#" +
            "\u000b".repeat(confirm ? 524_272 : 524_288);
          assert.ok(Buffer.byteLength(text) < 1024 * 1024);
          // A file keeps the literal U+000B characters even in engines that
          // discard them when Playwright simulates typing into a textarea.
          await fileInput.setInputFiles({
            name: "escaped.csv",
            mimeType: "text/csv",
            buffer: Buffer.from(text),
          });
          await ready();
          assert.ok((await textarea.inputValue()) === text);
          if (confirm) {
            await button("Preview").press("Enter");
            await boxes.first().waitFor();
            await boxes.first().press("Space");
          }
          const response = page.waitForResponse(path);
          await button(confirm ? "Import selected" : "Preview").press("Enter");
          assert.equal((await response).status(), 413);
          assert.ok(
            (await response).request().postDataBuffer().length >
              3 * 1024 * 1024,
          );
          await ready();
          assert.ok((await textarea.inputValue()) === text);
          assert.match(
            await status.innerText(),
            /request.*3 MiB.*comments.*batches/i,
          );
          assert.deepEqual(await state(), [null, null]);
        },
      );
    }
    await scenario(
      "10. the source line limit still applies",
      async (_, __, go) => {
        await go();
        await open();
        const text = "bad\n".repeat(10_001);
        await fileInput.setInputFiles({
          name: "long.csv",
          mimeType: "text/csv",
          buffer: Buffer.from(text),
        });
        await ready();
        await button("Preview").press("Enter");
        await ready();
        assert.ok((await textarea.inputValue()) === text);
        assert.match(await status.innerText(), /10,000/);
      },
    );
    // Hold an actual reply after the browser has decoded it. Even aborting
    // the request now cannot stop the old result reaching the page.
    const delayReply = async (path: string) => {
      await page.addInitScript(
        ({ id, path }: { id: string; path: string }) => {
          if (
            !window.location.pathname.endsWith(id) ||
            sessionStorage.getItem(id)
          )
            return;
          sessionStorage.setItem(id, "delayed");
          const json = Response.prototype.json;
          Response.prototype.json = async function () {
            const value = await json.call(this);
            if (new URL(this.url).pathname.endsWith(path)) {
              Response.prototype.json = json;
              document.documentElement.dataset.held = "yes";
              await new Promise<void>((resolve) =>
                document.addEventListener("release", () => resolve(), {
                  once: true,
                }),
              );
            }
            return value;
          };
        },
        { id, path },
      );
    };
    const releaseReply = async () =>
      page.evaluate(async () => {
        document.dispatchEvent(new Event("release"));
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
    const expireReload = () =>
      page.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = (ms) =>
          ms === 30_000 ? AbortSignal.abort() : timeout(ms);
      });
    const saveOne = async () => {
      await open();
      await preview(change);
      await boxes.first().press("Space");
      await commit();
    };
    for (const failure of ["500", "timeout"]) {
      await scenario(
        `12. initial list arrives after failed reload (${failure})`,
        async (_, __, go) => {
          await delayReply("/prefixes");
          await go();
          await page.locator("html[data-held]").waitFor();
          if (failure === "500")
            await page.route(
              "**/prefixes?*",
              (route: { fulfill(options: object): Promise<void> }) =>
                route.fulfill({ status: 500, json: {} }),
              { times: 1 },
            );
          else await expireReload();
          await saveOne();
          await releaseReply();
          await page
            .getByText(
              /Imported 1 location.*The list could not be reloaded.*reload the page/i,
            )
            .waitFor();
          assert.equal(await page.getByText(/^Loading/).count(), 0);
          assert.equal(await page.locator("tbody tr").count(), 0);
          await page.reload();
          await page
            .locator("tbody tr")
            .filter({ hasText: cidr })
            .getByText(/Japan/)
            .waitFor();
        },
      );
    }
    for (const mode of ["manual", "deselect last", "select again"]) {
      await scenario(
        `13. 51 lines across pages, ${mode} (V5)`,
        async (owner, _, go) => {
          await go();
          await keyboardOpen();
          await preview(
            [
              cidr + ",US,US-MA,Boston,02108",
              ...Array.from(
                { length: 49 },
                (_, i) => `10.0.${i}.0/24,US,US-NY,Skipped ${i},10001`,
              ),
              v6 + ",US,US-CA,Oakland,94607",
            ].join("\n"),
          );
          assert.equal(await boxes.count(), 1);
          if (mode === "manual") await boxes.first().press("Space");
          else await button("Select all 2").press("Enter");
          await button("Next").press("Enter");
          await dialog.getByText("Line 51").waitFor();
          await focused("button");
          assert.equal(await boxes.first().isChecked(), mode !== "manual");
          if (mode === "select again") {
            await button("Deselect all").press("Enter");
            await dialog.getByText("0 selected").waitFor();
            assert.equal(await button("Import selected").isEnabled(), false);
            assert.equal(await boxes.first().isChecked(), false);
          } else await boxes.first().press("Space");
          await button("Previous").press("Enter");
          assert.equal(
            await boxes.first().isChecked(),
            mode !== "select again",
          );
          if (mode === "select again")
            await button("Select all 2").press("Enter");
          const count = mode === "deselect last" ? 1 : 2;
          await dialog.getByText(`${count} selected`).waitFor();
          await commit();
          await page
            .getByText(new RegExp(`Imported ${count} location`))
            .waitFor();
          const expected = [["US", "MA", "Boston", "02108"]];
          if (count === 2) expected.push(["US", "CA", "Oakland", "94607"]);
          assert.deepEqual(
            await location(),
            count === 2 ? expected : [...expected, blank],
          );
          const saved = await db.query(
            "SELECT c.country_code, c.subdivision_code, c.name,z.code FROM cities c FULL JOIN zipcodes z ON c.id=z.city_id WHERE coalesce(c.user_id,z.user_id)=$1 ORDER BY c.name",
            [owner],
          );
          assert.deepEqual(
            saved.rows.map((r) => Object.values(r)),
            expected,
          );
          assert.deepEqual(
            (
              await db.query(
                "SELECT revision,input_revision FROM user_asns WHERE id=$1",
                [id],
              )
            ).rows,
            [{ revision: 2, input_revision: 2 }],
          );
        },
      );
    }
    await scenario(
      "16. a late candidate cannot deactivate prefixes (V6)",
      async (_, session, go) => {
        const found = await sync.sync(session, id, new Date());
        assert.ok(found.kind === "candidate");
        const old = found.candidate;
        await delayReply("/prefix-sync/candidates");
        await go();
        await page.locator("html[data-held]").waitFor();
        await saveOne();
        await releaseReply();
        assert.equal(await button("Confirm deactivation").count(), 0);
        await page.getByText(/Imported 1 location/).waitFor();
        assert.equal(await sync.pendingCandidate(session, id), null);
        await assert.rejects(sync.confirmCandidate(session, id, old.id, old), {
          code: "not_found",
        });
        assert.equal(
          (
            await db.query(
              "SELECT 1 FROM prefixes WHERE user_asn_id=$1 AND route_active",
              [id],
            )
          ).rowCount,
          2,
        );
      },
    );
    await scenario(
      "17. entries added on hidden B are available for A (V7)",
      async (_, __, go) => {
        await go();
        const search = page.locator("#prefix-search");
        await button("Edit location of " + v6).waitFor();
        await search.fill("192.0.2");
        await button("Edit location of " + v6).waitFor({ state: "detached" });
        await open();
        await preview(v6 + ",US,US-MA,Boston,02108");
        await boxes.first().press("Space");
        await commit();
        assert.equal(await search.inputValue(), "192.0.2");
        assert.equal(await button("Edit location of " + v6).count(), 0);
        await button("Edit location of " + cidr).click();
        await select("country", "United States");
        await select("subdivision", "Massachusetts");
        await select("city", "Boston");
        await select("zipcode", "02108");
        assert.deepEqual(await location(), [
          blank,
          ["US", "MA", "Boston", "02108"],
        ]);
      },
    );
    await scenario(
      "18. impossible save count retains input and cannot retry (V8)",
      async (_, __, go) => {
        await go();
        await open();
        await preview(change);
        await boxes.first().press("Space");
        await brokenReply(200, { code: 0, data: { imported: 0 } });
        await button("Import selected").press("Enter");
        await ready();
        assert.match(
          await status.innerText(),
          /Could not tell.*Reload the page to check/,
        );
        assert.equal(await textarea.inputValue(), change);
        assert.equal(await button("Import selected").count(), 0);
        assert.equal(await page.getByText(/Imported 1/).count(), 0);
        await button("Preview").press("Enter");
        await boxes.first().waitFor();
        assert.equal(await boxes.first().isChecked(), false);
        assert.deepEqual(await state(), [null, null]);
      },
    );
    if (failures.length)
      throw new AggregateError(failures, "Import scenarios failed");
    assert.deepEqual(errors, []);
  };
  try {
    await run();
  } catch (error) {
    problems.push(error);
  }
  for (const { label, release } of releases.reverse()) {
    try {
      await release();
      if (testingFailure) console.log("released " + label);
    } catch (error) {
      problems.push(new Error("could not release " + label, { cause: error }));
    }
  }
  if (problems.length) throw new AggregateError(problems, "Import walk failed");
}
void main()
  .then(() => process.exit(0))
  .catch((error) => {
    if (error instanceof AggregateError) {
      for (const failure of error.errors) console.error(failure);
    } else console.error(error);
    process.exit(1);
  });
