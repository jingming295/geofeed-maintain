import assert from "node:assert/strict";
import test from "node:test";
import type { ApiCall } from "../../src/lib/client/api";
import {
  codeMissingMessage,
  codesShownMessage,
  deleteNote,
  isRecoveryCodeSet,
  mismatchMessage,
  notStartedMessage,
  promptClosedMessage,
  promptOutcome,
  proofMessage,
  prove,
  rateLimitedMessage,
  readBegin,
  readComplete,
  readSession,
  recoveryHint,
  resetNote,
  runDelete,
  runProof,
  settleDelete,
  type ProofAction,
  type ProofOutcome,
  type ProofStage,
} from "../../src/components/app/two-step-proof";

/*
 * Story 9.5: the proof behind Regenerate and Reset on the account page. What
 * each answer of the identity service means, and the words the row's status
 * line then says, are pure, so they are pinned here without a browser or a
 * server: every refused and every lost answer, the 10-code check, and the
 * flow's requests against a stubbed fetch. Story 9.6 runs Replace's proof
 * stage through the same flow (`prove`), and ticket 10 Delete, which also asks
 * whose session the browser holds, before it sends the proof and before it
 * words a refusal; both are pinned at the end. The endpoints themselves are
 * covered in tests/postgres/mfa.test.ts, passkey.test.ts,
 * passkey-replace.test.ts and erase-account.test.ts.
 */

const failed: Record<ProofAction, string> = {
  regenerate: "Couldn't regenerate your recovery codes. Nothing changed.",
  reset: "Couldn't reset two-step verification. Nothing changed.",
  delete: "Couldn't delete your account. Nothing changed.",
};
const lost: Record<ProofAction, string> = {
  regenerate:
    "Couldn't confirm the new codes. Regenerate again to get a set you can save.",
  reset:
    "Couldn't tell whether two-step verification was reset. Reload to check.",
  delete:
    "Couldn't tell whether your account was deleted. Sign in again to check.",
};

// Codes shaped like `infra/security/recovery.ts` makes them, letters included.
function code(n: number): string {
  return [0, 1, 2, 3]
    .map((part) => (0xa0b0c0d0 + n * 4 + part).toString(16))
    .join("-");
}
const codes = Array.from({ length: 10 }, (_, i) => code(i));

/** A JSON answer as `call()` resolves it. */
function json(status: number, result: ApiCall["result"]): ApiCall {
  return { status, result };
}
const ok = (data: unknown) => json(200, { code: 0, data });

test("only exactly 10 well-formed, unique codes are a set worth showing", () => {
  assert.equal(isRecoveryCodeSet(codes), true);
  assert.equal(isRecoveryCodeSet(codes.slice(0, 9)), false);
  assert.equal(isRecoveryCodeSet([...codes, code(999)]), false);
  assert.equal(isRecoveryCodeSet([...codes.slice(0, 9), codes[0]]), false);
  assert.equal(isRecoveryCodeSet([]), false);
  for (const odd of [
    codes[1].toUpperCase(),
    codes[1].replaceAll("-", ""),
    `${codes[1]}-00000000`,
    codes[1].slice(0, -1),
    ` ${codes[1]}`,
    codes[1].replace(/^./, "g"),
  ])
    assert.equal(
      isRecoveryCodeSet([codes[0], odd, ...codes.slice(2)]),
      false,
      odd,
    );
  assert.equal(isRecoveryCodeSet([...codes.slice(0, 9), 1]), false);
  assert.equal(isRecoveryCodeSet(codes.join("\n")), false);
  assert.equal(isRecoveryCodeSet(undefined), false);
  assert.equal(isRecoveryCodeSet(null), false);
});

test("a regenerate succeeds only with a set worth showing", () => {
  assert.deepEqual(readComplete("regenerate", ok({ recoveryCodes: codes })), {
    kind: "regenerated",
    codes,
  });
  assert.equal(
    proofMessage("regenerate", { kind: "regenerated", codes }),
    codesShownMessage,
  );
  assert.equal(
    codesShownMessage,
    "Save these 10 codes now. They won't be shown again, and your old codes no longer work.",
  );
});

test("a reset succeeds only on reset: true", () => {
  assert.deepEqual(readComplete("reset", ok({ reset: true })), {
    kind: "reset",
  });
  // The browser goes to sign-in; the status line has nothing to add.
  assert.equal(proofMessage("reset", { kind: "reset" }), "");
});

test("a delete succeeds only on deleted: true", () => {
  assert.deepEqual(readComplete("delete", ok({ deleted: true })), {
    kind: "deleted",
  });
  // The browser goes to sign-in, whether it was this press or an earlier one.
  assert.equal(proofMessage("delete", { kind: "deleted" }), "");
  assert.equal(proofMessage("delete", { kind: "signed-out" }), "");
});

