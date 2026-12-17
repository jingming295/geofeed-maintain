import assert from "node:assert/strict";
import test from "node:test";
import {
  changesNothing,
  contacting,
  footNote,
  formFor,
  isSetUp,
  keepsPasswordFor,
  modeNotes,
  newPasswordNote,
  nothingChanged,
  placeholders,
  problemText,
  readSaveReply,
  readTestReply,
  reviewNote,
  saveFailed,
  saveLimited,
  saveUnknown,
  savedLine,
  settingsHeadline,
  settingsReadFailed,
  signInMismatch,
  siteSettings,
  testedNote,
  testFailed,
  testLimited,
  testLine,
  testNote,
  withMode,
  type EmailForm,
  type Line,
} from "../../src/components/app/email-settings-view";
import type { ApiCall } from "../../src/lib/client/api";
import {
  checkEmailSettings,
  checkRecipient,
  type SavedEmailSettings,
  type TestResult,
} from "../../src/modules/settings/domain/email";

/*
 * Ticket 9: the words of `/admin/settings`, each one as the design contract has
 * it, the check the page and the server share, and how the page reads an answer
 * it cannot trust.
 */

const saved: SavedEmailSettings = {
  host: "mail.example.net",
  port: 587,
  mode: "starttls",
  username: "geofeed@example.net",
  from: "noreply@example.com",
  passwordReadable: true,
  changedAt: "2026-12-02T09:41:30.123Z",
  changedBy: "ming@example.com",
};
const unreadable: SavedEmailSettings = { ...saved, passwordReadable: false };
const typed: EmailForm = {
  host: "smtp.example.com",
  port: "465",
  mode: "tls",
  username: "geofeed@example.com",
  password: "fixture-only",
  from: "noreply@example.com",
};
/** A line as it is read: both halves, one sentence after the other. */
const read = (line: Line) =>
  [line.said, line.then].filter((part) => part !== undefined).join(" ");

test("the page's sentence: set up, not set up, and unreadable", () => {
  const ready = {
    title: "Site settings.",
    note: "They apply to everyone who uses this site.",
  };
  assert.deepEqual(settingsHeadline(saved), ready);
  // A failed read shows the same two lines, and never "not set up".
  assert.deepEqual(siteSettings, ready);
  assert.equal(
    settingsReadFailed,
    "Couldn't load the settings. Reload to try again.",
  );
  const missing = {
    title: "This site can't send email yet.",
    note: "Sign-up and password reset emails wait until you set it up.",
  };
  assert.deepEqual(settingsHeadline(null), missing);
  assert.deepEqual(settingsHeadline(unreadable), missing);
  assert.deepEqual([saved, unreadable, null].map(isSetUp), [
    true,
    false,
    false,
  ]);
});

test("the form: what is saved without its password, or TLS on 465 and the rest empty", () => {
  assert.deepEqual(formFor(null), {
    host: "",
    port: "465",
    mode: "tls",
    username: "",
    password: "",
    from: "",
  });
  const filled = {
    host: "mail.example.net",
    port: "587",
    mode: "starttls",
    username: "geofeed@example.net",
    password: "",
    from: "noreply@example.com",
  };
  assert.deepEqual(formFor(saved), filled);
  assert.deepEqual(formFor(unreadable), filled);
});

test("the port follows the encryption only when it is a usual one or empty", () => {
  for (const [port, tls, starttls] of [
    ["465", "465", "587"],
    ["587", "465", "587"],
    ["", "465", "587"],
    [" 587 ", "465", "587"],
    ["2525", "2525", "2525"],
    ["25", "25", "25"],
    ["4650", "4650", "4650"],
  ]) {
    const form = { ...typed, port };
    assert.deepEqual(withMode(form, "tls"), {
      ...form,
      mode: "tls",
      port: tls,
    });
    assert.deepEqual(withMode(form, "starttls"), {
      ...form,
      mode: "starttls",
      port: starttls,
    });
  }
  assert.equal(modeNotes.tls, "Encrypted from the start, usually port 465.");
  assert.equal(
    modeNotes.starttls,
    "Encrypted right after connecting, usually port 587.",
  );
});

