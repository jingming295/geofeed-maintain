import assert from "node:assert/strict";
import test from "node:test";
import { syncErrorMessage } from "../../src/components/app/row-sync";
import { syncFailureMessage } from "../../src/components/catalog/prefix-manager";
import { publishFeed } from "../../src/lib/client/publish-job";
import {
  accountLimited,
  publishRateLimitedMessage,
  publishRefusedMessage,
  syncRateLimitedMessage,
} from "../../src/modules/catalog/messages";
import {
  TooManyAttemptsError,
  tooManyAttemptsMessage,
} from "../../src/modules/shared/retry-after";
import { optionsFailedMessage as screenOptionsFailed } from "../../src/components/identity/mfa-screen";
import { optionsFailedMessage as loginOptionsFailed } from "../../src/components/identity/use-login-mfa";
import { loginErrorMessage } from "../../src/components/identity/use-login";
import { stageKept } from "../../src/components/app/replace-passkey";
import { refusalMessage as changePasswordRefusal } from "../../src/components/app/change-password";

/*
 * A publish or a sync past its account's limit answers 429 `rate_limited` with
 * `Retry-After` set to the seconds until a retry can pass. Every page that
 * starts one builds the owner's sentence from the code and that header, never
 * from the server's text; any other 429 (a proxy's with no body, an older
 * server's `site_busy`) reads as busy, in 15 minutes without a usable header.
 * The other refusals of a publish are held here too, because one function
 * words them all for both pages: only a 503 `storage_low` is about the disk,
 * and any other 503 is a publish that was not accepted.
 */

const limited = {
  code: "rate_limited",
  message: "anything the server or a proxy said",
};
const busy = { code: "site_busy", message: "anything at all" };
const lowOnStorage =
  "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator.";
const notAccepted = "The publish request was not accepted. Try again.";

test("the copy names the minutes left, rounded up, and whether it is the account's limit", () => {
  // The account's limit.
  assert.equal(
    publishRateLimitedMessage(900, true),
    "Too many publishes. Try again in 15 minutes.",
  );
  assert.equal(
    syncRateLimitedMessage("900", true),
    "Too many syncs. Try again in 15 minutes.",
  );
  assert.equal(
    publishRateLimitedMessage("61", true),
    "Too many publishes. Try again in 2 minutes.",
  );
  // 1 is "1 minute", and anything up to a minute rounds up to it.
  for (const seconds of ["60", "59", "1", 1, " 42 "])
    assert.equal(
      syncRateLimitedMessage(seconds, true),
      "Too many syncs. Try again in 1 minute.",
    );
  // Any other 429.
  assert.equal(
    publishRateLimitedMessage("120", false),
    "Publishing is busy right now. Try again in 2 minutes.",
  );
  assert.equal(
    syncRateLimitedMessage(30, false),
    "Syncing is busy right now. Try again in 1 minute.",
  );
  // A wait the page cannot read is the full window.
  for (const unusable of [
    undefined,
    null,
    "",
    "soon",
    "-5",
    "1.5",
    "Wed, 21 Oct 2026 07:28:00 GMT",
    Number.NaN,
    -1,
  ])
    assert.equal(
      publishRateLimitedMessage(unusable, true),
      "Too many publishes. Try again in 15 minutes.",
    );
  assert.equal(
    syncRateLimitedMessage(null, false),
    "Syncing is busy right now. Try again in 15 minutes.",
  );
});

test("only `rate_limited` is the account's own limit", () => {
  assert.equal(accountLimited("rate_limited"), true);
  for (const code of ["site_busy", undefined, null, 0, "RATE_LIMITED"])
    assert.equal(accountLimited(code), false);
});

const fakeFetch = (answer: () => Response, submits: string[]) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/feed-jobs/anchor"))
      return Response.json({
        code: 0,
        data: {
          anchor: "a",
          serverTime: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 15_000).toISOString(),
          ttlMs: 15_000,
          remainingBudgetMs: 60_000,
        },
      });
    submits.push(init?.method ?? "GET");
    return answer();
  }) as typeof fetch;