for (const action of ["regenerate", "reset", "delete"] as const) {
  test(`${action}: every lost answer says the change may have landed`, () => {
    const answers: [string, ApiCall | null][] = [
      ["missing (the request failed)", null],
      ["unreadable 200", json(200, null)],
      ["unreadable gateway page", json(502, null)],
      ["unreadable timeout page", json(504, null)],
      ["a success without data", json(200, { code: 0 })],
      ["data that is not an object", ok("done")],
      ["data that is a list", ok(codes)],
      ["a 200 that is not a success", json(200, { code: "unavailable" })],
      ["an empty success", ok({})],
      ...(action === "regenerate"
        ? ([
            ["no codes", ok({ recoveryCodes: [] })],
            ["nine codes", ok({ recoveryCodes: codes.slice(0, 9) })],
            [
              "a repeated code",
              ok({ recoveryCodes: [...codes.slice(0, 9), codes[0]] }),
            ],
            [
              "a malformed code",
              ok({ recoveryCodes: [...codes.slice(0, 9), "not-a-code"] }),
            ],
            ["codes as text", ok({ recoveryCodes: codes.join("\n") })],
            ["a reset's answer", ok({ reset: true })],
          ] as [string, ApiCall][])
        : action === "reset"
          ? ([
              ["reset: false", ok({ reset: false })],
              ['reset: "true"', ok({ reset: "true" })],
              ["reset: 1", ok({ reset: 1 })],
              ["a regenerate's answer", ok({ recoveryCodes: codes })],
              ["a delete's answer", ok({ deleted: true })],
            ] as [string, ApiCall][])
          : ([
              ["deleted: false", ok({ deleted: false })],
              ['deleted: "true"', ok({ deleted: "true" })],
              ["deleted: 1", ok({ deleted: 1 })],
              ["a reset's answer", ok({ reset: true })],
              // The server could not tell either: its commit got no answer.
              ["an unknown outcome", json(503, { code: "outcome_unknown" })],
            ] as [string, ApiCall][])),
    ];
    for (const [name, reply] of answers) {
      const outcome = readComplete(action, reply);
      assert.deepEqual(outcome, { kind: "lost" }, name);
      assert.equal(proofMessage(action, outcome), lost[action], name);
    }
  });

  test(`${action}: every refusal says nothing changed, and which`, () => {
    const refused = (status: number) =>
      readComplete(action, json(status, { code: "x", message: "m" }));
    assert.deepEqual(refused(401), {
      kind: "refused",
      status: 401,
      step: "complete",
    });
    assert.equal(proofMessage(action, refused(401)), mismatchMessage);
    assert.equal(
      mismatchMessage,
      "Your password or second factor didn't match. Nothing changed.",
    );
    // A 429 names the minutes its `Retry-After` has left, 15 without one.
    assert.equal(
      proofMessage(action, refused(429)),
      "Too many attempts. Try again in 15 minutes.",
    );
    assert.equal(
      proofMessage(
        action,
        readComplete(action, {
          status: 429,
          result: { code: "rate_limited" },
          retryAfter: "70",
        }),
      ),
      "Too many attempts. Try again in 2 minutes.",
    );
    // A proxy's 429 (no JSON body) is still a refusal: nothing ran.
    assert.deepEqual(readComplete(action, json(429, null)), {
      kind: "refused",
      status: 429,
      step: "complete",
    });
    assert.equal(
      proofMessage(action, readComplete(action, json(429, null))),
      "Too many attempts. Try again in 15 minutes.",
    );
    for (const status of [400, 403, 404, 413, 500, 503])
      assert.equal(proofMessage(action, refused(status)), failed[action]);
    // Begin never sees the password or the factor: its 401 is no mismatch.
    const begin = (status: number, retryAfter?: string): ProofOutcome => ({
      kind: "refused",
      status,
      step: "begin",
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });
    assert.equal(proofMessage(action, begin(401)), failed[action]);
    assert.equal(proofMessage(action, begin(429)), rateLimitedMessage());
    assert.equal(
      proofMessage(action, begin(429, "60")),
      "Too many attempts. Try again in 1 minute.",
    );
    assert.equal(proofMessage(action, begin(503)), failed[action]);
    assert.equal(proofMessage(action, { kind: "failed" }), failed[action]);
  });

  test(`${action}: a closed prompt and a blank code`, () => {
    for (const name of ["NotAllowedError", "AbortError"]) {
      const outcome = promptOutcome(new DOMException("closed", name));
      assert.deepEqual(outcome, { kind: "prompt-closed" }, name);
      assert.equal(proofMessage(action, outcome), promptClosedMessage);
    }
    // simplewebauthn wraps a closed prompt and keeps its name.
    const wrapped = Object.assign(new Error("closed"), {
      name: "NotAllowedError",
    });
    assert.deepEqual(promptOutcome(wrapped), { kind: "prompt-closed" });
    // A broken prompt (a configuration mismatch, no WebAuthn) is a failure.
    for (const error of [
      new DOMException("rp", "SecurityError"),
      new Error("WebAuthn is not supported in this browser"),
      "not an error",
    ])
      assert.equal(proofMessage(action, promptOutcome(error)), failed[action]);
    assert.equal(
      promptClosedMessage,
      "The passkey prompt was closed. Nothing changed.",
    );
    assert.equal(
      proofMessage(action, { kind: "code-missing" }),
      codeMissingMessage,
    );
    assert.equal(
      codeMissingMessage,
      "Enter the 6-digit code from your authenticator app.",
    );
  });
}

