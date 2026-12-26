/* eslint-disable @typescript-eslint/no-require-imports -- CJS harness patches pg before loading the production Next server. */
// Run after npm run build, or set PASSKEY_BROWSER_DEV=1 for targeted source verification.
// Requires PG_TEST_DATABASE_URL and PLAYWRIGHT_MODULE.
// Isolated random schema, loopback HTTPS and Chromium CDP virtual authenticator.
// Restricted sessions finish two-step verification or set up their first factor on
// /identity/mfa; a full session is sent from there to /account, where Change, Replace,
// Regenerate and Reset run on the shared row-form shell (epic 9 stories 2, 4, 5 and 6),
// whose panels unfold and fold: that motion is followed frame by frame in the page.
// Delete account (ticket 10) runs on the same shell and ends on /identity/login.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { randomBytes, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const https = require("node:https");
const root = process.cwd();
const pg = require("pg");
const OriginalPool = pg.Pool;
const schema = "browser_passkey_" + randomUUID().replaceAll("-", "");
const database = process.env.PG_TEST_DATABASE_URL;
assert.match(new URL(database).pathname, /^\/geofeed_test_[a-z0-9_]+$/);
const dir = fs.mkdtempSync("/tmp/opencode/passkey-browser-");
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
const key = randomBytes(32).toString("base64");
const origin = "https://localhost:34459";
Object.assign(process.env, {
  NODE_ENV:
    process.env.PASSKEY_BROWSER_DEV === "1" ? "development" : "production",
  PG_DATABASE_URL: database,
  IDENTITY_ORIGIN: origin,
  IDENTITY_PASSKEY_RP_ID: "localhost",
  IDENTITY_MFA_KEY_ID: "browser",
  IDENTITY_MFA_KEYS: JSON.stringify({ browser: key }),
  IDENTITY_MAIL_KEY_ID: "browser",
  IDENTITY_MAIL_KEYS: JSON.stringify({ browser: key }),
  DATA_DIR: dir + "/data",
  SESSION_SECRET: randomBytes(48).toString("base64"),
});
pg.Pool = class extends OriginalPool {
  constructor(options) {
    super({ ...options, options: `-c search_path=${schema} -c timezone=UTC` });
  }
};
const pool = new pg.Pool({ connectionString: database });
let next, server, browser;
(async () => {
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const journal = JSON.parse(
    fs.readFileSync(root + "/drizzle/meta/_journal.json", "utf8"),
  );
  for (const migration of journal.entries)
    for (const sql of fs
      .readFileSync(root + "/drizzle/" + migration.tag + ".sql", "utf8")
      .split("--> statement-breakpoint"))
      await pool.query(sql.replaceAll('"public".', `"${schema}".`));
  next = require("next")({
    dev: process.env.PASSKEY_BROWSER_DEV === "1",
    dir: root,
    hostname: "localhost",
    port: 34459,
  });
  await next.prepare();
  server = https.createServer(
    {
      key: fs.readFileSync(dir + "/key.pem"),
      cert: fs.readFileSync(dir + "/cert.pem"),
    },
    next.getRequestHandler(),
  );
  await new Promise((resolve) => server.listen(34459, "127.0.0.1", resolve));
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
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const password = "Browser Passkey test password";
  const { hash } = require("@node-rs/argon2");
  const passwordHash = await hash(password, {
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
    outputLen: 32,
  });
  async function account() {
    const email = randomUUID() + "@example.test";
    const id = (
      await pool.query(
        "INSERT INTO users(email,password_hash,credential_scheme,status,email_verified_at,verification_source) VALUES($1,$2,'argon2id','active',clock_timestamp(),'email') RETURNING id",
        [email, passwordHash],
      )
    ).rows[0].id;
    return { email, id };
  }
  // A password-verified (restricted) session on the standalone two-step screen. The
  // password goes through its own endpoint: the sign-in screen would carry on to its
  // own two-step sentence, which opens a passkey account's prompt by itself.
  async function login(a, p = page, secret = password) {
    await pool.query("DELETE FROM identity_rate_counters");
    await p.context().clearCookies();
    const response = await p.request.post(origin + "/api/identity/login", {
      headers: { Origin: origin },
      data: { email: a.email, password: secret },
    });
    assert.equal(response.status(), 200);
    const actions = p.waitForResponse((r) => r.url().endsWith("/mfa/actions"));
    await p.goto(origin + "/identity/mfa");
    assert.equal((await actions).status(), 200);
  }
  async function fullCount(a) {
    return (
      await pool.query(
        "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND purpose='full'",
        [a.id],
      )
    ).rows[0].n;
  }
  async function rows(table, a) {
    return (
      await pool.query(
        `SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,
        [a.id],
      )
    ).rows[0].n;
  }
  function fulfillWith(url, status, body) {
    return page.route(url, (route) =>
      route.fulfill({ status, contentType: "application/json", body }),
    );
  }
  async function invalidSuccess(endpoint, data, button = "Verify") {
    const url = `**/api/identity/${endpoint}`;
    await fulfillWith(
      url,
      200,
      JSON.stringify({ code: 0, message: "Verification complete.", data }),
    );
    const received = page.waitForResponse((r) =>
      r.url().endsWith(`/api/identity/${endpoint}`),
    );
    await page.getByRole("button", { name: button, exact: true }).click();
    await received;
    await page
      .getByRole("status")
      .filter({ hasText: "incomplete server response" })
      .waitFor();
    assert.equal(await page.locator("form").count(), 1);
    assert.equal(
      await page.getByRole("button", { name: "Cancel", exact: true }).count(),
      1,
    );
    await page.unroute(url);
  }
  // The passkey sign-in is one click on the two-step screen: no form stays behind.
  async function invalidPasskeyLogin(data) {
    const url = "**/api/identity/passkey/login";
    await fulfillWith(
      url,
      200,
      JSON.stringify({ code: 0, message: "Verification complete.", data }),
    );
    const received = page.waitForResponse((r) =>
      r.url().endsWith("/api/identity/passkey/login"),
    );
    await page
      .getByRole("button", { name: "Continue with passkey", exact: true })
      .click();
    await received;
    await page
      .getByRole("status")
      .filter({ hasText: "Passkey verification did not complete" })
      .waitFor();
    assert.equal(new URL(page.url()).pathname, "/identity/mfa");
    await page.unroute(url);
  }
  // Account page helpers.
  const regenerateToggle = () =>
    page.getByRole("button", {
      name: "Regenerate recovery codes",
      exact: true,
    });
  const regenerateForm = () =>
    page.getByRole("form", { name: "Regenerate recovery codes" });
  const resetForm = () =>
    page.getByRole("form", { name: "Reset two-step verification" });
  const codesPanel = () =>
    page.getByRole("group", { name: "New recovery codes" });
  const statusLine = (text) =>
    page.getByRole("status").filter({ hasText: text });
  // Focus lands once the form has stood up again, so it is waited for: a field
  // by its name, anything else by its accessible label or its text.
  const focusOn = (want) =>
    page.waitForFunction((name) => {
      const element = document.activeElement;
      const label = element?.getAttribute("aria-labelledby");
      return (
        (element?.getAttribute("name") ||
          element?.getAttribute("aria-label") ||
          document.getElementById(label)?.textContent ||
          element?.textContent?.trim()) === name
      );
    }, want);
  async function codesLeft() {
    return (
      await page
        .locator("dt", { hasText: /^Recovery codes$/ })
        .locator("xpath=following-sibling::dd[1]")
        .innerText()
    )
      .replace(/\s+/g, " ")
      .trim();
  }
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
  // How many columns the codes take; every code stays on one line.
  async function columns() {
    const { tracks, lines } = await codesPanel()
      .locator("ul")
      .evaluate((list) => ({
        tracks: getComputedStyle(list).gridTemplateColumns.split(" ").length,
        lines: [...list.children].map((item) =>
          Math.round(item.getBoundingClientRect().height),
        ),
      }));
    assert.equal(new Set(lines).size, 1, `a code wraps: ${lines}`);
    return tracks;
  }
  async function submitRegenerate(answer) {
    const url = "**/api/identity/*/regenerate";
    if (answer) await fulfillWith(url, answer.status, answer.body);
    const received = page.waitForResponse((r) =>
      r.url().endsWith("/regenerate"),
    );
    await regenerateForm()
      .getByRole("button", { name: "Regenerate codes", exact: true })
      .click();
    await received;
    if (answer) await page.unroute(url);
  }
  /*
   * A row panel's motion (DESIGN.md "Components · Account page"), followed in
   * the page frame by frame, since Playwright's own actions cannot time
   * frames. With `presses` the clock starts at the first one, and each is a
   * click in the page `at` ms in: "toggle" is the row's toggle, anything else
   * a button in its panel by its words. Without, the clock starts when
   * `content` appears in the panel. Each sample records `content`: its copies,
   * its height (the panel's child holding it), the opacity it shows at (up to
   * the panel), whether it is inert, whether anything from it up to the panel
   * clips, and its codes; then the panel's form, the toggle's aria-expanded,
   * where focus is and whether the page scrolls sideways.
   */
  function watchPanel({ toggle, content, presses, ms }) {
    const button = document.querySelector(`button[aria-label="${toggle}"]`);
    const panel = document.getElementById(button.getAttribute("aria-controls"));
    const frames = [];
    let start = performance.now();
    const sample = (event) => {
      const copies = panel.querySelectorAll(content);
      const element = copies[0] ?? null;
      let box = element;
      while (box && box.parentElement !== panel) box = box.parentElement;
      let opacity = element ? 1 : 0;
      let clipped = false;
      for (
        let node = element;
        node && node !== panel;
        node = node.parentElement
      ) {
        const style = getComputedStyle(node);
        opacity *= Number(style.opacity);
        if (style.overflowX !== "visible" || style.overflowY !== "visible")
          clipped = true;
      }
      const form = panel.querySelector("form");
      const status = panel.querySelector('[role="status"]');
      let statusBox = status;
      while (statusBox && statusBox.parentElement !== panel)
        statusBox = statusBox.parentElement;
      const focused = document.activeElement;
      const root = document.documentElement;
      frames.push({
        t: Math.round(performance.now() - start),
        event,
        copies: copies.length,
        height: box ? box.getBoundingClientRect().height : 0,
        opacity,
        inert: Boolean(element?.closest("[inert]")),
        clipped,
        codes: element
          ? [...element.querySelectorAll("li")].map((li) => li.textContent)
          : [],
        form: !form ? "gone" : form.closest("[inert]") ? "inert" : "open",
        statusText: status ? status.textContent : "",
        statusHeight: statusBox ? statusBox.getBoundingClientRect().height : 0,
        expanded: button.getAttribute("aria-expanded"),
        focus:
          !focused || focused === document.body
            ? "body"
            : focused.getAttribute("name") ||
              focused.getAttribute("aria-label") ||
              document.getElementById(focused.getAttribute("aria-labelledby"))
                ?.textContent ||
              focused.textContent.trim(),
        sideways: root.scrollWidth > root.clientWidth,
      });
    };
    const press = (name) => {
      sample(`before ${name}`);
      (name === "toggle"
        ? button
        : [...panel.querySelectorAll("button")].find(
            (candidate) => candidate.textContent.trim() === name,
          )
      ).click();
    };
    window.followed = new Promise((resolve) => {
      const run = () => {
        start = performance.now();
        for (const { at, name } of presses)
          if (at) setTimeout(() => press(name), at);
          else press(name);
        if (!presses.length) sample("appeared");
        requestAnimationFrame(function frame() {
          sample("frame");
          if (performance.now() - start < ms) requestAnimationFrame(frame);
          else resolve(frames);
        });
      };
      if (presses.length) return run();
      const observer = new MutationObserver(() => {
        if (!panel.querySelector(content)) return;
        observer.disconnect();
        run();
      });
      observer.observe(panel, { childList: true, subtree: true });
    });
  }
  async function follow(
    toggle,
    content,
    { presses = [], ms = 400, then } = {},
  ) {
    await page.evaluate(watchPanel, { toggle, content, presses, ms });
    if (then) await then();
    return page.evaluate(() => window.followed);
  }
  const framesOf = (samples) => samples.filter((f) => f.event === "frame");
  // Opening: about 80ms in, the panel is partway, lower than it ends and still
  // fading in; by 300ms it is all there, unclipped, with focus on `focus`.
  // Returns its open height.
  function unfolds(samples, focus) {
    const frames = framesOf(samples);
    const full = frames.at(-1).height;
    assert.ok(full > 40, `the panel never opened: ${full}px`);
    const near = frames.reduce((best, f) =>
      Math.abs(f.t - 80) < Math.abs(best.t - 80) ? f : best,
    );
    assert.ok(
      near.t >= 40 &&
        near.t <= 140 &&
        near.height > 0 &&
        near.height < full - 1 &&
        near.opacity > 0 &&
        near.opacity < 1,
      `not partway about 80ms in: ${JSON.stringify(near)}, open ${full}px`,
    );
    const open = frames.find((f) => f.t >= 300);
    assert.ok(
      Math.abs(open.height - full) < 0.5 &&
        open.opacity === 1 &&
        !open.clipped &&
        open.focus === focus,
      `not open by 300ms: ${JSON.stringify(open)}, open ${full}px`,
    );
    assert.ok(
      samples.every((f) => f.copies <= 1 && !f.sideways),
      "a second copy, or the page scrolls sideways",
    );
    return full;
  }
  // Closing: from the first frame the toggle reads collapsed, focus is on
  // `focus` and the folding panel is inert; it folds, and within 300ms it has
  // left the DOM.
  function folds(samples, focus) {
    const [before] = samples;
    const frames = framesOf(samples);
    const [first] = frames;
    assert.ok(
      before.expanded === "true" &&
        first.expanded === "false" &&
        first.copies === 1 &&
        first.inert &&
        first.focus === focus,
      `not closed at once: ${JSON.stringify(first)}`,
    );
    assert.ok(
      frames.some(
        (f) => f.copies === 1 && f.height > 0 && f.height < before.height - 1,
      ),
      "the panel never folded",
    );
    const gone = frames.find((f) => f.copies === 0);
    assert.ok(
      gone && gone.t <= 300 && gone.focus === focus,
      `not gone by 300ms: ${JSON.stringify(gone ?? frames.at(-1))}`,
    );
    assert.ok(
      samples.every((f) => !f.sideways),
      "the page scrolls sideways",
    );
  }
  // A message on the status line folds back with the closing panel: in some
  // frame it is partway, its words still there, and within 300ms it has
  // cleared with no height left; it never drops to nothing in one frame.
  function statusFolds(samples) {
    const [before] = samples;
    const frames = framesOf(samples);
    assert.ok(
      before.statusText && before.statusHeight > 0,
      `no message to fold: ${JSON.stringify(before)}`,
    );
    assert.ok(
      frames.some(
        (f) =>
          f.statusText === before.statusText &&
          f.statusHeight > 0 &&
          f.statusHeight < before.statusHeight - 1,
      ),
      "the status line never folded",
    );
    const cleared = frames.find((f) => f.statusText === "");
    assert.ok(
      cleared && cleared.t <= 300 && cleared.statusHeight < 0.5,
      `not cleared by 300ms: ${JSON.stringify(cleared ?? frames.at(-1))}`,
    );
    assert.ok(
      frames.every((f) => f.statusText === "" || f.statusHeight > 0),
      "the message lost its height before it cleared",
    );
  }
  const recoveryCode = /^[0-9a-f]{8}(-[0-9a-f]{8}){3}$/;
  const lostCodes =
    "Couldn't confirm the new codes. Regenerate again to get a set you can save.";
  const mismatch =
    "Your password or second factor didn't match. Nothing changed.";

  /*
   * Passkey account, restricted session on /identity/mfa: options failure, then
   * first-time setup with malformed answers before the real one.
   */
  const a = await account();
  await login(a);
  await page.route("**/api/identity/mfa/actions", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: '{"code":"unavailable"}',
    }),
  );
  const refused = page.waitForResponse((r) => r.url().endsWith("/mfa/actions"));
  await page.reload();
  assert.equal((await refused).status(), 503);
  // Without the options nothing is offered, and the status line says so in
  // place of "Checking your verification options…" (story 9.6; until then the
  // loading line stayed up and hid this message).
  await page
    .getByRole("status")
    .filter({
      hasText:
        "Unable to load verification options. Verification service is unavailable. Try later. Reload this page to retry, or sign in again.",
    })
    .waitFor();
  assert.equal(
    await page.getByText("Checking your verification options").count(),
    0,
  );
  assert.equal(await page.getByRole("button").count(), 0);
  await page.unroute("**/api/identity/mfa/actions");
  await page.reload();
  await page
    .getByRole("button", { name: "Set up a passkey", exact: true })
    .click();
  await invalidSuccess("passkey/setup", {});
  await invalidSuccess("passkey/setup", { purpose: "full" });
  assert.equal(await fullCount(a), 0);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page
    .getByRole("heading", { name: "Save your recovery codes" })
    .waitFor();
  const codes = (await page.locator("pre").innerText()).split("\n");
  assert.equal(codes.length, 10);
  assert.equal(await fullCount(a), 1);
  // The screen is done with a full session: opening it again lands on the account page.
  await page.goto(origin + "/identity/mfa");
  assert.equal(new URL(page.url()).pathname, "/account");
  await page.getByRole("heading", { name: "Your account." }).waitFor();

  // Recovery-code sign-in on the two-step screen, a malformed answer first.
  await login(a);
  await page
    .getByRole("button", { name: "Use a recovery code", exact: true })
    .click();
  await page.getByLabel("Recovery code", { exact: true }).fill(codes[0]);
  await invalidSuccess("mfa/recovery", {});
  assert.equal(await fullCount(a), 1);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.waitForURL(origin + "/app");
  assert.equal(await fullCount(a), 2);

  // Passkey sign-in on the two-step screen: cancelled, malformed, then real.
  await login(a);
  // Browser cancellation is injected at the browser API boundary, never the server verifier.
  await page.evaluate(() => {
    navigator.credentials.get = () =>
      Promise.reject(new DOMException("Cancelled", "NotAllowedError"));
  });
  await page
    .getByRole("button", { name: "Continue with passkey", exact: true })
    .click();
  await page
    .getByRole("status")
    .filter({ hasText: "Passkey verification did not complete." })
    .waitFor();
  assert.equal(await fullCount(a), 2);
  await page.reload();
  await invalidPasskeyLogin({});
  await invalidPasskeyLogin({ purpose: "password_verified" });
  assert.equal(await fullCount(a), 2);
  await page
    .getByRole("button", { name: "Continue with passkey", exact: true })
    .click();
  await page.waitForURL(origin + "/app");
  assert.equal(await fullCount(a), 3);

  /*
   * Regenerate on /account with the virtual passkey (this session signed in with
   * the passkey, so it holds no recovery evidence): answers that are lost or
   * refused change nothing on the page; the real one shows 10 codes once.
   */
  await pool.query("DELETE FROM identity_rate_counters");
  await page.goto(origin + "/account");
  assert.equal(await codesLeft(), "9 of 10 left");
  await regenerateToggle().click();
  await regenerateForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  for (const answer of [
    { status: 200, body: '{"verified":true}' },
    { status: 200, body: '{"code":0,"data":{}}' },
    { status: 200, body: '{"code":0,"data":{"recoveryCodes":[]}}' },
    {
      status: 200,
      body: JSON.stringify({
        code: 0,
        data: { recoveryCodes: [...codes.slice(0, 9), codes[0]] },
      }),
    },
    { status: 502, body: "<html>Bad gateway</html>" },
  ]) {
    await submitRegenerate(answer);
    await statusLine(lostCodes).waitFor();
    assert.equal(await codesPanel().count(), 0);
  }
  await submitRegenerate({ status: 429, body: '{"code":"rate_limited"}' });
  await statusLine("Too many attempts. Try again in 15 minutes.").waitFor();
  await page.evaluate(() => {
    navigator.credentials.get = () =>
      Promise.reject(new DOMException("Cancelled", "NotAllowedError"));
  });
  await regenerateForm()
    .getByRole("button", { name: "Regenerate codes", exact: true })
    .click();
  await statusLine("The passkey prompt was closed. Nothing changed.").waitFor();
  await page.evaluate(() => delete navigator.credentials.get);
  await regenerateForm()
    .getByLabel("Current password", { exact: true })
    .fill("Not the " + password);
  await submitRegenerate();
  await statusLine(mismatch).waitFor();
  assert.equal(await codesLeft(), "9 of 10 left");
  assert.equal(await codesPanel().count(), 0);

  // The real one, on a phone: the device prompt is held open to see the form wait.
  // Every try above spent the shared MFA budget (10 per account and source).
  await pool.query("DELETE FROM identity_rate_counters");
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll();
  await regenerateForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await page.evaluate(() => {
    navigator.credentials.get = () =>
      Promise.reject(new DOMException("Cancelled", "NotAllowedError"));
  });
  await regenerateForm()
    .getByRole("button", { name: "Regenerate codes", exact: true })
    .click();
  await statusLine("The passkey prompt was closed. Nothing changed.").waitFor();
  await focusOn("password");
  await page.evaluate(() => delete navigator.credentials.get);
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      new Promise((resolve, reject) => {
        window.releasePrompt = () => get(options).then(resolve, reject);
      });
  });
  await regenerateForm()
    .getByRole("button", { name: "Regenerate codes", exact: true })
    .click();
  await statusLine("Confirm with your passkey…").waitFor();
  assert.ok(
    await regenerateForm()
      .getByRole("button", { name: "Regenerating…" })
      .isDisabled(),
  );
  // The codes take the form's place: the form folds away, inert, while the
  // codes unfold, all 10 of them there from the panel's first frame on.
  const codesUnfolding = await follow(
    "Regenerate recovery codes",
    '[role="group"]',
    { then: () => page.evaluate(() => window.releasePrompt()) },
  );
  unfolds(codesUnfolding, "New recovery codes");
  assert.equal(codesUnfolding[0].form, "inert");
  assert.equal(codesUnfolding.at(-1).form, "gone");
  assert.equal(codesUnfolding[0].codes.length, 10);
  assert.ok(
    codesUnfolding.every(
      (f) => f.codes.join() === codesUnfolding[0].codes.join(),
    ),
  );
  await codesPanel().waitFor();
  // The new codes take the focus, so the next Tab reaches Copy codes.
  await focusOn("New recovery codes");
  await statusLine(
    "Save these 10 codes now. They won't be shown again, and your old codes no longer work.",
  ).waitFor();
  const fresh = await codesPanel().locator("li").allInnerTexts();
  assert.equal(fresh.length, 10);
  assert.equal(new Set(fresh).size, 10);
  for (const code of fresh) {
    assert.match(code, recoveryCode);
    assert.ok(!codes.includes(code));
  }
  await regenerateForm().waitFor({ state: "detached" });
  await noSideScroll();
  assert.equal(await columns(), 1);
  // Nothing refreshes the page while the codes are on screen.
  assert.equal(await codesLeft(), "9 of 10 left");
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await columns(), 2);
  await codesPanel()
    .getByRole("button", { name: "Copy codes", exact: true })
    .click();
  await codesPanel()
    .getByRole("button", { name: "Copied", exact: true })
    .waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    fresh.join("\n"),
  );
  // Done folds the codes away: all 10 stay in the panel, unchanged, in every
  // frame until it has left the DOM, and focus goes back to the row's
  // Regenerate.
  const codesFolding = await follow(
    "Regenerate recovery codes",
    '[role="group"]',
    { presses: [{ at: 0, name: "Done" }] },
  );
  folds(codesFolding, "Regenerate recovery codes");
  statusFolds(codesFolding);
  assert.ok(
    codesFolding
      .filter((f) => f.copies)
      .every((f) => f.codes.join("\n") === fresh.join("\n")),
  );
  await codesPanel().waitFor({ state: "detached" });
  // Dismissing the codes refreshes the page: the row now counts the new set.
  await page
    .locator("dd")
    .filter({ hasText: /^10 of 10 left$/ })
    .waitFor();
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM mfa_recovery_codes WHERE user_id=$1 AND consumed_at IS NULL",
        [a.id],
      )
    ).rows[0].n,
    10,
  );
  // Shown once: a reload has no trace of them.
  await page.reload();
  await page.getByRole("heading", { name: "Your account." }).waitFor();
  assert.equal(await codesLeft(), "10 of 10 left");
  assert.ok(!(await page.content()).includes(fresh[0]));

  // An old code no longer signs in; a new one does, and leaves recovery evidence.
  await login(a);
  await page
    .getByRole("button", { name: "Use a recovery code", exact: true })
    .click();
  await page.getByLabel("Recovery code", { exact: true }).fill(codes[1]);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page
    .getByRole("status")
    .filter({ hasText: "Verification failed" })
    .waitFor();
  assert.equal(await fullCount(a), 3);
  await page.getByLabel("Recovery code", { exact: true }).fill(fresh[0]);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.waitForURL(origin + "/app");
  assert.equal(await fullCount(a), 4);

  // A second browser signed in to the same account.
  const second = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await second.newPage();
  await login(a, other);
  await other
    .getByRole("button", { name: "Use a recovery code", exact: true })
    .click();
  await other.getByLabel("Recovery code", { exact: true }).fill(fresh[1]);
  await other.getByRole("button", { name: "Verify", exact: true }).click();
  await other.waitForURL(origin + "/app");
  await other.goto(origin + "/account");
  await other.getByRole("heading", { name: "Your account." }).waitFor();

  /*
   * Reset on /account with recovery evidence: the password alone, no prompt. Every
   * session ends, this one and the other browser's too.
   */
  await pool.query("DELETE FROM identity_rate_counters");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/account");
  assert.equal(await codesLeft(), "8 of 10 left");
  await page
    .getByRole("button", {
      name: "Reset two-step verification",
      expanded: false,
    })
    .click();
  await resetForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await noSideScroll();
  await fulfillWith(
    "**/api/identity/passkey/reset",
    200,
    '{"code":0,"data":{}}',
  );
  await resetForm()
    .getByRole("button", { name: "Reset two-step verification", exact: true })
    .click();
  await statusLine(
    "Couldn't tell whether two-step verification was reset. Reload to check.",
  ).waitFor();
  await page.unroute("**/api/identity/passkey/reset");
  assert.equal(new URL(page.url()).pathname, "/account");
  assert.equal(await rows("passkey_credentials", a), 1);
  const sent = page.waitForRequest((r) =>
    r.url().endsWith("/api/identity/passkey/reset"),
  );
  await resetForm()
    .getByRole("button", { name: "Reset two-step verification", exact: true })
    .click();
  assert.deepEqual(Object.keys((await sent).postDataJSON()).sort(), [
    "challenge",
    "password",
  ]);
  await page.waitForURL(origin + "/identity/login");
  assert.equal(await rows("passkey_credentials", a), 0);
  assert.equal(await rows("mfa_recovery_codes", a), 0);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL",
        [a.id],
      )
    ).rows[0].n,
    0,
  );
  // The other browser's next page load goes to sign-in.
  await other.goto(origin + "/account");
  assert.equal(new URL(other.url()).pathname, "/identity/login");
  await second.close();
  // Signing in again leads to setting up a new factor.
  await pool.query("DELETE FROM identity_rate_counters");
  await page.getByLabel("Email", { exact: true }).fill(a.email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByText("Finish signing in by setting up").waitFor();

  /*
   * Authenticator account: first-time setup on /identity/mfa, then Regenerate with
   * recovery evidence and the authenticator Reset on /account.
   */
  await page.setViewportSize({ width: 1280, height: 900 });
  const b = await account();
  await login(b);
  await page
    .getByRole("button", { name: "Set up an authenticator app", exact: true })
    .click();
  const uri = await page
    .getByLabel("Authenticator setup", { exact: true })
    .inputValue();
  const setupCodes = (await page.locator("pre").innerText()).split("\n");
  assert.equal(setupCodes.length, 10);
  const secret = new URL(uri).searchParams.get("secret");
  const { generate } = await import("otplib");
  // The code `offset` steps of 30 seconds from now. One for a past step is only
  // a step from being refused: near a boundary, wait it out and sign after.
  async function totp(key, offset) {
    const left = 30000 - (Date.now() % 30000);
    if (offset < 0 && left < 5000)
      await new Promise((resolve) => setTimeout(resolve, left + 50));
    return generate({
      secret: key,
      epoch: Math.floor(Date.now() / 30000) * 30 + offset * 30,
      algorithm: "sha1",
      digits: 6,
      period: 30,
    });
  }
  const otp = (offset) => totp(secret, offset);
  await page.getByLabel("I saved my recovery codes", { exact: true }).check();
  // Six digits submit themselves, so the malformed answer is in place first.
  await fulfillWith(
    "**/api/identity/mfa/setup",
    200,
    JSON.stringify({ code: 0, message: "Verification complete.", data: {} }),
  );
  await page
    .getByLabel("Six-digit authenticator code", { exact: true })
    .fill(await otp(-1));
  await page
    .getByRole("status")
    .filter({ hasText: "incomplete server response" })
    .waitFor();
  assert.equal(await page.locator("form").count(), 1);
  await page.unroute("**/api/identity/mfa/setup");
  assert.equal(await fullCount(b), 0);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.waitForURL(origin + "/app");
  assert.equal(await fullCount(b), 1);
  await page.goto(origin + "/identity/mfa");
  assert.equal(new URL(page.url()).pathname, "/account");

  // A recovery-code sign-in; the screen offers the authenticator's code first.
  await login(b);
  await page
    .getByLabel("Six-digit authenticator code", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByRole("button", { name: "Use a recovery code", exact: true })
    .click();
  await page.getByLabel("Recovery code", { exact: true }).fill(setupCodes[0]);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.waitForURL(origin + "/app");

  await pool.query("DELETE FROM identity_rate_counters");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/account");
  assert.equal(await codesLeft(), "9 of 10 left");
  assert.equal(
    await page.getByRole("button", { name: "Replace passkey" }).count(),
    0,
  );
  // Within 10 minutes of the recovery sign-in a blank code is fine.
  await regenerateToggle().click();
  await regenerateForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  assert.equal(
    await regenerateForm()
      .getByLabel("Authenticator code", { exact: true })
      .inputValue(),
    "",
  );
  await noSideScroll();
  // Run at full width: the passkey account's succeeded on a phone.
  await page.setViewportSize({ width: 1280, height: 900 });
  const regenerated = page.waitForRequest((r) =>
    r.url().endsWith("/api/identity/mfa/regenerate"),
  );
  await submitRegenerate();
  assert.deepEqual(Object.keys((await regenerated).postDataJSON()).sort(), [
    "challenge",
    "password",
  ]);
  await codesPanel().waitFor();
  const totpCodes = await codesPanel().locator("li").allInnerTexts();
  assert.equal(new Set(totpCodes).size, 10);
  assert.equal(await codesLeft(), "9 of 10 left");
  assert.equal(await columns(), 2);
  await codesPanel().getByRole("button", { name: "Done", exact: true }).click();
  await page
    .locator("dd")
    .filter({ hasText: /^10 of 10 left$/ })
    .waitFor();

  // The evidence is spent: Reset asks for the authenticator's code. Checked open
  // on a phone, run at full width (the passkey account's ran on a phone).
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", {
      name: "Reset two-step verification",
      expanded: false,
    })
    .click();
  await resetForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  await noSideScroll();
  await page.setViewportSize({ width: 1280, height: 900 });
  await resetForm()
    .getByRole("button", { name: "Reset two-step verification", exact: true })
    .click();
  await statusLine(
    "Enter the 6-digit code from your authenticator app.",
  ).waitFor();
  await focusOn("code");
  const now = await otp(0);
  const wrong = [await otp(3), await otp(4)].find(
    (code) => code !== now && code !== "000000",
  );
  await resetForm()
    .getByLabel("Authenticator code", { exact: true })
    .fill(wrong);
  await resetForm()
    .getByRole("button", { name: "Reset two-step verification", exact: true })
    .click();
  await statusLine(mismatch).waitFor();
  await focusOn("password");
  assert.equal(await rows("mfa_credentials", b), 1);
  // Held at the network so the waiting form can be seen.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route("**/api/identity/mfa/reset", async (route) => {
    await held;
    await route.continue();
  });
  await resetForm()
    .getByLabel("Authenticator code", { exact: true })
    .fill(await otp(0));
  await resetForm()
    .getByRole("button", { name: "Reset two-step verification", exact: true })
    .click();
  assert.ok(
    await resetForm().getByRole("button", { name: "Resetting…" }).isDisabled(),
  );
  release();
  await page.waitForURL(origin + "/identity/login");
  await page.unroute("**/api/identity/mfa/reset");
  assert.equal(await rows("mfa_credentials", b), 0);
  assert.equal(await rows("mfa_recovery_codes", b), 0);

  /*
   * Change and Replace on /account (stories 9.4 and 9.2, on the shared shell
   * since 9.6). A new passkey account and a second browser signed in with a
   * recovery code. Change: the browser's length check and every refusal and a
   * lost answer change nothing; the real change signs the second browser out,
   * and only the new password signs in.
   */
  const c = await account();
  await login(c);
  await page
    .getByRole("button", { name: "Set up a passkey", exact: true })
    .click();
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page
    .getByRole("heading", { name: "Save your recovery codes" })
    .waitFor();
  const cCodes = (await page.locator("pre").innerText()).split("\n");
  assert.equal(cCodes.length, 10);
  const elsewhereContext = await browser.newContext({
    ignoreHTTPSErrors: true,
  });
  const elsewhere = await elsewhereContext.newPage();
  await login(c, elsewhere);
  await elsewhere
    .getByRole("button", { name: "Use a recovery code", exact: true })
    .click();
  await elsewhere.getByLabel("Recovery code", { exact: true }).fill(cCodes[0]);
  await elsewhere.getByRole("button", { name: "Verify", exact: true }).click();
  await elsewhere.waitForURL(origin + "/app");

  const changed = [
    "Browser Passkey changed password one",
    "Browser Passkey changed password two",
  ];
  const changeToggle = (expanded) =>
    page.getByRole("button", { name: "Change password", expanded });
  const changeForm = () => page.getByRole("form", { name: "Change password" });
  async function submitChange(current, next) {
    await changeForm()
      .getByLabel("Current password", { exact: true })
      .fill(current);
    await changeForm().getByLabel("New password", { exact: true }).fill(next);
    await changeForm()
      .getByRole("button", { name: "Change password", exact: true })
      .click();
  }
  const storedHash = async () =>
    (await pool.query("SELECT password_hash FROM users WHERE id=$1", [c.id]))
      .rows[0].password_hash;
  const activeSessions = (n) =>
    page.waitForFunction(
      (count) =>
        document
          .querySelector('section[aria-labelledby="account-sessions"]')
          ?.innerText.includes(`${count} active`),
      n,
    );

  await pool.query("DELETE FROM identity_rate_counters");
  await page.goto(origin + "/account");
  await page.getByRole("heading", { name: "Your account." }).waitFor();
  await activeSessions(2);
  const hashBefore = await storedHash();
  // The form opens and closes with motion, at 390px and 1280px: about 80ms in
  // it is partway open, by 300ms all there, unclipped, with the cursor in it;
  // Cancel collapses the toggle and makes the folding form inert at once, and
  // within 300ms the form is gone with focus on the toggle. The page never
  // scrolls sideways meanwhile.
  let unfolded;
  for (const [width, height] of [
    [390, 844],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    unfolded = unfolds(
      await follow("Change password", "form", {
        presses: [{ at: 0, name: "toggle" }],
      }),
      "currentPassword",
    );
    folds(
      await follow("Change password", "form", {
        presses: [{ at: 0, name: "Cancel" }],
      }),
      "Change password",
    );
  }
  // Under reduced motion each end comes in the first frame: all there, or
  // gone (its removal from the DOM aside).
  await page.emulateMedia({ reducedMotion: "reduce" });
  const [opensAtOnce] = framesOf(
    await follow("Change password", "form", {
      presses: [{ at: 0, name: "toggle" }],
      ms: 50,
    }),
  );
  assert.ok(
    Math.abs(opensAtOnce.height - unfolded) < 0.5 &&
      opensAtOnce.opacity === 1 &&
      opensAtOnce.focus === "currentPassword",
    `not open at once: ${JSON.stringify(opensAtOnce)}, open ${unfolded}px`,
  );
  await submitChange(password, "too short");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  const [goesAtOnce] = framesOf(
    await follow("Change password", "form", {
      presses: [{ at: 0, name: "Cancel" }],
      ms: 50,
    }),
  );
  assert.ok(
    (goesAtOnce.copies === 0 ||
      (goesAtOnce.height === 0 && goesAtOnce.opacity === 0)) &&
      goesAtOnce.statusHeight < 0.5,
    `not gone at once: ${JSON.stringify(goesAtOnce)}`,
  );
  await changeForm().waitFor({ state: "detached" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // The toggle pressed again during the fold turns it back: one form, open,
  // not inert, focus in it. The checks below run on that form.
  await follow("Change password", "form", {
    presses: [{ at: 0, name: "toggle" }],
  });
  const turned = await follow("Change password", "form", {
    presses: [
      { at: 0, name: "Cancel" },
      { at: 60, name: "toggle" },
    ],
    ms: 460,
  });
  const midFold = turned.find((f) => f.event === "before toggle");
  assert.ok(
    midFold.copies === 1 &&
      midFold.inert &&
      midFold.height > 0 &&
      midFold.height < unfolded - 1,
    `not pressed during the fold: ${JSON.stringify(midFold)}`,
  );
  const turnedBack = turned.at(-1);
  assert.deepEqual(
    {
      copies: turnedBack.copies,
      inert: turnedBack.inert,
      expanded: turnedBack.expanded,
      height: Math.round(turnedBack.height),
      opacity: turnedBack.opacity,
      clipped: turnedBack.clipped,
      focus: turnedBack.focus,
    },
    {
      copies: 1,
      inert: false,
      expanded: "true",
      height: Math.round(unfolded),
      opacity: 1,
      clipped: false,
      focus: "currentPassword",
    },
  );
  assert.ok(turned.every((f) => f.copies <= 1));
  // Cancel with a message showing: the message folds away with the form,
  // then the row opens again for the checks below.
  await submitChange(password, "too short");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  statusFolds(
    await follow("Change password", '[role="status"]', {
      presses: [{ at: 0, name: "Cancel" }],
    }),
  );
  await changeForm().waitFor({ state: "detached" });
  await page
    .getByRole("button", { name: "Change password", exact: true })
    .click();
  // Reopened mid-fold, the form turns back and the message keeps folding
  // away; it never drops out in one frame.
  await submitChange(password, "too short");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  statusFolds(
    await follow("Change password", '[role="status"]', {
      presses: [
        { at: 0, name: "Cancel" },
        { at: 60, name: "toggle" },
      ],
    }),
  );
  let changeRequests = 0;
  const countChange = (request) => {
    if (request.url().endsWith("/api/identity/change-password"))
      changeRequests++;
  };
  page.on("request", countChange);
  await changeToggle(true).waitFor();
  await focusOn("currentPassword");
  // The browser's own length check: nothing is sent.
  await submitChange(password, "too short");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  await focusOn("newPassword");
  assert.equal(changeRequests, 0);
  // A lone surrogate is not text the service accepts: the same check, still
  // nothing sent. Set through the input's own setter, as typing would, since
  // `fill` cannot carry an unpaired surrogate.
  await changeForm()
    .getByLabel("Current password", { exact: true })
    .fill(password);
  const lone = changeForm().getByLabel("New password", { exact: true });
  await lone.evaluate((input) => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(input, "a\uD800bcdefghijklmn");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(
    await lone.evaluate((input) => input.value.isWellFormed()),
    false,
  );
  await changeForm()
    .getByRole("button", { name: "Change password", exact: true })
    .click();
  await focusOn("newPassword");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  assert.equal(changeRequests, 0);
  // A wrong current password: the service's 401, then a refresh that stays.
  const refusedChange = page.waitForResponse((r) =>
    r.url().endsWith("/api/identity/change-password"),
  );
  await submitChange("Not the " + password, changed[0]);
  assert.equal((await refusedChange).status(), 401);
  await statusLine(
    "Your current password didn't match. Nothing changed.",
  ).waitFor();
  await focusOn("currentPassword");
  // The service's other refusals, then an answer that never arrives.
  for (const [answer, words] of [
    [
      { status: 429, body: '{"code":"rate_limited"}' },
      "Too many attempts. Try again in 15 minutes.",
    ],
    [
      { status: 400, body: '{"code":"invalid_request"}' },
      "Use 12–128 characters for your new password.",
    ],
    [
      { status: 503, body: '{"code":"unavailable"}' },
      "Couldn't change your password. Nothing changed.",
    ],
    [
      null,
      "Couldn't tell whether your password changed. If you're asked to sign in, try the new one.",
    ],
  ]) {
    await page.route("**/api/identity/change-password", (route) =>
      answer
        ? route.fulfill({
            status: answer.status,
            contentType: "application/json",
            body: answer.body,
          })
        : route.abort("connectionreset"),
    );
    await submitChange(password, changed[0]);
    await statusLine(words).waitFor();
    await page.unroute("**/api/identity/change-password");
    assert.equal(await changeForm().count(), 1);
  }
  page.off("request", countChange);
  assert.equal(await storedHash(), hashBefore);
  assert.equal(new URL(page.url()).pathname, "/account");

  // The real change, on a phone, held at the network to see the form wait.
  await page.setViewportSize({ width: 390, height: 844 });
  await noSideScroll();
  await submitChange(password, "short");
  await statusLine("Use 12–128 characters for your new password.").waitFor();
  let releaseChange;
  const changeHeld = new Promise((resolve) => (releaseChange = resolve));
  await page.route("**/api/identity/change-password", async (route) => {
    await changeHeld;
    await route.continue();
  });
  await submitChange(password, changed[0]);
  assert.ok(
    await changeForm().getByRole("button", { name: "Changing…" }).isDisabled(),
  );
  assert.ok(await changeToggle(true).isDisabled());
  releaseChange();
  await statusLine(
    "Password changed. Other sessions were signed out.",
  ).waitFor();
  await page.unroute("**/api/identity/change-password");
  await changeForm().waitFor({ state: "detached" });
  await focusOn("Change password");
  await activeSessions(1);
  await noSideScroll();
  assert.notEqual(await storedHash(), hashBefore);
  // The second browser's next page load goes to sign-in.
  await elsewhere.goto(origin + "/account");
  assert.equal(new URL(elsewhere.url()).pathname, "/identity/login");

  // Again at full width, with no other session left: the plain line.
  await page.setViewportSize({ width: 1280, height: 900 });
  await changeToggle(false).click();
  await submitChange(changed[0], changed[1]);
  await statusLine(/^Password changed\.$/).waitFor();
  await focusOn("Change password");
  // Only the newest password signs in.
  await pool.query("DELETE FROM identity_rate_counters");
  for (const [secret, status] of [
    [password, 401],
    [changed[0], 401],
    [changed[1], 200],
  ])
    assert.equal(
      (
        await elsewhere.request.post(origin + "/api/identity/login", {
          headers: { Origin: origin },
          data: { email: c.email, password: secret },
        })
      ).status(),
      status,
    );
  // That last password step left a sign-in waiting at two-step: the Sessions
  // card counts it (never lists it) and Sign out all other sessions ends it,
  // also at 390px without sideways scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("heading", { name: "Your account." }).waitFor();
  await activeSessions(1);
  const sessionsCard = page.locator(
    'section[aria-labelledby="account-sessions"]',
  );
  await sessionsCard.getByText("1 sign-in waiting for two-step").waitFor();
  await noSideScroll();
  await sessionsCard
    .getByRole("button", { name: "Sign out all other sessions", exact: true })
    .click();
  await statusLine("Other sessions signed out.").waitFor();
  await page.waitForFunction(
    () =>
      !document
        .querySelector('section[aria-labelledby="account-sessions"]')
        ?.innerText.includes("waiting for two-step"),
  );
  assert.equal(
    await sessionsCard
      .getByRole("button", { name: "Sign out all other sessions" })
      .count(),
    0,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND purpose='password_verified' AND revoked_at IS NULL",
        [c.id],
      )
    ).rows[0].n,
    0,
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await elsewhereContext.close();

  /*
   * Replace: a closed prompt at either stage, a refused proof and a lost answer
   * change nothing the page claims; both prompts replace the passkey, and the
   * new one signs in.
   */
  const current = changed[1];
  const replaceToggle = () =>
    page.getByRole("button", { name: "Replace passkey", exact: true });
  const replaceForm = () => page.getByRole("form", { name: "Replace passkey" });
  const replaceButton = (name) =>
    replaceForm().getByRole("button", { name, exact: true });
  const passkeys = async () =>
    (
      await pool.query("SELECT id FROM passkey_credentials WHERE user_id=$1", [
        c.id,
      ])
    ).rows.map((row) => row.id);
  const closePrompt = (method) =>
    page.evaluate((name) => {
      navigator.credentials[name] = () =>
        Promise.reject(new DOMException("Cancelled", "NotAllowedError"));
    }, method);
  const reopenPrompts = () =>
    page.evaluate(() => {
      delete navigator.credentials.get;
      delete navigator.credentials.create;
    });
  async function passkeySignIn() {
    const before = await fullCount(c);
    await login(c, page, current);
    await page
      .getByRole("button", { name: "Continue with passkey", exact: true })
      .click();
    await page.waitForURL(origin + "/app");
    assert.equal(await fullCount(c), before + 1);
  }

  await pool.query("DELETE FROM identity_rate_counters");
  const keyBefore = await passkeys();
  assert.equal(keyBefore.length, 1);
  await replaceToggle().click();
  assert.equal(await replaceToggle().getAttribute("aria-expanded"), "true");
  await focusOn("password");
  // The current passkey's prompt is closed: nothing is sent past begin.
  await closePrompt("get");
  await replaceForm()
    .getByLabel("Current password", { exact: true })
    .fill(current);
  await replaceButton("Continue").click();
  await statusLine("The passkey prompt was closed. Nothing changed.").waitFor();
  await focusOn("password");
  await reopenPrompts();
  // A wrong password: the proof is refused, and says nothing about which check.
  await replaceForm()
    .getByLabel("Current password", { exact: true })
    .fill("Not the " + current);
  await replaceButton("Continue").click();
  await statusLine("Couldn't replace your passkey. Nothing changed.").waitFor();
  await focusOn("password");
  await fulfillWith(
    "**/api/identity/passkey/begin",
    429,
    '{"code":"rate_limited"}',
  );
  await replaceButton("Continue").click();
  await statusLine("Too many attempts. Try again in 15 minutes.").waitFor();
  await page.unroute("**/api/identity/passkey/begin");
  assert.deepEqual(await passkeys(), keyBefore);
  // Both prompts, each held to see what the form says meanwhile.
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    const create = navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      new Promise((resolve, reject) => {
        window.releaseGet = () => get(options).then(resolve, reject);
      });
    navigator.credentials.create = (options) =>
      new Promise((resolve, reject) => {
        window.releaseCreate = () => create(options).then(resolve, reject);
      });
  });
  await replaceForm()
    .getByLabel("Current password", { exact: true })
    .fill(current);
  await replaceButton("Continue").click();
  await statusLine("Confirm with your current passkey…").waitFor();
  assert.ok(
    await replaceForm()
      .getByRole("button", { name: "Replacing…" })
      .isDisabled(),
  );
  assert.ok(await replaceToggle().isDisabled());
  await page.waitForFunction(() => typeof window.releaseGet === "function");
  await page.evaluate(() => window.releaseGet());
  await statusLine("Create the new passkey on your device…").waitFor();
  await page.waitForFunction(() => typeof window.releaseCreate === "function");
  await page.evaluate(() => window.releaseCreate());
  await statusLine("Passkey replaced.").waitFor();
  await replaceForm().waitFor({ state: "detached" });
  await focusOn("Replace passkey");
  const keyAfter = await passkeys();
  assert.equal(keyAfter.length, 1);
  assert.notEqual(keyAfter[0], keyBefore[0]);
  await passkeySignIn();

  // On a phone: the new passkey's prompt is closed, so the proof stands and the
  // form offers to create it again.
  await pool.query("DELETE FROM identity_rate_counters");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/account");
  await replaceToggle().click();
  await replaceForm()
    .getByLabel("Current password", { exact: true })
    .fill(current);
  await noSideScroll();
  await closePrompt("create");
  await replaceButton("Continue").click();
  await statusLine("The passkey prompt was closed. Nothing changed.").waitFor();
  await replaceForm()
    .getByText("Confirmed. Your device can now create the new passkey.")
    .waitFor();
  assert.equal(
    await replaceForm().getByLabel("Current password", { exact: true }).count(),
    0,
  );
  await focusOn("Create new passkey");
  await noSideScroll();
  assert.deepEqual(await passkeys(), keyAfter);
  // The retry's answer is lost after the swap landed: the page cannot tell, and
  // asks for the proof again.
  await reopenPrompts();
  await page.route("**/api/identity/passkey/replace-finish", async (route) => {
    await route.fetch();
    await route.fulfill({
      status: 502,
      contentType: "text/html",
      body: "<html>Bad gateway</html>",
    });
  });
  await replaceButton("Create new passkey").click();
  await statusLine(
    "Couldn't tell whether your passkey was replaced. Sign in again to check.",
  ).waitFor();
  await page.unroute("**/api/identity/passkey/replace-finish");
  await replaceButton("Continue").waitFor();
  await focusOn("password");
  const keyLost = await passkeys();
  assert.equal(keyLost.length, 1);
  assert.notEqual(keyLost[0], keyAfter[0]);
  // Both prompts on the phone, then the newest passkey signs in.
  await replaceForm()
    .getByLabel("Current password", { exact: true })
    .fill(current);
  await replaceButton("Continue").click();
  await statusLine("Passkey replaced.").waitFor();
  await focusOn("Replace passkey");
  await noSideScroll();
  const keyLast = await passkeys();
  assert.notEqual(keyLast[0], keyLost[0]);
  await passkeySignIn();

  /*
   * Delete account (ticket 10), the page's last card. A platform administrator
   * has none. What goes is said before anything is asked for, and Cancel sends
   * nothing; a wrong password, a closed prompt and a database error leave the
   * account as it was. Then four accounts go: one with its passkey at full
   * width and one on a phone, one with an authenticator whose answer is lost,
   * and one on a phone within 10 minutes of a recovery-code sign-in. Only an
   * answer that arrived makes the sign-in page say so, and only once. A tab
   * left open on another account erases neither that one nor the one the
   * browser is signed in to now.
   */
  const deleteToggle = (expanded, p = page) =>
    p.getByRole("button", { name: "Delete account", exact: true, expanded });
  const deleteForm = (p = page) =>
    p.getByRole("form", { name: "Delete account" });
  const deletePassword = (p = page) =>
    deleteForm(p).getByLabel("Current password", { exact: true });
  async function submitDelete(secret, p = page) {
    await deletePassword(p).fill(secret);
    await deleteForm(p)
      .getByRole("button", { name: "Delete account", exact: true })
      .click();
  }
  // The card ends the page, so its form unfolds past the window's edge: the page
  // follows it until all of it is there to see.
  const deleteInView = async () =>
    page.waitForFunction(
      (form) => {
        const { top, bottom } = form.getBoundingClientRect();
        return top >= 0 && bottom <= innerHeight;
      },
      await deleteForm().elementHandle(),
    );
  // The sign-in page, its mark gone from the address, with the sentence or not.
  async function onSignIn(said, p = page) {
    await p.waitForURL(origin + "/identity/login");
    await p.getByLabel("Email", { exact: true }).waitFor();
    assert.equal(
      await p
        .getByRole("status")
        .filter({ hasText: "Your account was deleted." })
        .count(),
      said ? 1 : 0,
    );
  }
  async function gone(x) {
    assert.equal(
      (
        await pool.query("SELECT count(*)::int n FROM users WHERE id=$1", [
          x.id,
        ])
      ).rows[0].n,
      0,
    );
    for (const table of ["sessions", "mfa_accounts", "user_asns"])
      assert.equal(await rows(table, x), 0, table);
  }
  const addAsn = (x) =>
    pool.query(
      "INSERT INTO user_asns(user_id,as_number) VALUES($1,4200000001)",
      [x.id],
    );
  await pool.query(
    "CREATE FUNCTION refuse_erase() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the walk'; END $$",
  );
  // On the open form of a passkey account: three refusals, each leaving the
  // account as it was.
  async function refusedDeletes(x, secret) {
    await submitDelete("Not the " + secret);
    await statusLine(mismatch).waitFor();
    await focusOn("password");
    await closePrompt("get");
    await submitDelete(secret);
    await statusLine(
      "The passkey prompt was closed. Nothing changed.",
    ).waitFor();
    await focusOn("password");
    await reopenPrompts();
    // The very last statement of the erase fails: all of it is undone.
    await pool.query(
      "CREATE TRIGGER refuse_erase BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION refuse_erase()",
    );
    await submitDelete(secret);
    await statusLine(
      "Couldn't delete your account. Nothing changed.",
    ).waitFor();
    await focusOn("password");
    await pool.query("DROP TRIGGER refuse_erase ON users");
    for (const table of ["passkey_credentials", "user_asns"])
      assert.equal(await rows(table, x), 1, table);
  }

  await pool.query("DELETE FROM identity_rate_counters");
  await page.setViewportSize({ width: 1280, height: 900 });
  await addAsn(c);
  const role = (name) =>
    pool.query("UPDATE users SET role=$2 WHERE id=$1", [c.id, name]);
  await role("platform_admin");
  await page.goto(origin + "/account");
  await page.getByRole("heading", { name: "Sessions", exact: true }).waitFor();
  assert.equal(await page.getByText("Delete account").count(), 0);
  await role("user");
  // From the Overview by the sidebar, so Back would lead to a page this tab kept.
  await page.goto(origin + "/app");
  await page.locator('a[href="/account"]:visible').click();
  await page.waitForURL(origin + "/account");
  await page
    .getByRole("heading", { name: "Delete account", exact: true })
    .waitFor();
  await page
    .getByText("Erases everything in it, and can't be undone", { exact: true })
    .waitFor();
  const writes = [];
  const note = (request) => {
    if (request.method() !== "GET")
      writes.push(new URL(request.url()).pathname);
  };
  page.on("request", note);
  await deleteToggle(false).click();
  await focusOn("password");
  await deleteForm()
    .getByText(
      "This erases your account, ASN records, prefixes, cities, zipcodes and version history. Your public links stop working at once. It can't be undone.",
      { exact: true },
    )
    .waitFor();
  await deleteInView();
  await deletePassword().fill(current);
  await deleteForm()
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await deleteForm().waitFor({ state: "detached" });
  await focusOn("Delete account");
  assert.deepEqual(writes, []);
  page.off("request", note);

  await deleteToggle(false).click();
  await refusedDeletes(c, current);
  // The prompt is held open to see the form wait, then the account goes.
  await pool.query("DELETE FROM identity_rate_counters");
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = (options) =>
      new Promise((resolve, reject) => {
        window.releaseGet = () => {
          get(options).then(resolve, reject);
        };
      });
  });
  await submitDelete(current);
  await statusLine("Confirm with your passkey…").waitFor();
  assert.ok(
    await deleteForm().getByRole("button", { name: "Deleting…" }).isDisabled(),
  );
  assert.ok(await deleteToggle(true).isDisabled());
  await page.waitForFunction(() => typeof window.releaseGet === "function");
  await page.evaluate(() => window.releaseGet());
  await onSignIn(true);
  await gone(c);
  assert.deepEqual(
    (await context.cookies()).filter((x) => x.name === "geofeed_pg_session"),
    [],
  );
  // The next thing said takes the sentence's place: nobody signs in with this.
  await page.getByLabel("Email", { exact: true }).fill(c.email);
  await page.getByLabel("Password", { exact: true }).fill(current);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await statusLine("Email or password is incorrect.").waitFor();
  await onSignIn(false);
  // Back leads to sign-in, not to the page as it was.
  await page.goBack();
  await onSignIn(false);
  assert.ok(!(await page.content()).includes(c.email));

  // The same on a phone, with a passkey account of its own.
  const g = await account();
  await login(g);
  await page
    .getByRole("button", { name: "Set up a passkey", exact: true })
    .click();
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page
    .getByRole("heading", { name: "Save your recovery codes" })
    .waitFor();
  await addAsn(g);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/account");
  await deleteToggle(false).click();
  await focusOn("password");
  await deleteInView();
  await refusedDeletes(g, password);
  await noSideScroll();
  await pool.query("DELETE FROM identity_rate_counters");
  await submitDelete(password);
  await onSignIn(true);
  await noSideScroll();
  await gone(g);
  await page.setViewportSize({ width: 1280, height: 900 });

  // Authenticator accounts, set up as `b` was.
  async function authenticatorAccount() {
    const x = await account();
    await login(x);
    await page
      .getByRole("button", { name: "Set up an authenticator app", exact: true })
      .click();
    const own = new URL(
      await page
        .getByLabel("Authenticator setup", { exact: true })
        .inputValue(),
    ).searchParams.get("secret");
    const recovery = (await page.locator("pre").innerText()).split("\n");
    const code = (offset) => totp(own, offset);
    await page.getByLabel("I saved my recovery codes", { exact: true }).check();
    await page
      .getByLabel("Six-digit authenticator code", { exact: true })
      .fill(await code(-1));
    await page.waitForURL(origin + "/app");
    return { ...x, recovery, code };
  }
  const deleteCode = (p = page) =>
    deleteForm(p).getByLabel("Authenticator code", { exact: true });

  const d = await authenticatorAccount();
  await page.goto(origin + "/account");
  await deleteToggle(false).click();
  await submitDelete(password);
  await statusLine(
    "Enter the 6-digit code from your authenticator app.",
  ).waitFor();
  await focusOn("code");
  const right = await d.code(0);
  await deleteCode().fill(
    [await d.code(3), await d.code(4)].find(
      (code) => code !== right && code !== "000000",
    ),
  );
  await submitDelete(password);
  await statusLine(mismatch).waitFor();
  // Another tab of this browser stands on the same open form.
  const tab = await context.newPage();
  await tab.goto(origin + "/account");
  await deleteToggle(false, tab).click();
  await deletePassword(tab).waitFor();
  // The account goes, and the answer is lost on the way back.
  await page.route("**/api/identity/mfa/delete", async (route) => {
    await route.fetch();
    await route.fulfill({
      status: 502,
      contentType: "text/html",
      body: "<html>Bad gateway</html>",
    });
  });
  await deleteCode().fill(await d.code(0));
  await submitDelete(password);
  await statusLine(
    "Couldn't tell whether your account was deleted. Sign in again to check.",
  ).waitFor();
  await page.unroute("**/api/identity/mfa/delete");
  await gone(d);
  assert.equal(new URL(page.url()).pathname, "/account");
  assert.equal(await page.getByText("Nothing changed").count(), 0);
  // Pressed again, here or in the other tab: sign-in, and never "not deleted".
  await submitDelete(password);
  await onSignIn(false);
  await deleteCode(tab).fill(await d.code(0));
  await submitDelete(password, tab);
  await onSignIn(false, tab);
  await tab.close();

  // A tab left open on one account, to be used once the browser is signed in to
  // another.
  const f = await authenticatorAccount();
  const old = await context.newPage();
  await old.goto(origin + "/account");
  await deleteToggle(false, old).click();
  await deletePassword(old).waitFor();

  // On a phone, within 10 minutes of a recovery-code sign-in: the password
  // alone is enough. Another browser is signed in to the account as well.
  const e = await authenticatorAccount();
  async function recoverySignIn(code, p) {
    await login(e, p);
    await p
      .getByLabel("Six-digit authenticator code", { exact: true })
      .waitFor();
    await p.getByRole("button", { name: "Cancel", exact: true }).click();
    await p
      .getByRole("button", { name: "Use a recovery code", exact: true })
      .click();
    await p.getByLabel("Recovery code", { exact: true }).fill(code);
    await p.getByRole("button", { name: "Verify", exact: true }).click();
    await p.waitForURL(origin + "/app");
  }
  const awayContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const away = await awayContext.newPage();
  await recoverySignIn(e.recovery[0], away);
  await recoverySignIn(e.recovery[1], page);
  // The old tab: both accounts have the same password, and it would be enough
  // for this one. No proof is sent, and both accounts stay.
  const asked = [];
  old.on("request", (request) => asked.push(new URL(request.url()).pathname));
  await deleteCode(old).fill(await f.code(0));
  await submitDelete(password, old);
  await onSignIn(false, old);
  assert.ok(asked.includes("/api/identity/session"));
  assert.ok(!asked.includes("/api/identity/mfa/delete"));
  for (const x of [e, f]) assert.equal(await rows("mfa_accounts", x), 1);
  await old.close();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/account");
  await noSideScroll();
  await deleteToggle(false).click();
  await focusOn("password");
  await deleteInView();
  await noSideScroll();
  const erased = page.waitForRequest((r) =>
    r.url().endsWith("/api/identity/mfa/delete"),
  );
  await submitDelete(password);
  assert.deepEqual(Object.keys((await erased).postDataJSON()).sort(), [
    "challenge",
    "password",
  ]);
  await onSignIn(true);
  await noSideScroll();
  await gone(e);
  // Said once: a reload has no trace of it.
  await page.reload();
  await onSignIn(false);
  // The other browser's next page load goes to sign-in.
  await away.goto(origin + "/account");
  await onSignIn(false, away);
  await awayContext.close();
  console.log(
    "PASS: Chromium virtual Passkey setup/login, cancellation, options failure, malformed server responses and recovery sign-in on /identity/mfa; full session sent to /account; Change (length check, refusals, lost answer, second browser signed out, only the new password signs in), Sessions (a waiting sign-in counted and signed out), Replace (closed prompt at either stage, refused proof, lost answer, both prompts, new passkey signs in), Regenerate (virtual passkey, recovery evidence) and Reset (recovery evidence, authenticator) on /account at 1280px and 390px; Delete account (no card for an administrator, nothing sent on Cancel; wrong password, closed prompt and database error leave the account, and a passkey account goes, at 1280px and 390px; authenticator with a lost answer and a second tab, recovery evidence at 390px with a second browser; an old tab of another account erases neither; sign-in says so once and Back shows nothing); row panels unfold and fold (Change partway about 80ms in and open by 300ms, unclipped with the cursor in it, at 390px and 1280px; Cancel inert at once and gone within 300ms with focus on the toggle, a showing message folding away with it; instant under reduced motion; a press mid-fold turns it back as one usable form; Regenerate's codes unfold as its form folds and fold on Done, all 10 in the panel and unchanged in every frame until it has left the DOM, the codes' instruction folding with them, then the row reads 10 of 10 left); real server libraries and isolated PostgreSQL",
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
    // Keep fixture artifacts in the approved temp directory; none contains production data.
    process.exit(process.exitCode || 0);
  });