test("placeholders: examples until it is set up, then whose password belongs there", () => {
  const examples = {
    host: "smtp.example.com",
    password: "",
    from: "noreply@example.com",
  };
  assert.deepEqual(placeholders(formFor(null), null), examples);
  // Nothing can be kept when the saved password cannot be read.
  assert.deepEqual(placeholders(formFor(unreadable), unreadable), examples);
  for (const host of ["mail.example.net", " MAIL.example.net "])
    assert.deepEqual(placeholders({ ...typed, host }, saved), {
      host: "",
      password: "Leave blank to keep the saved one",
      from: "",
    });
  assert.equal(
    placeholders(typed, saved).password,
    "The new server's password",
  );
});

test("the foot: who changed it and when, or what a save will ask for", () => {
  assert.equal(
    footNote(saved, false),
    "Changed 2 Dec 2026 09:41 UTC by ming@example.com.",
  );
  assert.equal(
    footNote({ ...saved, changedBy: null }, false),
    "Changed 2 Dec 2026 09:41 UTC.",
  );
  assert.equal(
    footNote(saved, true),
    "The old settings stay in use until you save.",
  );
  for (const none of [null, unreadable])
    assert.equal(
      footNote(none, true),
      "Saving asks for your sign-in password.",
    );
});

test("the check the page and the server share: from the top, one field at a time", () => {
  const all = {
    host: "",
    port: "",
    mode: "x",
    username: "",
    password: "",
    from: "",
  };
  // Each fix uncovers the next field down, in the page's order.
  const fixes: [Partial<Record<keyof typeof all, unknown>>, unknown][] = [
    [{}, { field: "host", reason: "invalid" }],
    [{ host: "smtp.example.com" }, { field: "mode", reason: "invalid" }],
    [{ mode: "tls" }, { field: "port", reason: "invalid" }],
    [{ port: "587" }, { field: "port", reason: "tls_587" }],
    [
      { mode: "starttls", port: "465" },
      { field: "port", reason: "starttls_465" },
    ],
    [{ port: " 587 " }, { field: "username", reason: "missing" }],
    [{ username: " mailer " }, { field: "password", reason: "missing" }],
    [{ password: " as typed " }, { field: "from", reason: "invalid" }],
  ];
  let form: Record<keyof typeof all, unknown> = all;
  for (const [fix, problem] of fixes) {
    form = { ...form, ...fix };
    assert.deepEqual(checkEmailSettings(form, null), { problem });
  }
  // Spaces go from everything but the password; names are compared in lower case.
  assert.deepEqual(
    checkEmailSettings(
      { ...form, host: " SMTP.Example.com ", from: " NoReply@Example.com " },
      null,
    ),
    {
      values: {
        host: "smtp.example.com",
        port: 587,
        mode: "starttls",
        username: "mailer",
        password: " as typed ",
        from: "noreply@example.com",
      },
    },
  );
});