test("begin's answer is a challenge for this action, with options to prompt", () => {
  const options = { challenge: "webauthn", allowCredentials: [] };
  const begun = (data: unknown) => readBegin("passkey", "regenerate", ok(data));
  assert.deepEqual(begun({ action: "regenerate", challenge: "c", options }), {
    challenge: "c",
    evidence: false,
    options,
  });
  // Recovery evidence skips the prompt, so its options are not needed.
  assert.deepEqual(
    begun({ action: "regenerate", challenge: "c", recoveryEvidence: true }),
    { challenge: "c", evidence: true, options: null },
  );
  assert.deepEqual(
    readBegin("totp", "reset", ok({ action: "reset", challenge: "c" })),
    { challenge: "c", evidence: false, options: null },
  );
  for (const data of [
    { action: "reset", challenge: "c", options },
    { action: "regenerate", options },
    { action: "regenerate", challenge: "", options },
    { action: "regenerate", challenge: 1, options },
    { action: "regenerate", challenge: "c" },
    { action: "regenerate", challenge: "c", options: {} },
    { action: "regenerate", challenge: "c", recoveryEvidence: "true" },
  ])
    assert.equal(begun(data), null, JSON.stringify(data));
  assert.equal(readBegin("totp", "reset", null), null);
  assert.equal(readBegin("totp", "reset", json(200, null)), null);
  assert.equal(readBegin("totp", "reset", json(429, { code: "x" })), null);
});

test("the notes name the factor and the way through without it", () => {
  assert.equal(
    resetNote("passkey"),
    "Reset removes your passkey and recovery codes and signs out every session, this one too. Then sign in and set up a new one.",
  );
  assert.equal(
    resetNote("totp"),
    "Reset removes your authenticator app and recovery codes and signs out every session, this one too. Then sign in and set up a new one.",
  );
  assert.equal(
    recoveryHint("passkey"),
    "Without your passkey, sign in with a recovery code; your password is then enough once, within 10 minutes.",
  );
  assert.equal(
    recoveryHint("totp"),
    "Without your authenticator, sign in with a recovery code; your password is then enough once, within 10 minutes.",
  );
});

test("delete's note names what goes, the links, and that it is final", () => {
  assert.equal(
    deleteNote,
    "This erases your account, ASN records, prefixes, cities, zipcodes and version history. Your public links stop working at once. It can't be undone.",
  );
});

/*
 * The flow against a stubbed fetch: which endpoints it calls, with which
 * fields, and where it stops.
 */
type Sent = { path: string; body: Record<string, unknown> };

function stub(
  t: test.TestContext,
  answers: Record<string, () => Response>,
): Sent[] {
  const sent: Sent[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      sent.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
      const answer = answers[path];
      if (!answer) throw new TypeError("Failed to fetch");
      return answer();
    },
  );
  t.mock.method(console, "warn", () => undefined);
  return sent;
}

const respond =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
const success = (data: unknown) => respond(200, { code: 0, data });
const options = { challenge: "webauthn", allowCredentials: [] };

test("a passkey account confirms on its device, then sends only the assertion", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "regenerate",
      challenge: "c1",
      recoveryEvidence: false,
      options,
    }),
    "/api/identity/passkey/regenerate": success({ recoveryCodes: codes }),
  });
  const prompted: unknown[] = [];
  let announced = 0;
  const outcome = await runProof(
    {
      kind: "passkey",
      action: "regenerate",
      password: "pw",
      code: "",
      onPrompt: () => announced++,
    },
    async (input) => {
      prompted.push(input.optionsJSON);
      return { id: "assertion" } as never;
    },
  );
  assert.deepEqual(outcome, { kind: "regenerated", codes });
  assert.equal(announced, 1);
  assert.deepEqual(prompted, [options]);
  assert.deepEqual(sent, [
    {
      path: "/api/identity/passkey/begin",
      body: { purpose: "regenerate" },
    },
    {
      path: "/api/identity/passkey/regenerate",
      body: { challenge: "c1", password: "pw", response: { id: "assertion" } },
    },
  ]);
});