test("a refused publish ends on the sentence its answer names", async () => {
  const realFetch = globalThis.fetch;
  try {
    for (const [answer, message] of [
      [
        () =>
          Response.json(limited, {
            status: 429,
            headers: { "Retry-After": "61" },
          }),
        "Too many publishes. Try again in 2 minutes.",
      ],
      [
        () =>
          Response.json(busy, {
            status: 429,
            headers: { "Retry-After": "45" },
          }),
        "Publishing is busy right now. Try again in 1 minute.",
      ],
      // A proxy: no body, no header.
      [
        () => new Response("Too Many Requests", { status: 429 }),
        "Publishing is busy right now. Try again in 15 minutes.",
      ],
      // The disk that holds the feed files is short.
      [
        () =>
          Response.json(
            { code: "storage_low", message: "anything at all" },
            { status: 503 },
          ),
        lowOnStorage,
      ],
      // The API cannot say what is wrong; then a proxy, and a fault.
      [
        () =>
          Response.json(
            { code: "unavailable", message: "anything at all" },
            { status: 503 },
          ),
        notAccepted,
      ],
      [() => new Response("Service Unavailable", { status: 503 }), notAccepted],
      [
        () => new Response("Internal Server Error", { status: 500 }),
        notAccepted,
      ],
    ] as const) {
      const submits: string[] = [];
      globalThis.fetch = fakeFetch(answer, submits);
      assert.deepEqual(await publishFeed("asn"), { kind: "failed", message });
      // One submission: only a stale anchor is tried again.
      assert.deepEqual(submits, ["POST"]);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a sync refused with 429 maps to the same sentence on both pages", () => {
  for (const [result, retryAfter, message] of [
    [limited, "900", "Too many syncs. Try again in 15 minutes."],
    [limited, "60", "Too many syncs. Try again in 1 minute."],
    [busy, "300", "Syncing is busy right now. Try again in 5 minutes."],
    [null, null, "Syncing is busy right now. Try again in 15 minutes."],
    [null, undefined, "Syncing is busy right now. Try again in 15 minutes."],
  ] as const) {
    assert.equal(syncErrorMessage(429, result, retryAfter), message);
    assert.equal(syncFailureMessage(429, result, retryAfter), message);
  }
});

test("a refused publish is worded by its status and code, the same for both pages", () => {
  assert.equal(
    publishRefusedMessage(429, "61", "rate_limited"),
    "Too many publishes. Try again in 2 minutes.",
  );
  assert.equal(
    publishRefusedMessage(429, "900", "site_busy"),
    "Publishing is busy right now. Try again in 15 minutes.",
  );
  assert.equal(
    publishRefusedMessage(429),
    "Publishing is busy right now. Try again in 15 minutes.",
  );
  assert.equal(
    publishRefusedMessage(409),
    "The server time check expired before the click. Try again.",
  );
  assert.equal(publishRefusedMessage(503, null, "storage_low"), lowOnStorage);
  for (const [status, code] of [
    [503, "unavailable"],
    [503, undefined],
    [500, undefined],
    [500, "storage_low"],
    [404, "not_found"],
  ] as const)
    assert.equal(
      publishRefusedMessage(status, null, code),
      notAccepted,
      `${status} ${code}`,
    );
});

/*
 * The identity limits (sign-in, signup, mail, two-step and the account page's
 * forms) answer 429 with `Retry-After` set to the seconds the refusing bucket
 * has left. Every identity page says "Too many attempts. Try again in N
 * minutes." from the status and that header, never from the server's text; a
 * 429 without a usable header (a proxy's) reads as 15 minutes.
 */
test("identity 429s name the minutes their Retry-After has left", () => {
  for (const [retryAfter, message] of [
    ["70", "Too many attempts. Try again in 2 minutes."],
    [70, "Too many attempts. Try again in 2 minutes."],
    ["60", "Too many attempts. Try again in 1 minute."],
    ["1", "Too many attempts. Try again in 1 minute."],
    ["900", "Too many attempts. Try again in 15 minutes."],
    [null, "Too many attempts. Try again in 15 minutes."],
    [undefined, "Too many attempts. Try again in 15 minutes."],
    ["soon", "Too many attempts. Try again in 15 minutes."],
    [
      "Wed, 21 Oct 2026 07:28:00 GMT",
      "Too many attempts. Try again in 15 minutes.",
    ],
  ] as const) {
    assert.equal(
      tooManyAttemptsMessage(retryAfter),
      message,
      String(retryAfter),
    );
    if (typeof retryAfter !== "number") {
      assert.equal(loginErrorMessage(429, retryAfter), message);
      assert.equal(
        changePasswordRefusal({
          status: 429,
          result: { code: "rate_limited", message: "Try again later." },
          retryAfter,
        }),
        message,
      );
      // A proxy's 429 has no JSON body; the status and header decide.
      assert.equal(
        changePasswordRefusal({ status: 429, result: null, retryAfter }),
        message,
      );
    }
  }
  // Other statuses keep their own words.
  assert.equal(loginErrorMessage(401), "Email or password is incorrect.");
  assert.equal(loginErrorMessage(418), "Unable to sign in.");
});

test("a replace whose save is rate limited keeps its registration stage", () => {
  for (const status of [429, 503]) assert.equal(stageKept(status), true);
  for (const status of [400, 401, 403, 413, 500, 502])
    assert.equal(stageKept(status), false, String(status));
});

test("both two-step screens show a 429 on their options as it is, and nothing else", () => {
  const limited = new TooManyAttemptsError("70");
  for (const message of [loginOptionsFailed, screenOptionsFailed])
    assert.equal(
      message(limited),
      "Too many attempts. Try again in 2 minutes.",
    );
  // Any other failure still says to reload.
  assert.equal(
    loginOptionsFailed(new Error("Verification service is unavailable.")),
    "Verification service is unavailable. Reload to try again.",
  );
  assert.equal(
    loginOptionsFailed("not an error"),
    "Unable to load verification options. Reload to try again.",
  );
  assert.equal(
    screenOptionsFailed(new Error("Verification failed.")),
    "Unable to load verification options. Verification failed. Reload this page to retry, or sign in again.",
  );
  assert.equal(
    screenOptionsFailed("not an error"),
    "Unable to load verification options. Check your connection. Reload this page to retry, or sign in again.",
  );
});