test("the check: which servers, ports and addresses are real ones", () => {
  const ok = (over: Partial<Record<keyof EmailForm, unknown>>) =>
    "values" in checkEmailSettings({ ...typed, ...over }, null);
  for (const host of [
    "smtp.example.com",
    "localhost",
    "192.0.2.25",
    "a",
    "mail-1.example.com",
    "xn--bcher-kva.example",
    `${"a".repeat(63)}.example`,
  ])
    assert.ok(ok({ host }), host);
  for (const host of [
    " ",
    "smtp://smtp.example.com",
    "smtp.example.com:465",
    "smtp.example.com/",
    "smtp example com",
    "-smtp.example.com",
    "smtp..example.com",
    "smtp.example.com.",
    "[2001:db8::25]",
    "bücher.example",
    `${"a".repeat(64)}.example`,
    `${"a.".repeat(127)}aa`,
    null,
    25,
  ])
    assert.ok(!ok({ host }), String(host));
  for (const port of [1, 25, 465, 2525, 65535, "465", " 465 ", "00465"])
    assert.ok(ok({ port }), String(port));
  for (const port of [0, -1, 65536, 4.65, "", " ", "4 65", "1e3", "465x", null])
    assert.ok(!ok({ port }), String(port));
  for (const from of ["noreply@example.com", " A.B+c@mail.example.com "])
    assert.ok(ok({ from }), from);
  for (const from of [
    "",
    "noreply",
    "noreply@example",
    "@example.com",
    "Site <noreply@example.com>",
    "a@example.com b@example.com",
    "noreply@example.com\r\nBcc: x@example.com",
    `${"a".repeat(250)}@example.com`,
  ]) {
    assert.ok(!ok({ from }), from);
    assert.deepEqual(checkRecipient(from), {
      problem: { field: "to", reason: "invalid" },
    });
  }
  assert.deepEqual(checkRecipient(" Ada@Example.com "), {
    to: "ada@example.com",
  });
});

test("a blank password stays only for the server it was saved for", () => {
  const blank = { ...formFor(saved), username: "relay" };
  const kept = checkEmailSettings(blank, keepsPasswordFor(saved));
  assert.ok("values" in kept);
  assert.equal(kept.values.password, null);
  assert.deepEqual(
    checkEmailSettings(
      { ...blank, host: "smtp.example.com" },
      keepsPasswordFor(saved),
    ),
    { problem: { field: "password", reason: "new_server" } },
  );
  for (const none of [null, unreadable])
    assert.deepEqual(checkEmailSettings(blank, keepsPasswordFor(none)), {
      problem: { field: "password", reason: "missing" },
    });
});

test("only a difference in what is stored counts as a change", () => {
  const values = (over: Partial<EmailForm>) => {
    const result = checkEmailSettings(
      { ...formFor(saved), ...over },
      keepsPasswordFor(saved),
    );
    assert.ok("values" in result);
    return result.values;
  };
  for (const same of [
    {},
    { host: " Mail.Example.net " },
    { port: "0587" },
    { from: "NoReply@example.com" },
  ])
    assert.ok(changesNothing(values(same), saved), JSON.stringify(same));
  for (const other of [
    { host: "smtp.example.com", password: "x" },
    { port: "2525" },
    { mode: "tls" as const, port: "465" },
    { username: "Geofeed@example.net" },
    { password: "x" },
    { from: "site@example.com" },
  ])
    assert.ok(!changesNothing(values(other), saved), JSON.stringify(other));
  assert.ok(!changesNothing(values({}), null));
  assert.equal(read(nothingChanged), "You haven't changed anything.");
});

test("what is wrong, under the field it is about", () => {
  const texts: [string, string, string][] = [
    ["host", "invalid", "Enter the SMTP server, like smtp.example.com."],
    ["port", "invalid", "Enter a port from 1 to 65535."],
    [
      "port",
      "tls_587",
      "TLS doesn't use port 587. Use 465, or switch to STARTTLS.",
    ],
    [
      "port",
      "starttls_465",
      "STARTTLS doesn't use port 465. Use 587, or switch to TLS.",
    ],
    ["username", "missing", "Enter the username."],
    ["password", "missing", "Enter the SMTP password."],
    [
      "password",
      "new_server",
      "Enter the password for smtp.example.com. The saved one is only ever sent to mail.example.net.",
    ],
    [
      "from",
      "invalid",
      "Enter the full address emails come from, like noreply@example.com.",
    ],
    ["to", "invalid", "Enter the full address to send the test to."],
    ["currentPassword", "missing", "Enter your sign-in password."],
  ];
  for (const [field, reason, text] of texts)
    assert.deepEqual(
      problemText({ field, reason }, " SMTP.example.com ", saved.host),
      { field, text },
    );
  // Nothing the page has no field or words for.
  for (const [field, reason] of [
    ["mode", "invalid"],
    ["host", "missing"],
    ["constructor", "x"],
    ["", ""],
  ])
    assert.equal(problemText({ field, reason }, "x", null), null);
});