test("recovery evidence: no prompt, and the password alone completes", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "reset",
      challenge: "c2",
      recoveryEvidence: true,
      options,
    }),
    "/api/identity/passkey/reset": success({ reset: true }),
  });
  const outcome = await runProof(
    { kind: "passkey", action: "reset", password: "pw", code: "" },
    async () => assert.fail("the prompt must not open"),
  );
  assert.deepEqual(outcome, { kind: "reset" });
  assert.deepEqual(sent[1], {
    path: "/api/identity/passkey/reset",
    body: { challenge: "c2", password: "pw" },
  });
});

test("an authenticator account sends its code; with evidence a blank one is fine", async (t) => {
  const sent = stub(t, {
    "/api/identity/mfa/begin": success({ action: "reset", challenge: "c3" }),
    "/api/identity/mfa/reset": success({ reset: true }),
  });
  const run = (code: string) =>
    runProof(
      { kind: "totp", action: "reset", password: "pw", code },
      async () => assert.fail("an authenticator has no prompt"),
    );
  assert.deepEqual(await run("123456"), { kind: "reset" });
  assert.deepEqual(sent[1], {
    path: "/api/identity/mfa/reset",
    body: { challenge: "c3", password: "pw", code: "123456" },
  });
  // Without evidence a blank code never reaches the completion.
  sent.length = 0;
  const blank = await run("");
  assert.deepEqual(blank, { kind: "code-missing" });
  assert.equal(proofMessage("reset", blank), codeMissingMessage);
  assert.deepEqual(
    sent.map((request) => request.path),
    ["/api/identity/mfa/begin"],
  );
});

test("an authenticator account with recovery evidence completes on the password", async (t) => {
  const sent = stub(t, {
    "/api/identity/mfa/begin": success({
      action: "regenerate",
      challenge: "c4",
      recoveryEvidence: true,
    }),
    "/api/identity/mfa/regenerate": success({ recoveryCodes: codes }),
  });
  const outcome = await runProof({
    kind: "totp",
    action: "regenerate",
    password: "pw",
    code: "",
  });
  assert.deepEqual(outcome, { kind: "regenerated", codes });
  assert.deepEqual(sent[1].body, { challenge: "c4", password: "pw" });
});

test("a closed prompt stops before the completion", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "reset",
      challenge: "c5",
      options,
    }),
  });
  const outcome = await runProof(
    { kind: "passkey", action: "reset", password: "pw", code: "" },
    async () => {
      throw new DOMException("closed", "NotAllowedError");
    },
  );
  assert.deepEqual(outcome, { kind: "prompt-closed" });
  assert.equal(proofMessage("reset", outcome), promptClosedMessage);
  assert.equal(sent.length, 1);
});

test("begin's refusals, failures and odd answers stop the flow", async (t) => {
  const cases: [string, () => Response, ProofOutcome, string][] = [
    [
      "rate limited",
      respond(429, { code: "rate_limited" }),
      { kind: "refused", status: 429, step: "begin" },
      "Too many attempts. Try again in 15 minutes.",
    ],
    [
      "rate limited, with the seconds left",
      respond(429, { code: "rate_limited" }, { "Retry-After": "301" }),
      { kind: "refused", status: 429, step: "begin", retryAfter: "301" },
      "Too many attempts. Try again in 6 minutes.",
    ],
    [
      "a proxy's 429",
      () => new Response("<html>", { status: 429 }),
      { kind: "refused", status: 429, step: "begin" },
      "Too many attempts. Try again in 15 minutes.",
    ],
    [
      "an ended session",
      respond(401, { code: "unauthenticated" }),
      { kind: "refused", status: 401, step: "begin" },
      failed.regenerate,
    ],
    [
      "a gateway page",
      () => new Response("<html>", { status: 502 }),
      { kind: "failed" },
      failed.regenerate,
    ],
    [
      "another action's challenge",
      success({ action: "reset", challenge: "c", options }),
      { kind: "failed" },
      failed.regenerate,
    ],
    [
      "no options to prompt with",
      success({ action: "regenerate", challenge: "c" }),
      { kind: "failed" },
      failed.regenerate,
    ],
  ];
  for (const [name, answer, expected, words] of cases) {
    const sent = stub(t, { "/api/identity/passkey/begin": answer });
    const outcome = await runProof(
      { kind: "passkey", action: "regenerate", password: "pw", code: "" },
      async () => assert.fail("the prompt must not open"),
    );
    assert.deepEqual(outcome, expected, name);
    assert.equal(proofMessage("regenerate", outcome), words, name);
    assert.equal(sent.length, 1, name);
    t.mock.restoreAll();
  }
  // The begin request itself failing changes nothing either.
  stub(t, {});
  assert.deepEqual(
    await runProof({
      kind: "totp",
      action: "regenerate",
      password: "pw",
      code: "123456",
    }),
    { kind: "failed" },
  );
});

