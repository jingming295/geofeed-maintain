// Run after `npm run build` (with `.next/static` copied into
// `.next/standalone/.next/static`), with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/table-columns.ts
// DESIGN.md · Data table: every data table has fixed columns. At 1280px and at
// 1024px beside the open sidebar, the left edge and width of every column
// header stay the same to the pixel across the record's four sorts (IPv4 and
// IPv6 rows), a search and its clearing, Load more and an edit row opening and
// closing; on the versions table while a restore runs; on the city and zipcode
// tables once far longer rows are read; and on the administrator's directory
// (search, Load more, clearing) and resource tables (an edit row). A /80
// network wraps only after a colon or the slash, inside the same Network
// column, while 2404:c140:2300::/40 keeps one line. At every width no page and
// no table scrolls sideways and no cell's content spills out of its cell's
// content box on either side (a retired mark included), with the sans text as
// it is and 8% wider; at 390px that holds with the edit rows open. v10000 and
// 200,000 lines fit the versions table at every width. The
// database's public schema must be migrated; the rows the walk needs are added
// with a per-run suffix.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34571;
const origin = `http://localhost:${port}`;
const pageSize = 50;
const commonIpv6 = "2404:c140:2300::/40";
const longIpv6 = "2001:db8:1234:5678:9abc::/80";