test("the test's line: whose settings, the wait, and each of its ends", () => {
  assert.equal(read(testNote(false)), "Uses the settings above.");
  assert.equal(
    read(testNote(true)),
    "Uses what is filled in above. Nothing is saved.",
  );
  assert.equal(
    read(contacting("smtp.example.com")),
    "Contacting smtp.example.com. This can take up to 30 seconds.",
  );
  const sent = {
    host: "smtp.example.com",
    port: 465,
    from: "noreply@example.com",
    to: "ada@example.com",
  };
  const ends: Record<TestResult, [said: string, then: string]> = {
    accepted: [
      "smtp.example.com accepted it.",
      "Check that it arrived at ada@example.com.",
    ],
    unreachable: [
      "Couldn't reach smtp.example.com on port 465.",
      "Nothing was sent. Check the server and port.",
    ],
    encryption: [
      "Couldn't set up an encrypted connection to smtp.example.com.",
      "Nothing was sent. Check the server, encryption and port.",
    ],
    login: [
      "smtp.example.com refused the username or password.",
      "Nothing was sent. Check both and try again.",
    ],
    sender: [
      "smtp.example.com refused noreply@example.com as the sender.",
      "Nothing was sent. Check the From address.",
    ],
    recipient: [
      "smtp.example.com refused ada@example.com as the recipient.",
      "Nothing was sent. Try another address.",
    ],
    rejected: [
      "smtp.example.com didn't accept the email.",
      "Nothing was sent. Your email provider can say why.",
    ],
    // It may have arrived: never "Nothing was sent".
    unknown: [
      "Couldn't tell whether the test was sent.",
      "Check ada@example.com, or try again.",
    ],
  };
  for (const [result, [said, then]] of Object.entries(ends))
    assert.deepEqual(testLine(result as TestResult, sent), {
      said,
      then,
      ...(result === "accepted" ? { good: true } : {}),
    });
  for (const [retryAfter, text] of [
    ["301", "Too many test emails. Try again in 6 minutes."],
    ["60", "Too many test emails. Try again in 1 minute."],
    ["soon", "Too many test emails. Try again in 15 minutes."],
    [null, "Too many test emails. Try again in 15 minutes."],
  ] as const)
    assert.equal(read(testLimited(retryAfter)), text);
  assert.equal(
    read(testFailed),
    "Couldn't send the test. Nothing was sent. Try again.",
  );
});

test("the review and the save: what was tested, where mail will go, and how it ended", () => {
  assert.deepEqual(testedNote("accepted"), {
    then: "A test with these settings was accepted.",
    good: true,
  });
  assert.deepEqual(testedNote("failed"), {
    then: "The last test with these settings failed.",
  });
  assert.deepEqual(testedNote(null), {
    then: "Not tested with these settings.",
  });
  assert.equal(newPasswordNote(null), "The one you typed");
  assert.equal(newPasswordNote(saved), "Replaced with the one you typed");
  assert.equal(
    reviewNote("smtp.example.com"),
    "Sign-up and password reset emails will go out through smtp.example.com.",
  );
  assert.deepEqual(savedLine("smtp.example.com", false), {
    then: "Saved. New emails go out through smtp.example.com.",
    good: true,
  });
  assert.deepEqual(savedLine("smtp.example.com", true), {
    then: "Saved. New emails go out through smtp.example.com. Any that were waiting follow within a minute.",
    good: true,
  });
  assert.equal(
    signInMismatch,
    "Your sign-in password didn't match. Nothing changed.",
  );
  assert.equal(
    saveLimited("720"),
    "Too many attempts. Try again in 12 minutes.",
  );
  assert.equal(
    saveUnknown,
    "Couldn't tell whether the settings were saved. Reload to check.",
  );
  assert.equal(saveFailed, "Couldn't save the settings. Nothing changed.");
});