test("a completion whose answer never arrives is lost, not refused", async (t) => {
  stub(t, {
    "/api/identity/mfa/begin": success({ action: "reset", challenge: "c6" }),
  });
  const outcome = await runProof({
    kind: "totp",
    action: "reset",
    password: "pw",
    code: "123456",
  });
  assert.deepEqual(outcome, { kind: "lost" });
  assert.equal(proofMessage("reset", outcome), lost.reset);
});

/*
 * Story 9.6: Replace's proof stage runs through the same flow. `prove` sends
 * the proof to `/replace` and hands its answer back unread: Replace reads it
 * as its registration stage, which it runs itself.
 */
const registration = {
  action: "replace_finish",
  challenge: "s1",
  expiresAt: "2026-11-14T12:05:00.000Z",
  factorKind: "passkey",
  options: { challenge: "new-passkey", rp: { name: "Geofeed" } },
  recoveryEvidence: false,
};

test("replace: the current passkey's prompt, then the proof call's answer as it came", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "replace",
      challenge: "r1",
      recoveryEvidence: false,
      options,
    }),
    "/api/identity/passkey/replace": success(registration),
  });
  const prompted: unknown[] = [];
  let announced = 0;
  const stage = await prove(
    {
      kind: "passkey",
      purpose: "replace",
      password: "pw",
      onPrompt: () => announced++,
    },
    async (input) => {
      prompted.push(input.optionsJSON);
      return { id: "assertion" } as never;
    },
  );
  assert.deepEqual(stage, {
    kind: "sent",
    reply: { status: 200, result: { code: 0, data: registration } },
  });
  assert.equal(announced, 1);
  assert.deepEqual(prompted, [options]);
  assert.deepEqual(sent, [
    { path: "/api/identity/passkey/begin", body: { purpose: "replace" } },
    {
      path: "/api/identity/passkey/replace",
      body: { challenge: "r1", password: "pw", response: { id: "assertion" } },
    },
  ]);
});

test("replace with recovery evidence: no prompt, and the password alone", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "replace",
      challenge: "r2",
      recoveryEvidence: true,
      options,
    }),
    "/api/identity/passkey/replace": success(registration),
  });
  let announced = 0;
  const stage = await prove(
    {
      kind: "passkey",
      purpose: "replace",
      password: "pw",
      onPrompt: () => announced++,
    },
    async () => assert.fail("the prompt must not open"),
  );
  assert.equal(stage.kind, "sent");
  assert.equal(announced, 0);
  assert.deepEqual(sent[1], {
    path: "/api/identity/passkey/replace",
    body: { challenge: "r2", password: "pw" },
  });
});

test("replace: a closed prompt stops before the proof call", async (t) => {
  for (const name of ["NotAllowedError", "AbortError"]) {
    const sent = stub(t, {
      "/api/identity/passkey/begin": success({
        action: "replace",
        challenge: "r3",
        options,
      }),
    });
    const stage = await prove(
      { kind: "passkey", purpose: "replace", password: "pw" },
      async () => {
        throw new DOMException("closed", name);
      },
    );
    assert.deepEqual(stage, { kind: "prompt-closed" }, name);
    assert.equal(sent.length, 1, name);
    t.mock.restoreAll();
  }
  // A broken prompt stops there too, as a failure.
  stub(t, {
    "/api/identity/passkey/begin": success({
      action: "replace",
      challenge: "r4",
      options,
    }),
  });
  assert.deepEqual(
    await prove(
      { kind: "passkey", purpose: "replace", password: "pw" },
      async () => {
        throw new DOMException("rp", "SecurityError");
      },
    ),
    { kind: "failed" },
  );
});

