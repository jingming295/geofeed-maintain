// Run after `npm run build`, with PG_TEST_DATABASE_URL naming a migrated
// geofeed_test_* database, IDENTITY_* set for the server, and PLAYWRIGHT_MODULE
// plus CHROMIUM_EXECUTABLE pointing at a browser:
//   npx tsx tests/browser/prefix-search.ts
// What only a real server and page can show: manual add answers 405 over HTTP and
// writes nothing, and the search box behaves as the plan's matrix says.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { PostgresIdentityStore } from "../../src/infra/db/identity-store";
import { catalogRows } from "../postgres/catalog-fixture";

const database = process.env.PG_TEST_DATABASE_URL ?? "";
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const port = 34561;
const origin = `http://localhost:${port}`;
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
  for (let i = 0; i < pageSize + 20; i++)
    await admin.query(
      "INSERT INTO prefixes (user_id, user_asn_id, canonical_cidr, route_active) VALUES ($1, $2, $3::cidr, true)",
      [user, record.id, `10.0.${i}.0/24`],
    );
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