// Answers as a browser may get them: the site's own, a proxy's, or none.
const answer = (
  status: number,
  result: unknown,
  retryAfter?: string,
): ApiCall => ({
  status,
  result: result as ApiCall["result"],
  ...(retryAfter === undefined ? {} : { retryAfter }),
});
const refusal = {
  code: "invalid_request",
  message: "Check the email settings.",
  field: "password",
  reason: "new_server",
  savedHost: "mail.example.net",
};
const refused = {
  kind: "refused",
  refusal: {
    field: "password",
    reason: "new_server",
    savedHost: "mail.example.net",
  },
};

test("a test's answer: only the site's own words say that nothing was sent", () => {
  for (const result of [
    "accepted",
    "unreachable",
    "encryption",
    "login",
    "sender",
    "recipient",
    "rejected",
    "unknown",
  ])
    assert.deepEqual(
      readTestReply(answer(200, { code: 0, data: { result } })),
      { kind: "result", result },
    );
  // No answer in time, a proxy's page, or a 200 nobody can read: it may be out.
  const unknown = { kind: "result", result: "unknown" };
  for (const lost of [
    null,
    answer(200, null),
    answer(200, { code: 0 }),
    answer(200, { code: 0, data: null }),
    answer(200, { code: 0, data: { result: "sent" } }),
    answer(200, { code: 1, data: { result: "accepted" } }),
    answer(502, null),
    answer(524, null),
  ])
    assert.deepEqual(readTestReply(lost), unknown);
  assert.deepEqual(readTestReply(answer(400, refusal)), refused);
  assert.deepEqual(
    readTestReply(answer(429, { code: "rate_limited" }, "300")),
    { kind: "limited", retryAfter: "300" },
  );
  // Whoever sent a 429, the test never ran.
  assert.deepEqual(readTestReply(answer(429, null)), {
    kind: "limited",
    retryAfter: undefined,
  });
  for (const failed of [
    answer(400, { code: "invalid_request" }),
    answer(401, { code: "unauthenticated" }),
    answer(403, { code: "forbidden" }),
    answer(413, { code: "body_too_large" }),
    answer(503, { code: "unavailable" }),
  ])
    assert.deepEqual(readTestReply(failed), { kind: "failed" });
});

test("a save's answer: only a full one from the server counts as saved", () => {
  const settings = { ...saved, changedBy: null };
  for (const good of [saved, settings])
    assert.deepEqual(
      readSaveReply(answer(200, { code: 0, data: { settings: good } })),
      { kind: "saved", saved: good },
    );
  for (const lost of [
    null,
    answer(200, null),
    answer(200, { code: 0, data: {} }),
    answer(200, { code: 0, data: { settings: null } }),
    answer(200, { code: 0, data: { settings: { ...saved, port: "587" } } }),
    answer(200, { code: 0, data: { settings: { ...saved, mode: "none" } } }),
    answer(200, { code: 0, data: { settings: { ...saved, changedAt: "x" } } }),
    answer(200, { code: 0, data: { settings: unreadable } }),
    answer(200, { code: 1, data: { settings: saved } }),
    answer(502, null),
  ])
    assert.deepEqual(readSaveReply(lost), { kind: "unknown" });
  assert.deepEqual(readSaveReply(answer(400, refusal)), refused);
  assert.deepEqual(readSaveReply(answer(400, { ...refusal, savedHost: 7 })), {
    kind: "refused",
    refusal: { ...refused.refusal, savedHost: null },
  });
  assert.deepEqual(readSaveReply(answer(401, { code: "unauthenticated" })), {
    kind: "mismatch",
  });
  assert.deepEqual(readSaveReply(answer(429, null, "720")), {
    kind: "limited",
    retryAfter: "720",
  });
  for (const failed of [
    answer(400, { code: "invalid_request" }),
    answer(403, { code: "forbidden" }),
    answer(413, { code: "body_too_large" }),
    answer(503, { code: "unavailable" }),
  ])
    assert.deepEqual(readSaveReply(failed), { kind: "failed" });
});