test("replace: begin's refusals stop it, the proof call's come back unread", async (t) => {
  const begins: [string, () => Response, ProofStage][] = [
    [
      "rate limited",
      respond(429, { code: "rate_limited" }),
      { kind: "refused", status: 429, step: "begin" },
    ],
    [
      "an ended session",
      respond(401, { code: "unauthenticated" }),
      { kind: "refused", status: 401, step: "begin" },
    ],
    [
      "a gateway page",
      () => new Response("<html>", { status: 502 }),
      { kind: "failed" },
    ],
    [
      "another purpose's challenge",
      success({ action: "regenerate", challenge: "c", options }),
      { kind: "failed" },
    ],
  ];
  for (const [name, answer, expected] of begins) {
    const sent = stub(t, { "/api/identity/passkey/begin": answer });
    const stage = await prove(
      { kind: "passkey", purpose: "replace", password: "pw" },
      async () => assert.fail("the prompt must not open"),
    );
    assert.deepEqual(stage, expected, name);
    assert.equal(sent.length, 1, name);
    t.mock.restoreAll();
  }
  // A refused proof (a wrong password) is the proof call's answer: Replace
  // reads it, and says nothing changed.
  const refused = { code: "unauthenticated", message: "m" };
  stub(t, {
    "/api/identity/passkey/begin": success({
      action: "replace",
      challenge: "r5",
      recoveryEvidence: true,
    }),
    "/api/identity/passkey/replace": respond(401, refused),
  });
  assert.deepEqual(
    await prove({ kind: "passkey", purpose: "replace", password: "nope" }),
    { kind: "sent", reply: { status: 401, result: refused } },
  );
  t.mock.restoreAll();
  // And a proof call that never answers comes back as no answer at all.
  stub(t, {
    "/api/identity/passkey/begin": success({
      action: "replace",
      challenge: "r6",
      recoveryEvidence: true,
    }),
  });
  assert.deepEqual(
    await prove({ kind: "passkey", purpose: "replace", password: "pw" }),
    { kind: "sent", reply: null },
  );
});

/*
 * Ticket 10: Delete. The browser can have signed in to another account since
 * the page was opened, so the proof is sent only once `GET
 * /api/identity/session` names the page's own. And the account can be gone
 * although this submit was refused (an earlier press landed and its answer was
 * lost, or another tab deleted it), so a refusal is worded only after asking
 * again: a live session shows it, a gone one sends the browser to sign-in, and
 * while nobody can read it the page claims only what the answers so far prove.
 */
const sessionPath = "/api/identity/session";
const live = success({ userId: "u", purpose: "full" });
const otherAccount = success({ userId: "v", purpose: "full" });
const ended = respond(401, { code: "unauthenticated" });

test("the session is live, gone, or nobody can say", async (t) => {
  const cases: [string, (() => Response) | undefined, string][] = [
    ["a full session", live, "live"],
    ["a full session of another account", otherAccount, "gone"],
    ["a session of nobody", success({ purpose: "full" }), "gone"],
    [
      "another tab is signing in again",
      success({ userId: "u", purpose: "password_verified" }),
      "gone",
    ],
    ["ended", ended, "gone"],
    ["ended, no body", () => new Response("", { status: 401 }), "gone"],
    ["the service is down", respond(503, { code: "x" }), "unreadable"],
    ["a gateway page", () => new Response("<html>"), "unreadable"],
    ["a success without data", respond(200, { code: 0 }), "unreadable"],
    ["no answer", undefined, "unreadable"],
  ];
  for (const [name, answer, expected] of cases) {
    const sent = stub(t, answer ? { [sessionPath]: answer } : {});
    assert.equal(await readSession("u"), expected, name);
    assert.deepEqual(
      sent.map((request) => request.path),
      [sessionPath],
      name,
    );
    t.mock.restoreAll();
  }
});

test("a delete that did not happen: what each session state lets the page say", () => {
  const refused = (status: number, step: "begin" | "complete") =>
    ({ kind: "refused", status, step }) as const;
  const closed = { kind: "prompt-closed" } as const;
  const minutes = "Too many attempts. Try again in 15 minutes.";
  const cases: [string, ProofOutcome, string, string][] = [
    ["begin: 401", refused(401, "begin"), failed.delete, notStartedMessage],
    ["begin: 403", refused(403, "begin"), failed.delete, notStartedMessage],
    ["begin: 503", refused(503, "begin"), failed.delete, notStartedMessage],
    ["begin: 429", refused(429, "begin"), minutes, minutes],
    ["no begin", { kind: "failed" }, failed.delete, notStartedMessage],
    ["prompt", closed, promptClosedMessage, notStartedMessage],
    [
      "blank code",
      { kind: "code-missing" },
      codeMissingMessage,
      codeMissingMessage,
    ],
    // A 401 is a wrong proof, or a session that went with the account.
    ["delete: 401", refused(401, "complete"), mismatchMessage, lost.delete],
    ["delete: 429", refused(429, "complete"), minutes, minutes],
    // The service answered about this very delete: nothing was erased.
    ["delete: 503", refused(503, "complete"), failed.delete, failed.delete],
    ["delete: 400", refused(400, "complete"), failed.delete, failed.delete],
  ];
  for (const [name, outcome, live, unreadable] of cases) {
    const say = (session: "live" | "unreadable") =>
      proofMessage("delete", settleDelete(outcome, session));
    assert.equal(say("live"), live, `${name}, live`);
    assert.equal(say("unreadable"), unreadable, `${name}, unreadable`);
    assert.deepEqual(
      settleDelete(outcome, "gone"),
      { kind: "signed-out" },
      `${name}, gone`,
    );
  }
  assert.equal(notStartedMessage, "Couldn't start. Try again.");
});

