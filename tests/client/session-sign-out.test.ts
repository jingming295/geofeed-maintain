import assert from "node:assert/strict";
import test from "node:test";
import type { ApiCall } from "../../src/lib/client/api";
import {
  noOthersMessage,
  othersSignedOutMessage,
  revokedCount,
  sessionEndedMessage,
  sessionSignedOutMessage,
  signOutFailedMessage,
  signOutOutcome,
  signOutUnknownMessage,
} from "../../src/components/app/session-sign-out";
import { waitingWords } from "../../src/components/app/account-view";

/*
 * Epic 9 retrospective (F12): the Sessions card's sign-out outcome, pinned
 * without a browser. Only the server's answer decides the words, whether the
 * page is refreshed, and where focus goes (`settled`: the card after a
 * confirmed sign-out, the button otherwise).
 */

const ok = (revoked: unknown): ApiCall => ({
  status: 200,
  result: { code: 0, message: "", data: { revoked } },
});

test("200: the revoked count picks the words for each target", () => {
  assert.deepEqual(signOutOutcome("one", ok(1)), {
    message: sessionSignedOutMessage,
    refresh: true,
    settled: true,
  });
  assert.deepEqual(signOutOutcome("one", ok(0)), {
    message: sessionEndedMessage,
    refresh: true,
    settled: true,
  });
  assert.deepEqual(signOutOutcome("others", ok(3)), {
    message: othersSignedOutMessage,
    refresh: true,
    settled: true,
  });
  assert.deepEqual(signOutOutcome("others", ok(0)), {
    message: noOthersMessage,
    refresh: true,
    settled: true,
  });
  assert.equal(sessionSignedOutMessage, "Session signed out.");
  assert.equal(sessionEndedMessage, "That session had already ended.");
  assert.equal(othersSignedOutMessage, "Other sessions signed out.");
  assert.equal(noOthersMessage, "No other session was signed in.");
});

test("401: refused, and the page is refreshed so an ended session goes to sign-in", () => {
  for (const target of ["one", "others"] as const)
    assert.deepEqual(
      signOutOutcome(target, {
        status: 401,
        result: { code: "unauthenticated" },
      }),
      { message: signOutFailedMessage, refresh: true, settled: false },
    );
  assert.equal(signOutFailedMessage, "Couldn't sign out. Nothing changed.");
});

test("503 or 403: refused, nothing refreshed", () => {
  for (const status of [503, 403, 400])
    assert.deepEqual(
      signOutOutcome("others", { status, result: { code: "unavailable" } }),
      { message: signOutFailedMessage, refresh: false, settled: false },
    );
});

test("a lost or unreadable answer: the sign-out may have landed", () => {
  const unknown = {
    message: signOutUnknownMessage,
    refresh: false,
    settled: false,
  };
  assert.equal(
    signOutUnknownMessage,
    "Couldn't confirm the sign-out. Reload to check.",
  );
  // No answer at all.
  assert.deepEqual(signOutOutcome("one", null), unknown);
  // A body that was not JSON (`call` resolves it to null), on a 200 and a 502.
  assert.deepEqual(
    signOutOutcome("one", { status: 200, result: null }),
    unknown,
  );
  assert.deepEqual(
    signOutOutcome("others", { status: 502, result: null }),
    unknown,
  );
  // Success without a count, or with a count that is not one.
  for (const data of [
    {},
    null,
    "1",
    { revoked: -1 },
    { revoked: 1.5 },
    { revoked: "1" },
  ])
    assert.deepEqual(
      signOutOutcome("others", { status: 200, result: { code: 0, data } }),
      unknown,
      JSON.stringify(data),
    );
  // A 200 whose code is not success.
  assert.deepEqual(
    signOutOutcome("one", {
      status: 200,
      result: { code: "unavailable", data: { revoked: 1 } },
    }),
    unknown,
  );
});

test("revokedCount reads only a well-formed success", () => {
  assert.equal(revokedCount(ok(2)), 2);
  assert.equal(revokedCount(ok(0)), 0);
  assert.equal(
    revokedCount({ status: 200, result: { code: 0, data: {} } }),
    null,
  );
  assert.equal(
    revokedCount({ status: 201, result: { code: 0, data: { revoked: 1 } } }),
    null,
  );
});

test("the waiting line's words", () => {
  assert.equal(`1 ${waitingWords(1)}`, "1 sign-in waiting for two-step");
  assert.equal(`3 ${waitingWords(3)}`, "3 sign-ins waiting for two-step");
});
