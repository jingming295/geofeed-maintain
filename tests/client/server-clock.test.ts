import assert from "node:assert/strict";
import test from "node:test";
import { serverOffsetMs } from "../../src/lib/client/server-clock";
import { publishFeed, resumePublish } from "../../src/lib/client/publish-job";

/*
 * Publishing never asks the device clock to be right: the browser estimates
 * the server's clock from the anchor's round trip and times everything on it.
 */

test("serverOffsetMs reads the server's instant at the round trip's midpoint", () => {
  // Sent at 1000, answered at 1200: the server stamped its 5000 at ~1100.
  assert.equal(serverOffsetMs(1_000, 1_200, 5_000), 3_900);
  // A server running behind gives a negative offset.
  assert.equal(serverOffsetMs(10_000, 10_000, 4_800), -5_200);
});

function respond(status: number, data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

for (const skewMs of [-5_200, 30_000]) {
  test(`a publish succeeds when the server clock is ${skewMs} ms off`, async () => {
    const realFetch = globalThis.fetch;
    const serverNow = () => Date.now() + skewMs;
    const job = (state: string) => ({
      id: "j1",
      state,
      deadlineAt: new Date(serverNow() + 60_000).toISOString(),
      receivedAt: new Date(serverNow()).toISOString(),
      failureCode: null,
      versionId: state === "succeeded" ? "v1" : null,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith("/feed-jobs/anchor"))
        return respond(200, {
          anchor: "a",
          serverTime: new Date(serverNow()).toISOString(),
          expiresAt: new Date(serverNow() + 15_000).toISOString(),
          ttlMs: 15_000,
          remainingBudgetMs: 60_000,
          // What the server used to send for the browser to refuse on: a
          // client that compares clocks again would fail this test.
          clockSkewMs: 2_000,
        });
      if (path.endsWith("/feed-jobs"))
        return respond(202, { job: job("queued") });
      return respond(200, { job: job("succeeded") });
    }) as typeof fetch;
    try {
      assert.deepEqual(await publishFeed("asn"), {
        kind: "succeeded",
        versionId: "v1",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

test("a reload resumes the record's publish in flight, or does nothing", async () => {
  const realFetch = globalThis.fetch;
  const skewMs = -5_200;
  const serverNow = () => Date.now() + skewMs;
  let inFlight = true;
  let polls = 0;
  const job = (state: string) => ({
    id: "j1",
    state,
    deadlineAt: new Date(serverNow() + 60_000).toISOString(),
    receivedAt: new Date(serverNow()).toISOString(),
    failureCode: null,
    versionId: state === "succeeded" ? "v1" : null,
  });
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    requests.push(`${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/feed-jobs"))
      return respond(200, {
        job: inFlight ? job("running") : null,
        serverTime: new Date(serverNow()).toISOString(),
      });
    polls++;
    return respond(200, { job: job("succeeded") });
  }) as typeof fetch;
  try {
    const phases: string[] = [];
    assert.deepEqual(
      await resumePublish("asn", { onPhase: (phase) => phases.push(phase) }),
      { kind: "succeeded", versionId: "v1" },
    );
    assert.deepEqual(phases, ["running"]);
    assert.equal(polls, 1);

    inFlight = false;
    requests.length = 0;
    assert.equal(await resumePublish("asn"), null);
    // Asking is all it does: a reload never starts a publish.
    assert.deepEqual(requests, ["GET /api/manage/asns/asn/feed-jobs"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