test("delete: the proof under its own purpose, then sign-in without asking further", async (t) => {
  const sent = stub(t, {
    "/api/identity/passkey/begin": success({
      action: "delete",
      challenge: "d1",
      recoveryEvidence: false,
      options,
    }),
    [sessionPath]: live,
    "/api/identity/passkey/delete": success({ deleted: true }),
  });
  let announced = 0;
  const outcome = await runDelete(
    {
      account: "u",
      kind: "passkey",
      password: "pw",
      code: "",
      onPrompt: () => announced++,
    },
    async () => ({ id: "assertion" }) as never,
  );
  assert.deepEqual(outcome, { kind: "deleted" });
  assert.equal(announced, 1);
  assert.deepEqual(sent, [
    { path: "/api/identity/passkey/begin", body: { purpose: "delete" } },
    { path: sessionPath, body: {} },
    {
      path: "/api/identity/passkey/delete",
      body: { challenge: "d1", password: "pw", response: { id: "assertion" } },
    },
  ]);
});

test("delete: an authenticator sends its code, recovery evidence the password alone", async (t) => {
  for (const [evidence, code] of [
    [false, "123456"],
    [true, ""],
  ] as const) {
    const sent = stub(t, {
      "/api/identity/mfa/begin": success({
        action: "delete",
        challenge: "d2",
        recoveryEvidence: evidence,
      }),
      [sessionPath]: live,
      "/api/identity/mfa/delete": success({ deleted: true }),
    });
    assert.deepEqual(
      await runDelete({ account: "u", kind: "totp", password: "pw", code }),
      { kind: "deleted" },
    );
    assert.deepEqual(sent.slice(1), [
      { path: sessionPath, body: {} },
      {
        path: "/api/identity/mfa/delete",
        body: { challenge: "d2", password: "pw", ...(code ? { code } : {}) },
      },
    ]);
    t.mock.restoreAll();
  }
});

// Two accounts can share a password, and recovery evidence stands in for the
// factor, so nothing but this check would keep the other account alive.
test("delete: an old tab sends nothing for the account signed in to since", async (t) => {
  for (const [kind, service] of [
    ["passkey", "passkey"],
    ["totp", "mfa"],
  ] as const)
    for (const recoveryEvidence of [true, false]) {
      const name = `${kind}, evidence ${recoveryEvidence}`;
      const sent = stub(t, {
        [`/api/identity/${service}/begin`]: success({
          action: "delete",
          challenge: "theirs",
          recoveryEvidence,
          options,
        }),
        [sessionPath]: otherAccount,
        [`/api/identity/${service}/delete`]: success({ deleted: true }),
      });
      let prompts = 0;
      const outcome = await runDelete(
        {
          account: "u",
          kind,
          password: "pw",
          code: "123456",
          onPrompt: () => prompts++,
        },
        async () => {
          prompts++;
          return { id: "assertion" } as never;
        },
      );
      assert.deepEqual(outcome, { kind: "signed-out" }, name);
      assert.equal(prompts, 0, name);
      assert.deepEqual(
        sent.map((request) => request.path),
        [`/api/identity/${service}/begin`, sessionPath, sessionPath],
        name,
      );
      t.mock.restoreAll();
    }
});

test("delete: a lost answer says so, and asks nothing more", async (t) => {
  for (const [name, answer] of [
    ["no answer", undefined],
    ["a gateway page", () => new Response("<html>", { status: 504 })],
    ["an unknown outcome", respond(503, { code: "outcome_unknown" })],
  ] as [string, (() => Response) | undefined][]) {
    const sent = stub(t, {
      "/api/identity/mfa/begin": success({ action: "delete", challenge: "d3" }),
      [sessionPath]: live,
      ...(answer ? { "/api/identity/mfa/delete": answer } : {}),
    });
    const outcome = await runDelete({
      account: "u",
      kind: "totp",
      password: "pw",
      code: "123456",
    });
    assert.deepEqual(outcome, { kind: "lost" }, name);
    assert.equal(proofMessage("delete", outcome), lost.delete, name);
    assert.deepEqual(
      sent.map((request) => request.path),
      ["/api/identity/mfa/begin", sessionPath, "/api/identity/mfa/delete"],
      name,
    );
    t.mock.restoreAll();
  }
});

