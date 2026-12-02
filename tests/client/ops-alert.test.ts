import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { logRecord, redactionMarker } from "../../src/infra/logging/redact";
import type { MailMessage } from "../../src/infra/mail/smtp";
import {
  AlertError,
  alertHost,
  alertMessage,
  alertUnit,
  runAlert,
  throttleDecision,
} from "../../src/infra/ops/alert";

/*
 * The failure alert behind geofeed-alert@.service, with a fake sender: which
 * instances it accepts, one mail per unit per hour with the count of the ones in
 * between, and a mail that carries the unit, the host, the UTC time and the
 * journalctl command — no log text, no environment value.
 */

const env = {
  OPS_ALERT_EMAIL: "Ops@Example.com",
  IDENTITY_SMTP_PASSWORD: "hunter2-smtp-secret",
  PG_DATABASE_URL: "postgresql://geofeed:db-secret@127.0.0.1/geofeed",
};
const base = Date.UTC(2026, 10, 26, 9, 0, 0);
const minutes = (n: number) => new Date(base + n * 60_000);

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "ops-alert-"));
  const sent: MailMessage[] = [];
  let failNext = false;
  let built = 0;
  const run = (
    at: Date,
    overrides: Partial<Parameters<typeof runAlert>[0]> = {},
  ) =>
    runAlert({
      instance: "geofeed-feed-gc.service",
      env,
      stateDirectory: dir,
      host: "geofeed-prod-1",
      now: at,
      sender: () => {
        built += 1;
        return async (message) => {
          if (failNext) {
            failNext = false;
            throw new Error("550 mailbox unavailable for hunter2");
          }
          sent.push(message);
        };
      },
      ...overrides,
    });
  return {
    dir,
    sent,
    run,
    built: () => built,
    failNext: () => {
      failNext = true;
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("instances: unit names pass, anything else is refused", () => {
  for (const ok of [
    "geofeed-feed-gc.service",
    "geofeed-alert@x.service",
    "a_b:c.timer",
  ])
    assert.equal(alertUnit(ok), ok);
  for (const bad of [
    "foo;rm",
    "foo bar",
    "a/b",
    "$(id)",
    "",
    "x\ny",
    "x".repeat(256),
    undefined,
    7,
  ])
    assert.throws(
      () => alertUnit(bad),
      (error) => error instanceof AlertError && error.code === "bad_unit",
    );
});

test("one failed unit: one mail with unit, host, UTC time and journalctl, nothing else", async () => {
  const h = harness();
  try {
    const outcome = await h.run(minutes(0));
    assert.deepEqual(outcome, {
      unit: "geofeed-feed-gc.service",
      state: "sent",
      suppressed: 0,
    });
    assert.equal(h.sent.length, 1);
    const [mail] = h.sent;
    assert.equal(mail.to, "ops@example.com");
    assert.equal(
      mail.subject,
      "Geofeed: geofeed-feed-gc.service failed on geofeed-prod-1",
    );
    assert.match(
      mail.text,
      /^geofeed-feed-gc\.service failed on geofeed-prod-1 at 2026-11-26T09:00:00Z \(UTC\)\./,
    );
    assert.match(
      mail.text,
      /journalctl -u geofeed-feed-gc\.service --since "2026-11-26 08:00:00 UTC" --no-pager/,
    );
    assert.doesNotMatch(mail.text, /not mailed/);
    assert.match(mail.messageId, /^<alert-[0-9a-f-]{36}@geofeed-maintain>$/);
    for (const value of Object.values(env))
      assert.ok(!mail.text.includes(value) && !mail.subject.includes(value));
    assert.ok(!mail.text.includes("hunter2") && !mail.text.includes("secret"));
  } finally {
    h.done();
  }
});

test("a storm: 5 failures in 10 minutes send one mail; the next after an hour says 4", async () => {
  const h = harness();
  try {
    const states = [];
    for (const at of [0, 2, 4, 7, 10])
      states.push((await h.run(minutes(at))).state);
    assert.deepEqual(states, ["sent", ...Array(4).fill("suppressed")]);
    assert.equal(h.sent.length, 1);
    // Suppressed runs never read the SMTP settings.
    assert.equal(h.built(), 1);

    // Still inside the hour of the first mail: counted, not mailed.
    assert.equal((await h.run(minutes(59))).suppressed, 5);
    const next = await h.run(minutes(61));
    assert.deepEqual(next, {
      unit: "geofeed-feed-gc.service",
      state: "sent",
      suppressed: 5,
    });
    assert.match(
      h.sent[1].text,
      /5 earlier failures of this unit since the last alert were not mailed/,
    );
    // The count starts again after a mail.
    assert.equal((await h.run(minutes(62))).suppressed, 1);
    assert.equal((await h.run(minutes(125))).suppressed, 1);
    assert.match(
      h.sent[2].text,
      /1 earlier failure of this unit since the last alert was not mailed/,
    );
  } finally {
    h.done();
  }
});

test("the matrix row: 5 in 10 minutes, then after an hour the mail says 4", async () => {
  const h = harness();
  try {
    for (const at of [0, 2, 4, 7, 10]) await h.run(minutes(at));
    await h.run(minutes(70));
    assert.equal(h.sent.length, 2);
    assert.match(h.sent[1].text, /^4 earlier failures/m);
    // The log window reaches back to an hour before the first of the four
    // (09:02), not just an hour before this one (09:10).
    assert.match(
      h.sent[1].text,
      /journalctl -u geofeed-feed-gc\.service --since "2026-11-26 08:02:00 UTC" --no-pager/,
    );
    // A mail with nothing suppressed keeps the hour before itself.
    assert.match(h.sent[0].text, /--since "2026-11-26 08:00:00 UTC"/);
  } finally {
    h.done();
  }
});

test("each unit has its own hour", async () => {
  const h = harness();
  try {
    await h.run(minutes(0));
    await h.run(minutes(1), { instance: "geofeed-app.service" });
    assert.deepEqual(
      h.sent.map((mail) => mail.subject),
      [
        "Geofeed: geofeed-feed-gc.service failed on geofeed-prod-1",
        "Geofeed: geofeed-app.service failed on geofeed-prod-1",
      ],
    );
  } finally {
    h.done();
  }
});

test("bad instance, no recipient, bad SMTP settings: refused before any mail", async () => {
  const h = harness();
  try {
    await assert.rejects(
      h.run(minutes(0), { instance: "foo;rm" }),
      (error) => error instanceof AlertError && error.code === "bad_unit",
    );
    for (const recipient of [undefined, "  ", "not an address"])
      await assert.rejects(
        h.run(minutes(0), { env: { ...env, OPS_ALERT_EMAIL: recipient } }),
        (error) =>
          error instanceof AlertError &&
          error.code === "no_recipient" &&
          !error.message.includes("not an address"),
      );
    await assert.rejects(
      h.run(minutes(0), {
        sender: () => {
          throw new Error("IDENTITY_SMTP_PASSWORD=hunter2 is wrong");
        },
      }),
      (error) =>
        error instanceof AlertError &&
        error.code === "config" &&
        !error.message.includes("hunter2"),
    );
    await assert.rejects(
      h.run(minutes(0), { stateDirectory: undefined }),
      (error) => error instanceof AlertError && error.code === "state",
    );
    assert.equal(h.sent.length, 0);
    // None of them got as far as reading the SMTP settings.
    assert.equal(h.built(), 0);
  } finally {
    h.done();
  }
});

test("a refused send fails the run, keeps no SMTP text, and is counted for the next mail", async () => {
  const h = harness();
  try {
    h.failNext();
    await assert.rejects(
      h.run(minutes(0)),
      (error) =>
        error instanceof AlertError &&
        error.code === "send_failed" &&
        !error.message.includes("550") &&
        !error.message.includes("hunter2"),
    );
    const state = JSON.parse(
      readFileSync(join(h.dir, "geofeed-feed-gc.service.json"), "utf8"),
    );
    assert.deepEqual(state, {
      lastSentAt: null,
      suppressed: 1,
      firstSuppressedAt: minutes(0).toISOString(),
    });
    // Not throttled by a mail that never went out.
    const next = await h.run(minutes(1));
    assert.equal(next.state, "sent");
    assert.match(h.sent[0].text, /1 earlier failure/);
  } finally {
    h.done();
  }
});

test("throttle: a corrupt state or a clock that went back does not silence a unit", () => {
  const now = minutes(0);
  assert.equal(throttleDecision(null, now), "send");
  assert.equal(
    throttleDecision(
      { lastSentAt: "nonsense", suppressed: 3, firstSuppressedAt: null },
      now,
    ),
    "send",
  );
  assert.equal(
    throttleDecision(
      {
        lastSentAt: minutes(-59).toISOString(),
        suppressed: 0,
        firstSuppressedAt: null,
      },
      now,
    ),
    "suppress",
  );
  assert.equal(
    throttleDecision(
      {
        lastSentAt: minutes(-60).toISOString(),
        suppressed: 0,
        firstSuppressedAt: null,
      },
      now,
    ),
    "send",
  );
  assert.equal(
    throttleDecision(
      {
        lastSentAt: minutes(30).toISOString(),
        suppressed: 0,
        firstSuppressedAt: null,
      },
      now,
    ),
    "send",
  );
});

test("host and message text stay plain", () => {
  assert.equal(alertHost("geofeed.example.com"), "geofeed.example.com");
  assert.equal(alertHost("bad host\r\nBcc: x"), "unknown host");
  assert.equal(alertHost(""), "unknown host");
  const { text } = alertMessage({
    unit: "geofeed-backup.service",
    host: "h",
    at: new Date(Date.UTC(2026, 0, 1, 0, 30, 5, 123)),
    suppressed: 0,
  });
  assert.match(text, /at 2026-01-01T00:30:05Z \(UTC\)/);
  assert.match(text, /--since "2025-12-31 23:30:05 UTC"/);
});

test("the alert log scope carries the unit and the count, nothing else", () => {
  const record = logRecord("alert", "sent", {
    unit: "geofeed-feed-gc.service",
    suppressed: 4,
    recipient: "ops@example.com",
  });
  assert.equal(record.unit, "geofeed-feed-gc.service");
  assert.equal(record.suppressed, 4);
  assert.equal(record.recipient, redactionMarker);
});