const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(
    `${ok ? "ok" : "NOT OK"} - ${label} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
  );
  assert.ok(ok, label);
};

// The minimal surface of Playwright this walk uses; the module is loaded at
// run time from PLAYWRIGHT_MODULE, so its types are not imported.
type Locator = {
  locator(selector: string, options?: object): Locator;
  first(): Locator;
  nth(index: number): Locator;
  count(): Promise<number>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  waitFor(options?: { state?: string }): Promise<void>;
  evaluate<T>(fn: (element: never) => T): Promise<T>;
  getByRole(role: string, options?: object): Locator;
};
type Page = {
  goto(url: string): Promise<unknown>;
  locator(selector: string, options?: object): Locator;
  getByRole(role: string, options?: object): Locator;
  getByText(text: string | RegExp, options?: object): Locator;
  waitForTimeout(ms: number): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  route(
    url: RegExp,
    handler: (route: {
      fulfill(response: object): Promise<void>;
    }) => Promise<void>,
  ): Promise<void>;
  unroute(url: RegExp): Promise<void>;
  on(event: string, handler: (error: Error) => void): void;
  close(): Promise<void>;
};

async function main() {
  const pool = new Pool({ connectionString: database });
  const admin = await pool.connect();
  const rows = catalogRows(admin, new PostgresIdentityStore(pool));
  const run = randomUUID().slice(0, 8);
  const owner = await rows.user();
  const ownerEmail = (
    await admin.query("SELECT email FROM users WHERE id = $1", [owner])
  ).rows[0].email as string;
  const asNumber = 4_000_000_000 + Math.floor(Math.random() * 100_000_000);
  const record = await rows.record(owner, asNumber);

  // Locations: a retired subdivision (its mark must never be clipped) and a
  // country or region with one of the longest names ISO 3166 has.
  await admin.query(
    `INSERT INTO countries (code, name) VALUES ('DE', 'Germany'), ('HK', 'Hong Kong'),
       ('US', 'United States'), ('GS', 'South Georgia and the South Sandwich Islands')
     ON CONFLICT (code) DO NOTHING`,
  );
  await admin.query(
    `INSERT INTO subdivisions (country_code, code, name, retired_at)
     VALUES ('HK', 'ZZZ', 'Test District', clock_timestamp()), ('US', 'CA', 'California', NULL)
     ON CONFLICT DO NOTHING`,
  );
  const city = async (
    country: string,
    subdivision: string | null,
    name: string,
  ) =>
    (
      await admin.query(
        "INSERT INTO cities (user_id, country_code, subdivision_code, name) VALUES ($1, $2, $3, $4) RETURNING id",
        [owner, country, subdivision, name],
      )
    ).rows[0].id as string;
  const zipcode = async (
    country: string,
    subdivision: string | null,
    cityId: string | null,
    code: string,
  ) =>
    (
      await admin.query(
        "INSERT INTO zipcodes (user_id, country_code, subdivision_code, city_id, code) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [owner, country, subdivision, cityId, code],
      )
    ).rows[0].id as string;
  const kwaiChung = await city("HK", "ZZZ", "Kwai Chung");
  const springfield = await city("US", "CA", "Springfield");
  const berlin = await city("DE", null, "Berlin");
  await zipcode("HK", "ZZZ", kwaiChung, "999077");
  const beverly = await zipcode("US", "CA", springfield, "90210");
  await zipcode("DE", null, berlin, "10115");

  // 60 IPv4 networks round five locations (none, a country, a retired
  // subdivision with a city, a full US location, the long country), every
  // seventh inactive, two of three seen; then IPv6, which sorts after IPv4,
  // so network descending opens on it.
  const places = [
    {},
    { country: "DE" },
    { country: "HK", subdivision: "ZZZ", city: kwaiChung },
    { country: "US", subdivision: "CA", city: springfield, zip: beverly },
    { country: "GS" },
  ] as Array<{
    country?: string;
    subdivision?: string;
    city?: string;
    zip?: string;
  }>;
  const prefix = async (
    cidr: string,
    place: (typeof places)[number],
    active = true,
    seen = true,
  ) =>
    (
      await admin.query(
        `INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active, last_seen_at,
           country_code, subdivision_code, city_id, zipcode_id)
         VALUES ($1, $2, $3::cidr, $4, CASE WHEN $5 THEN clock_timestamp() END, $6, $7, $8, $9)
         RETURNING id`,
        [
          owner,
          record.id,
          cidr,
          active,
          seen,
          place.country ?? null,
          place.subdivision ?? null,
          place.city ?? null,
          place.zip ?? null,
        ],
      )
    ).rows[0].id as string;
  for (let i = 0; i < 60; i++)
    await prefix(`10.1.${i}.0/24`, places[i % 5], i % 7 !== 0, i % 3 !== 0);
  await prefix(commonIpv6, places[2]);
  await prefix(longIpv6, places[4], false, false);
  await prefix("2001:db8:a::/48", places[3]);
  await prefix("2001:db8:b::/48", places[0]);

  // Five retained versions, the serving one with a four-digit number.
  const versions = [
    [1, 1],
    [2, 64],
    [3, 1234],
    [998, 123456],
    [1234, 12],
  ];
  let serving = "";
  for (const [version, lines] of versions)
    serving = (
      await admin.query(
        `INSERT INTO feed_versions (user_asn_id, version, state, content_sha256, byte_size, line_count)
         VALUES ($1, $2, 'successful', $3, $4, $5) RETURNING id`,
        [
          record.id,
          version,
          createHash("sha256").update(`${run}-${version}`).digest("hex"),
          lines * 40,
          lines,
        ],
      )
    ).rows[0].id as string;
  await admin.query(
    "INSERT INTO feed_pointers (user_asn_id, version_id) VALUES ($1, $2)",
    [record.id, serving],
  );
  // The administrator sees the record beside a deleted one and a blocked one.
  await admin.query(
    "INSERT INTO user_asns (user_id, as_number, deleted_at) VALUES ($1, $2, clock_timestamp())",
    [owner, asNumber + 1],
  );
  await admin.query(
    "INSERT INTO user_asns (user_id, as_number, moderation_block, status) VALUES ($1, $2, true, 'inactive')",
    [owner, asNumber + 2],
  );

  // The directory: 60 accounts sharing this run's prefix, in every status, and
  // one with a very long address.
  for (let i = 0; i < 60; i++) {
    const verified = i % 4 !== 0;
    await admin.query(
      `INSERT INTO users (email, password_hash, credential_scheme, status, email_verified_at, verification_source)
       VALUES ($1, 'test-only', 'argon2id', $2, $3, $4)`,
      [
        `tc-${run}-${String(i).padStart(2, "0")}@example.test`,
        ["active", "pending", "disabled"][i % 3],
        verified ? new Date() : null,
        verified ? "email" : null,
      ],
    );
  }
  await admin.query(
    `INSERT INTO users (email, password_hash, credential_scheme, status)
     VALUES ($1, 'test-only', 'argon2id', 'pending')`,
    [
      `tc-${run}-zz-a-very-long-mailbox-name-that-has-to-wrap@a-rather-long-subdomain.example.test`,
    ],
  );
  const operator = await rows.user();
  await admin.query("UPDATE users SET role = 'platform_admin' WHERE id = $1", [
    operator,
  ]);
  const ownerToken = await rows.full(owner);
  const operatorToken = await rows.full(operator);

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
  const errors: string[] = [];
  try {
    for (let i = 0; i < 60; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/api/health`).catch(
        () => null,
      );
      if (up?.ok) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const open = async (token: string, width: number): Promise<Page> => {
      const context = await browser.newContext({
        viewport: { width, height: width < 768 ? 844 : 900 },
      });
      await context.addCookies([
        { name: "geofeed_pg_session", value: token, url: origin },
      ]);
      const page: Page = await context.newPage();
      page.on("pageerror", (error: Error) => errors.push(String(error)));
      return page;
    };
    const settle = (page: Page) => page.waitForTimeout(450);
    const table = (page: Page, index = 0) =>
      page.locator("main table").nth(index);
    // Every shown header cell's left edge and width, to the subpixel.
    const edges = (target: Locator) =>
      target.evaluate((t: HTMLTableElement) =>
        [...t.tHead!.rows[0].cells]
          .filter((cell) => cell.getClientRects().length > 0)
          .map((cell) => {
            const box = cell.getBoundingClientRect();
            return `${box.left}+${box.width}`;
          })
          .join(" "),
      );
    const same = async (label: string, target: Locator, before: string) => {
      const after = await edges(target);
      check(label, after === before, after === before ? "" : { before, after });
    };
    // Nothing scrolls sideways, no table in its box, and no cell's content
    // spills out of its cell's content box, on either side (a right-aligned
    // cell spills to the left, which scrollWidth does not see); a retired
    // mark sits inside its cell. Then the same with the sans text 8% wider: the
    // fixed widths keep more room than any reader needs, since Segoe UI is about
    // as wide as this browser's Liberation Sans and SF at most 4% wider. Mono
    // text is left as it is: DejaVu Sans Mono is as wide as such fonts come.
    const report = (page: Page) =>
      page.evaluate(() => {
        const root = document.documentElement;
        const tables = [...document.querySelectorAll("main table")];
        const cells = [
          ...document.querySelectorAll<HTMLElement>("main th, main td"),
        ].filter((cell) => cell.getClientRects().length > 0);
        // How far each cell's content reaches past its content box. Words
        // for a screen reader only (clipped to nothing) are not on screen; a
        // box that clips its overflow (a truncated select) counts only as far
        // as it shows; an element may reach into the padding as far as its
        // own negative margin takes it (a header's sort button does). The helpers are inline: a named function here would
        // reach the page wrapped in the build's __name helper, which the page
        // does not have.
        const spills = cells.map((cell) => {
          const box = cell.getBoundingClientRect();
          const style = getComputedStyle(cell);
          const left = box.left + parseFloat(style.paddingLeft);
          const right = box.right - parseFloat(style.paddingRight);
          let worst = cell.scrollWidth - cell.clientWidth - 1;
          const walker = document.createTreeWalker(
            cell,
            NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
            (node) => {
              if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
              const seen = getComputedStyle(node);
              return seen.clip === "rect(0px, 0px, 0px, 0px)" ||
                seen.clipPath.startsWith("inset(50%")
                ? NodeFilter.FILTER_REJECT
                : NodeFilter.FILTER_ACCEPT;
            },
          );
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            let rects: DOMRect[];
            let bleedLeft = 0;
            let bleedRight = 0;
            if (node instanceof Text) {
              if (!node.data.trim()) continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              rects = [...range.getClientRects()];
            } else {
              const own = getComputedStyle(node as Element);
              bleedLeft = Math.min(0, parseFloat(own.marginLeft));
              bleedRight = Math.min(0, parseFloat(own.marginRight));
              rects = [...(node as Element).getClientRects()];
            }
            let clipLeft = -Infinity;
            let clipRight = Infinity;
            for (
              let up = node.parentElement;
              up && up !== cell;
              up = up.parentElement
            ) {
              if (getComputedStyle(up).overflowX !== "visible") {
                const clip = up.getBoundingClientRect();
                clipLeft = Math.max(clipLeft, clip.left);
                clipRight = Math.min(clipRight, clip.right);
              }
            }
            for (const rect of rects) {
              if (rect.width === 0) continue;
              const from = Math.max(rect.left, clipLeft) - bleedLeft;
              const to = Math.min(rect.right, clipRight) + bleedRight;
              worst = Math.max(worst, left - from, to - right);
            }
          }
          return { cell, over: worst };
        });
        const marks = [...document.querySelectorAll("main td span")].filter(
          (span) =>
            span.textContent === "retired" && span.getClientRects().length > 0,
        );
        return {
          page: root.scrollWidth - root.clientWidth,
          tables: tables
            .map((t) => t.parentElement!)
            .map((wrap) => wrap.scrollWidth - wrap.clientWidth)
            .filter((over) => over > 0),
          spills: spills
            .filter(({ over }) => over > 0.5)
            .map(
              ({ cell, over }) =>
                `${cell.textContent!.trim().slice(0, 40)} (${over.toFixed(1)}px)`,
            ),
          clippedMarks: marks
            .filter((mark) => {
              const box = mark.getBoundingClientRect();
              const cell = mark.closest("td")!.getBoundingClientRect();
              return box.left < cell.left || box.right > cell.right + 0.5;
            })
            .map((mark) => mark.closest("td")!.textContent),
          marks: marks.length,
        };
      });
    const wider = (page: Page, on: boolean) =>
      page.evaluate(
        on
          ? () => {
              const style = document.createElement("style");
              style.id = "wider-text";
              style.textContent =
                "main table { letter-spacing: 0.04em }" +
                " main table .font-mono, main table .font-mono * { letter-spacing: 0 }";
              document.head.append(style);
            }
          : () => document.getElementById("wider-text")?.remove(),
      );
    const fits = (shown: Awaited<ReturnType<typeof report>>) =>
      shown.page <= 0 &&
      shown.tables.length === 0 &&
      shown.spills.length === 0 &&
      shown.clippedMarks.length === 0;
    const contained = async (label: string, page: Page) => {
      const shown = await report(page);
      check(`${label}: no sideways scroll, no spill`, fits(shown), shown);
      await wider(page, true);
      const wide = await report(page);
      await wider(page, false);
      check(`${label}: room for text 8% wider`, fits(wide), wide);
      return shown;
    };
    // The longest a version and its line count get: v10000, and 200,000
    // lines (the feed's limit), in the Lines column or, in a narrow table,
    // under the version. Written into a copy of the versions table laid out
    // beside it, so the page's own rows are never touched; the answer is how
    // far each shown cell's text reaches past its content box.
    const longestVersion = (page: Page) =>
      page.evaluate(() => {
        const live = document.querySelector<HTMLTableElement>("main table")!;
        const copy = live.cloneNode(true) as HTMLTableElement;
        const row = copy.tBodies[0].rows[0];
        const count = row.cells[2].textContent!;
        for (const node of [...row.cells[0].childNodes])
          if (node instanceof Text) node.remove();
        row.cells[0].prepend("v10000");
        for (const element of row.querySelectorAll("td, span"))
          if (element.children.length === 0 && element.textContent === count)
            element.textContent = "200,000";
        live.after(copy);
        const over = [...row.cells]
          .filter((cell) => cell.getClientRects().length > 0)
          .map((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const text = range.getBoundingClientRect();
            if (text.width === 0) return 0;
            const box = cell.getBoundingClientRect();
            const style = getComputedStyle(cell);
            return Math.max(
              box.left + parseFloat(style.paddingLeft) - text.left,
              text.right - (box.right - parseFloat(style.paddingRight)),
            );
          });
        const narrow = row.cells[2].getClientRects().length === 0;
        copy.remove();
        return { over, narrow };
      });
    // The text of a cell line by line, as laid out.
    const lines = (cell: Locator) =>
      cell.evaluate((td: HTMLElement) => {
        const out: string[] = [];
        let top: number | null = null;
        let line = "";
        const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node as Text;
          for (let i = 0; i < text.data.length; i++) {
            const range = document.createRange();
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            const at = range.getBoundingClientRect().top;
            if (top !== null && at > top + 2) {
              out.push(line);
              line = "";
            }
            if (top === null || at > top + 2) top = at;
            line += text.data[i];
          }
        }
        out.push(line);
        return out;
      });
    const networkCell = (page: Page, cidr: string) =>
      page.locator("main tbody tr td:first-child", { hasText: cidr }).first();
    const sortButton = (page: Page, name: string) =>
      page.locator("main thead").getByRole("button", { name, exact: true });

    for (const width of [1280, 1024]) {
      const at = `${width}px`;
      // The owner's record.
      const page = await open(ownerToken, width);
      await page.goto(`${origin}/manage/asns/${record.id}`);
      await page.locator("main tbody tr").first().waitFor();
      await settle(page);
      if (width === 1024)
        check(
          "the sidebar is open at 1024px",
          (await page
            .locator("aside")
            .evaluate(
              (aside: HTMLElement) => aside.getBoundingClientRect().width,
            )) === 216,
        );
      const prefixes = table(page);
      const start = await edges(prefixes);
      await contained(`${at} record, network ascending`, page);

      await sortButton(page, "Network").click();
      await settle(page);
      const firstNetwork = await page
        .locator("main tbody tr td:first-child")
        .first()
        .evaluate((td: HTMLElement) => td.textContent);
      check(
        `${at} network descending opens on IPv6`,
        firstNetwork === commonIpv6,
        firstNetwork ?? "",
      );
      await same(
        `${at} network descending keeps every column`,
        prefixes,
        start,
      );
      const long = await lines(networkCell(page, longIpv6));
      check(
        `${at} the /80 wraps after a colon or the slash`,
        long.length > 1 &&
          long.join("") === longIpv6 &&
          long.slice(0, -1).every((line) => /[:/]$/.test(line)),
        long,
      );
      const common = await lines(networkCell(page, commonIpv6));
      check(`${at} ${commonIpv6} keeps one line`, common.length === 1, common);
      await contained(`${at} record, network descending`, page);

      await sortButton(page, "Location").click();
      await settle(page);
      await same(
        `${at} location ascending keeps every column`,
        prefixes,
        start,
      );
      await sortButton(page, "Location").click();
      await settle(page);
      await same(
        `${at} location descending keeps every column`,
        prefixes,
        start,
      );
      await sortButton(page, "Network").click();
      await settle(page);
      await same(`${at} back to network ascending`, prefixes, start);

      const box = page.getByRole("searchbox");
      await box.fill("2001:db8");
      await settle(page);
      check(
        `${at} the search found the IPv6 rows`,
        (await page.locator("main tbody tr").count()) === 3,
      );
      await same(`${at} a search keeps every column`, prefixes, start);
      await box.fill("");
      await settle(page);
      check(
        `${at} clearing restores the first page`,
        (await page.locator("main tbody tr").count()) === pageSize,
      );
      await same(`${at} clearing keeps every column`, prefixes, start);

      await page.getByRole("button", { name: "Load more" }).click();
      await page
        .getByRole("button", { name: "Load more" })
        .waitFor({ state: "detached" });
      await settle(page);
      check(
        `${at} Load more reads to the end`,
        (await page.locator("main tbody tr").count()) === 64,
      );
      await same(`${at} Load more keeps every column`, prefixes, start);

      await page
        .getByRole("button", { name: `Edit location of ${longIpv6}` })
        .click();
      await page.getByRole("button", { name: "Save location" }).waitFor();
      await same(`${at} an open edit row keeps every column`, prefixes, start);
      await contained(`${at} record, edit row open`, page);
      await page
        .locator("main tbody")
        .getByRole("button", { name: "Cancel" })
        .click();
      await page
        .getByRole("button", { name: "Save location" })
        .waitFor({ state: "detached" });
      await same(`${at} a closed edit row keeps every column`, prefixes, start);

      // Versions: a restore in flight shows "Restoring…" with its spinner.
      await page.goto(`${origin}/manage/asns/${record.id}/versions`);
      await page.locator("main tbody tr").first().waitFor();
      await settle(page);
      const versionTable = table(page);
      const versionStart = await edges(versionTable);
      await contained(`${at} versions`, page);
      const longest = await longestVersion(page);
      check(
        `${at} v10000 and 200,000 lines fit their columns`,
        !longest.narrow && longest.over.every((over) => over <= 0),
        longest,
      );
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const restoreUrl = /\/feed-versions\/[^/]+\/restore$/;
      await page.route(restoreUrl, async (route) => {
        await held;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ code: "unavailable", message: "held" }),
        });
      });
      await page
        .getByRole("button", { name: "Restore", exact: true })
        .first()
        .click();
      await page.getByText("Restoring…", { exact: true }).waitFor();
      await same(
        `${at} a restore in flight keeps every column`,
        versionTable,
        versionStart,
      );
      await contained(`${at} versions, restoring`, page);
      release();
      await page
        .getByText("Restoring…", { exact: true })
        .waitFor({ state: "detached" });
      await page.unroute(restoreUrl);
      await same(
        `${at} a finished restore keeps every column`,
        versionTable,
        versionStart,
      );

      // Cities and zipcodes: far longer rows read later move nothing.
      await page.goto(`${origin}/manage/locations`);
      await table(page, 1).locator("tbody tr").first().waitFor();
      await settle(page);
      const cityStart = await edges(table(page, 0));
      const zipStart = await edges(table(page, 1));
      await contained(`${at} locations`, page);
      const longCity = await city(
        "GS",
        null,
        `Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch ${run}${width}`,
      );
      await zipcode("GS", null, longCity, `SW1A-1AA-0001-${run}${width}`);
      await page.goto(`${origin}/manage/locations`);
      await table(page, 1).locator("tbody tr").first().waitFor();
      await settle(page);
      await same(
        `${at} a long city keeps every city column`,
        table(page, 0),
        cityStart,
      );
      await same(
        `${at} a long zipcode keeps every zipcode column`,
        table(page, 1),
        zipStart,
      );
      await contained(`${at} locations with long rows`, page);
      await page.close();

      // The administrator's directory and the owner's resources.
      const desk = await open(operatorToken, width);
      await desk.goto(`${origin}/admin/users`);
      await desk.locator("main tbody tr").first().waitFor();
      await settle(desk);
      const users = table(desk);
      const userStart = await edges(users);
      await contained(`${at} directory`, desk);
      const search = desk.locator("#user-search");
      const submit = desk.getByRole("button", { name: "Search", exact: true });
      await search.fill(`tc-${run}-`);
      await submit.click();
      await desk.locator("main tbody tr").first().waitFor();
      await settle(desk);
      check(
        `${at} the search fills a page`,
        (await desk.locator("main tbody tr").count()) === pageSize,
      );
      await same(
        `${at} a directory search keeps every column`,
        users,
        userStart,
      );
      await desk.getByRole("button", { name: "Load more" }).click();
      await desk
        .getByRole("button", { name: "Load more" })
        .waitFor({ state: "detached" });
      await settle(desk);
      check(
        `${at} Load more reads the rest, the long address too`,
        (await desk.locator("main tbody tr").count()) === 61,
      );
      await same(
        `${at} directory Load more keeps every column`,
        users,
        userStart,
      );
      await contained(`${at} directory with the long address`, desk);
      await search.fill("");
      await submit.click();
      await desk.locator("main tbody tr").first().waitFor();
      await settle(desk);
      await same(
        `${at} clearing the search keeps every column`,
        users,
        userStart,
      );

      await search.fill(ownerEmail);
      await submit.click();
      await desk.locator("main tbody tr").first().waitFor();
      await settle(desk);
      await same(`${at} a one-row answer keeps every column`, users, userStart);
      await desk.getByRole("button", { name: "Inspect", exact: true }).click();
      await table(desk, 2).locator("tbody tr").first().waitFor();
      await settle(desk);
      const adminPrefixes = table(desk, 2);
      const adminStart = await edges(adminPrefixes);
      await contained(`${at} resources`, desk);
      await desk
        .getByRole("button", { name: `Edit location of ${longIpv6}` })
        .click();
      await desk.getByRole("button", { name: "Save location" }).waitFor();
      await same(
        `${at} an admin edit row keeps every column`,
        adminPrefixes,
        adminStart,
      );
      await contained(`${at} resources, edit row open`, desk);
      const adminLong = await lines(networkCell(desk, longIpv6));
      check(
        `${at} the administrator's /80 wraps the same way`,
        adminLong.length > 1 &&
          adminLong.slice(0, -1).every((line) => /[:/]$/.test(line)),
        adminLong,
      );
      await desk
        .locator("main tbody")
        .getByRole("button", { name: "Cancel" })
        .click();
      await desk
        .getByRole("button", { name: "Save location" })
        .waitFor({ state: "detached" });
      await same(
        `${at} a closed admin edit row keeps every column`,
        adminPrefixes,
        adminStart,
      );
      await desk.close();
    }

    // A phone: every table fits 390px, edit rows open.
    const phone = await open(ownerToken, 390);
    await phone.goto(`${origin}/manage/asns/${record.id}?sort=-network`);
    await phone.locator("main tbody tr").first().waitFor();
    await settle(phone);
    const phoneLong = await lines(networkCell(phone, longIpv6));
    check(
      "390px: the /80 wraps after a colon or the slash",
      phoneLong.length > 1 &&
        phoneLong.slice(0, -1).every((line) => /[:/]$/.test(line)),
      phoneLong,
    );
    check(
      `390px: ${commonIpv6} keeps one line`,
      (await lines(networkCell(phone, commonIpv6))).length === 1,
    );
    await phone
      .getByRole("button", { name: `Edit location of ${commonIpv6}` })
      .click();
    await phone.getByRole("button", { name: "Save location" }).waitFor();
    const record390 = await contained("390px record, edit row open", phone);
    check("390px: the retired marks are on screen", record390.marks > 0);
    await phone.goto(`${origin}/manage/asns/${record.id}/versions`);
    await phone.locator("main tbody tr").first().waitFor();
    await settle(phone);
    await contained("390px versions", phone);
    const longest390 = await longestVersion(phone);
    check(
      "390px: v10000 and 200,000 lines (under the version) fit",
      longest390.narrow && longest390.over.every((over) => over <= 0),
      longest390,
    );
    check(
      "390px: the serving version says so in its actions cell",
      JSON.stringify(
        await phone.evaluate(() =>
          [...document.querySelectorAll("main td span")]
            .filter(
              (span) =>
                span.textContent === "Serving now" &&
                span.getClientRects().length > 0,
            )
            .map((span) => {
              const cell = span.closest("td")!;
              return cell === cell.parentElement!.lastElementChild;
            }),
        ),
      ) === "[true]",
    );
    await phone.goto(`${origin}/manage/locations`);
    await table(phone, 1).locator("tbody tr").first().waitFor();
    await settle(phone);
    const locations390 = await contained("390px locations", phone);
    check("390px: the locations' retired marks show", locations390.marks >= 2);
    await phone.close();

    const deskPhone = await open(operatorToken, 390);
    await deskPhone.goto(`${origin}/admin/users`);
    await deskPhone.locator("main tbody tr").first().waitFor();
    await settle(deskPhone);
    await contained("390px directory", deskPhone);
    // Enter, not a click: at 390px the page's floating status line lies over
    // the Search button (page layout, outside the tables).
    await deskPhone.locator("#user-search").fill(ownerEmail);
    await deskPhone.locator("#user-search").press("Enter");
    await deskPhone.locator("main tbody tr").first().waitFor();
    await settle(deskPhone);
    await deskPhone
      .getByRole("button", { name: "Inspect", exact: true })
      .click();
    await table(deskPhone, 2).locator("tbody tr").first().waitFor();
    await deskPhone
      .getByRole("button", { name: `Edit location of ${longIpv6}` })
      .click();
    await deskPhone.getByRole("button", { name: "Save location" }).waitFor();
    await contained("390px resources, edit row open", deskPhone);
    await deskPhone.close();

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