test("delete: the session is asked for before the proof is sent, and again before a refusal is worded", async (t) => {
  const down = respond(503, { code: "unavailable" });
  const begun = success({ action: "delete", challenge: "d4", options });
  const confirm = async () => ({ id: "assertion" }) as never;
  const close = async () => {
    throw new DOMException("closed", "NotAllowedError");
  };
  const cases: {
    name: string;
    begin?: () => Response;
    /** The session's answers in turn; none once they run out. */
    session: (() => Response)[];
    prompt?: () => Promise<never>;
    complete?: () => Response;
    /** Where it went after begin. */
    then: ("session" | "prompt" | "delete")[];
    expected: ProofOutcome;
    words: string;
  }[] = [
    {
      name: "a wrong password",
      begin: begun,
      session: [live, live],
      prompt: confirm,
      complete: ended,
      then: ["session", "prompt", "delete", "session"],
      expected: { kind: "refused", status: 401, step: "complete" },
      words: mismatchMessage,
    },
    {
      name: "a database error",
      begin: begun,
      session: [live, live],
      prompt: confirm,
      complete: down,
      then: ["session", "prompt", "delete", "session"],
      expected: { kind: "refused", status: 503, step: "complete" },
      words: failed.delete,
    },
    {
      name: "deleted while its prompt was open",
      begin: begun,
      session: [live, ended],
      prompt: confirm,
      complete: ended,
      then: ["session", "prompt", "delete", "session"],
      expected: { kind: "signed-out" },
      words: "",
    },
    {
      name: "another account signed in to while its prompt was open",
      begin: begun,
      session: [live, otherAccount],
      prompt: confirm,
      complete: ended,
      then: ["session", "prompt", "delete", "session"],
      expected: { kind: "signed-out" },
      words: "",
    },
    {
      name: "the prompt closed",
      begin: begun,
      session: [live, live],
      prompt: close,
      then: ["session", "prompt", "session"],
      expected: { kind: "prompt-closed" },
      words: promptClosedMessage,
    },
    {
      name: "deleted in another tab, then the prompt closed",
      begin: begun,
      session: [live, ended],
      prompt: close,
      then: ["session", "prompt", "session"],
      expected: { kind: "signed-out" },
      words: "",
    },
    {
      name: "the prompt closed, and nobody can read the session",
      begin: begun,
      session: [live, down],
      prompt: close,
      then: ["session", "prompt", "session"],
      expected: { kind: "not-started" },
      words: notStartedMessage,
    },
    {
      name: "nobody can read the session before the proof either",
      begin: begun,
      session: [down, down],
      then: ["session", "session"],
      expected: { kind: "not-started" },
      words: notStartedMessage,
    },
    {
      name: "unreadable once, then the page's own: nothing was sent",
      begin: begun,
      session: [down, live],
      then: ["session", "session"],
      expected: { kind: "failed" },
      words: failed.delete,
    },
    {
      name: "pressed again after an answer that was lost",
      begin: ended,
      session: [ended],
      then: ["session"],
      expected: { kind: "signed-out" },
      words: "",
    },
    {
      name: "no network at all",
      session: [],
      then: ["session"],
      expected: { kind: "not-started" },
      words: notStartedMessage,
    },
  ];
  for (const { name, begin, session, prompt, complete, ...want } of cases) {
    const answers = [...session];
    const sent = stub(t, {
      ...(begin ? { "/api/identity/passkey/begin": begin } : {}),
      ...(complete ? { "/api/identity/passkey/delete": complete } : {}),
      [sessionPath]: () => {
        const next = answers.shift();
        if (!next) throw new TypeError("Failed to fetch");
        return next();
      },
    });
    const outcome = await runDelete(
      { account: "u", kind: "passkey", password: "pw", code: "" },
      async () => {
        sent.push({ path: "prompt", body: {} });
        // A case without a prompt fails on its steps below.
        return (prompt ?? confirm)();
      },
    );
    assert.deepEqual(outcome, want.expected, name);
    assert.equal(proofMessage("delete", outcome), want.words, name);
    assert.deepEqual(
      sent.map((step) => step.path.split("/").at(-1)),
      ["begin", ...want.then],
      name,
    );
    t.mock.restoreAll();
  }
});
