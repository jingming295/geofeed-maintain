import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { RipeAnnouncedPrefixes } from "../../src/infra/ripe/announced-prefixes";
import {
  RipeGate,
  defaultRipeSourceApp,
  readRipeSourceApp,
  ripeGate,
  ripeInFlightLimits,
} from "../../src/infra/ripe/gate";
import { RipePrefixOverview } from "../../src/infra/ripe/prefix-overview";
import { PrefixSyncFailure } from "../../src/modules/catalog/domain/prefix-sync";
import { UpstreamUnavailable } from "../../src/modules/publication/domain/job";

/*
 * RIPEstat allows 8 concurrent requests per IP. Every request goes through the
 * one gate of its process; these tests cover the gate alone, then both adapters
 * against a local server that counts what is in flight.
 */

const never = new AbortController().signal;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** A run that stays in its slot until it is told to settle. */
function held() {
  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { work: () => done, finish, fail };
}

test("the two processes' limits add up to RIPEstat's 8 or fewer", () => {
  assert.deepEqual(ripeInFlightLimits, { app: 3, worker: 5 });
  const { app, worker } = ripeInFlightLimits;
  assert.ok(app + worker <= 8);
});

test("sourceapp defaults, can be overridden, and is refused when invalid", () => {
  assert.equal(defaultRipeSourceApp, "geofeed-maintain");
  assert.equal(readRipeSourceApp({}), "geofeed-maintain");
  assert.equal(readRipeSourceApp({ RIPE_SOURCE_APP: "" }), "geofeed-maintain");
  for (const value of ["a", "My_app-2", "x".repeat(64)])
    assert.equal(readRipeSourceApp({ RIPE_SOURCE_APP: value }), value);
  for (const value of [" ", "a b", "a&b=c", "x".repeat(65), "ünicode", "a\n"])
    assert.throws(
      () => readRipeSourceApp({ RIPE_SOURCE_APP: value }),
      /RIPE_SOURCE_APP/,
      JSON.stringify(value),
    );
});

test("a process has one gate, even when the module loads twice", async () => {
  const gate = ripeGate("worker");
  assert.equal(ripeGate("worker"), gate);
  const specifier = "../../src/infra/ripe/gate.ts?second-copy";
  const copy = (await import(specifier)) as typeof import("../../src/infra/ripe/gate");
  assert.notEqual(copy.RipeGate, RipeGate);
  assert.equal(copy.ripeGate("worker"), gate);
  assert.throws(() => ripeGate("app"), /worker/);
});

test("a gate refuses a limit that could never let anything through", () => {
  for (const limit of [0, -1, 1.5, Number.NaN])
    assert.throws(() => new RipeGate(limit));
});

test("runs wait their turn, first come, first served", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(2);
  const runs = Array.from({ length: 6 }, held);
  const order: number[] = [];
  const all = runs.map((run, index) =>
    gate.run(never, () => {
      order.push(index);
      return run.work();
    }),
  );
  await sleep(0);
  assert.deepEqual(order, [0, 1]);
  // Any finished run lets in the one that has waited longest.
  runs[1].finish();
  await all[1];
  await sleep(0);
  assert.deepEqual(order, [0, 1, 2]);
  for (const run of runs) run.finish();
  await Promise.all(all);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
});

test("a slot handed on is still taken", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(1);
  const runs = Array.from({ length: 4 }, held);
  let inFlight = 0;
  let peak = 0;
  const enter = (index: number) =>
    gate.run(never, async () => {
      peak = Math.max(peak, ++inFlight);
      await runs[index].work();
      inFlight--;
    });
  const all = [enter(0), enter(1)];
  await sleep(0);
  runs[0].finish();
  await all[0];
  // The slot went from the first run to the second; newcomers wait for it.
  all.push(enter(2), enter(3));
  await sleep(0);
  assert.equal(inFlight, 1);
  for (const run of runs) run.finish();
  await Promise.all(all);
  assert.equal(peak, 1);
});

test("a first run takes the next free slot, in order among first runs", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(1);
  const blocker = held();
  const order: string[] = [];
  const enter = (name: string, first = false) =>
    gate.run(never, async () => void order.push(name), { first });
  const all = [gate.run(never, blocker.work)];
  for (let i = 0; i < 10; i++) all.push(enter(`overview ${i}`));
  all.push(enter("list 1", true), enter("list 2", true));
  blocker.finish();
  await Promise.all(all);
  assert.deepEqual(order.slice(0, 3), ["list 1", "list 2", "overview 0"]);
  assert.equal(order.length, 12);
});

test("an abort while queued rejects at once and leaves the queue", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(1);
  const blocker = held();
  const running = gate.run(never, blocker.work);
  const budget = new AbortController();
  const reason = new Error("budget spent");
  let called = 0;
  const work = async () => void called++;
  const waiting = [
    gate.run(budget.signal, work),
    gate.run(budget.signal, work, { first: true }),
  ];
  let later = 0;
  const behind = gate.run(never, async () => void later++);
  budget.abort(reason);
  for (const run of waiting)
    await assert.rejects(run, (error) => error === reason);
  // A signal that is already gone never waits at all.
  await assert.rejects(
    gate.run(budget.signal, work),
    (error) => error === reason,
  );
  assert.equal(later, 0);
  blocker.finish();
  await Promise.all([running, behind]);
  assert.equal(called, 0);
  assert.equal(later, 1);
  // The slot survived all of it.
  await gate.run(never, async () => undefined);
});

test("a run aborted just as its slot arrives gives the slot back", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(1);
  const budget = new AbortController();
  const blocker = held();
  let called = 0;
  const running = gate.run(never, blocker.work);
  const queued = gate.run(budget.signal, async () => void called++);
  // The blocker's own run must be listening first, so the abort lands between
  // the hand-over and the waiter's continuation.
  await sleep(0);
  const blockerDone = blocker.work().then(() => budget.abort());
  blocker.finish();
  await assert.rejects(queued);
  await Promise.all([running, blockerDone]);
  assert.equal(called, 0);
  await gate.run(never, async () => undefined);
});

test("a failed run gives its slot back, thrown or rejected", { timeout: 10_000 }, async () => {
  const gate = new RipeGate(1);
  const blocker = held();
  const failing = gate.run(never, blocker.work);
  const next = gate.run(never, async () => "next");
  blocker.fail(new Error("attempt failed"));
  await assert.rejects(failing, /attempt failed/);
  assert.equal(await next, "next");
  await assert.rejects(
    gate.run(never, () => {
      throw new Error("thrown");
    }),
    /thrown/,
  );
  assert.equal(await gate.run(never, async () => "after"), "after");
});

type Incoming = { resource: string; url: URL; response: ServerResponse };

/** A stand-in for RIPEstat that counts the requests it has not answered yet. */
async function registry() {
  const state = {
    inFlight: 0,
    peak: 0,
    requests: [] as Incoming[],
    /** What a request gets; the default answers both endpoints after `ms`. */
    ms: 20,
    handle: null as null | ((incoming: Incoming) => void),
  };
  const answer = (incoming: Incoming, status = 200, body?: string) => {
    state.inFlight--;
    incoming.response.writeHead(status, { "content-type": "application/json" });
    incoming.response.end(
      body ??
        JSON.stringify({
          data: incoming.url.pathname.startsWith("/announced")
            ? {
                prefixes: [
                  {
                    prefix: "192.0.2.0/24",
                    timelines: [{ endtime: "2026-11-24T12:00:00" }],
                  },
                ],
              }
            : { related_prefixes: [], asns: [{ asn: 64500 }] },
        }),
    );
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    const resource = url.searchParams.get("resource") ?? "";
    const incoming = { resource, url, response };
    state.requests.push(incoming);
    state.peak = Math.max(state.peak, ++state.inFlight);
    if (state.handle) state.handle(incoming);
    else setTimeout(() => answer(incoming), state.ms);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    state,
    answer,
    overviews: (
      gate: RipeGate,
      { timeoutMs = 5_000, maxRetry = 1, sourceApp = "test-app" } = {},
    ) =>
      new RipePrefixOverview({
        url: `${base}/overview`,
        timeoutMs,
        maxRetry,
        gate,
        sourceApp,
      }),
    lists: (
      gate: RipeGate,
      { timeoutMs = 5_000, maxRetry = 1, sourceApp = "test-app" } = {},
    ) =>
      new RipeAnnouncedPrefixes({
        url: `${base}/announced`,
        timeoutMs,
        maxRetry,
        gate,
        sourceApp,
      }),
    /** Resolves once `count` requests have reached the server. */
    async reached(count: number) {
      const until = Date.now() + 5_000;
      while (state.requests.length < count) {
        assert.ok(Date.now() < until, `only ${state.requests.length} requests`);
        await sleep(5);
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const now = new Date("2026-11-25T00:00:00Z");
const cidr = (index: number) => `10.0.${index}.0/24`;
const isUpstreamUnavailable = (error: unknown) =>
  error instanceof PrefixSyncFailure && error.code === "upstream_unavailable";

test("the adapters behind one gate", { timeout: 60_000 }, async (t) => {
  await t.test("50 overviews at once, at most 5 in flight", async () => {
    const ripe = await registry();
    try {
      const lookup = ripe.overviews(new RipeGate(5));
      const answers = await Promise.all(
        Array.from({ length: 50 }, (_, i) => lookup.overview(cidr(i), never)),
      );
      assert.equal(answers.length, 50);
      for (const { originAsn } of answers) assert.equal(originAsn, "64500");
      assert.equal(ripe.state.requests.length, 50);
      assert.equal(ripe.state.peak, 5);
    } finally {
      await ripe.close();
    }
  });

  await t.test("lists and overviews share the app's 3", async () => {
    const ripe = await registry();
    try {
      const gate = new RipeGate(ripeInFlightLimits.app);
      const lookup = ripe.overviews(gate);
      const lists = ripe.lists(gate);
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => [
          lookup.overview(cidr(i), never),
          lists.list(64500 + i, now, never),
        ]).flat() as Promise<unknown>[],
      );
      assert.equal(ripe.state.requests.length, 20);
      assert.equal(ripe.state.peak, 3);
    } finally {
      await ripe.close();
    }
  });

  await t.test("a list goes ahead of queued overviews", async () => {
    const ripe = await registry();
    try {
      const pending: Incoming[] = [];
      ripe.state.handle = (incoming) => void pending.push(incoming);
      const gate = new RipeGate(2);
      const lookup = ripe.overviews(gate);
      const all: Promise<unknown>[] = Array.from({ length: 12 }, (_, i) =>
        lookup.overview(cidr(i), never),
      );
      await ripe.reached(2);
      all.push(ripe.lists(gate).list(64500, now, never));
      await sleep(50);
      assert.equal(pending.length, 2);
      ripe.state.handle = (incoming) => ripe.answer(incoming);
      for (const incoming of pending) ripe.answer(incoming);
      await Promise.all(all);
      assert.equal(ripe.state.requests[2].resource, "AS64500");
      assert.equal(ripe.state.requests.length, 13);
    } finally {
      await ripe.close();
    }
  });

  await t.test("a budget that ends in the queue never fetches", async () => {
    const ripe = await registry();
    try {
      const pending: Incoming[] = [];
      ripe.state.handle = (incoming) => void pending.push(incoming);
      const gate = new RipeGate(1);
      const lookup = ripe.overviews(gate, { maxRetry: 3 });
      const lists = ripe.lists(gate, { maxRetry: 3 });
      const running = lookup.overview(cidr(0), never);
      await ripe.reached(1);
      const budget = new AbortController();
      const reason = new Error("budget spent");
      const overview = lookup.overview(cidr(1), budget.signal);
      const list = lists.list(64500, now, budget.signal);
      const started = Date.now();
      setTimeout(() => budget.abort(reason), 50);
      await assert.rejects(overview, (error) => error === reason);
      await assert.rejects(list, isUpstreamUnavailable);
      assert.ok(Date.now() - started < 900);
      // Later callers still get the slot once it is free.
      const later = lookup.overview(cidr(2), never);
      ripe.state.handle = (incoming) => ripe.answer(incoming);
      for (const incoming of pending) ripe.answer(incoming);
      await Promise.all([running, later]);
      assert.deepEqual(
        ripe.state.requests.map(({ resource }) => resource),
        [cidr(0), cidr(2)],
      );
    } finally {
      await ripe.close();
    }
  });

  await t.test("a retry pause holds no slot, and the retry queues", async () => {
    for (const adapter of ["overview", "list"] as const) {
      const ripe = await registry();
      try {
        const gate = new RipeGate(1);
        ripe.state.handle = (incoming) =>
          ripe.state.requests.length === 1
            ? ripe.answer(incoming, 500, "x".repeat(1_000_000))
            : ripe.answer(incoming);
        const lookup = ripe.overviews(gate, { maxRetry: 2 });
        const retried =
          adapter === "overview"
            ? lookup.overview(cidr(0), never)
            : ripe.lists(gate, { maxRetry: 2 }).list(64500, now, never);
        await ripe.reached(1);
        // The pause is one second; this answer arrives within it.
        const started = Date.now();
        await lookup.overview(cidr(1), never);
        assert.ok(Date.now() - started < 900, adapter);
        await retried;
        const first = adapter === "overview" ? cidr(0) : "AS64500";
        assert.deepEqual(
          ripe.state.requests.map(({ resource }) => resource),
          [first, cidr(1), first],
        );
      } finally {
        await ripe.close();
      }
    }
  });

  await t.test("a timeout and a bad body give the slot back", async () => {
    const ripe = await registry();
    try {
      const gate = new RipeGate(1);
      const lookup = ripe.overviews(gate, { timeoutMs: 150 });
      const lists = ripe.lists(gate, { timeoutMs: 150 });
      const silent = (incoming: Incoming) => void incoming;
      const unusable = (incoming: Incoming) =>
        ripe.answer(incoming, 200, "<html>not json</html>");
      ripe.state.handle = silent;
      await assert.rejects(
        lookup.overview(cidr(0), never),
        (error) => error instanceof UpstreamUnavailable,
      );
      await assert.rejects(lists.list(64500, now, never), isUpstreamUnavailable);
      ripe.state.handle = unusable;
      await assert.rejects(
        lookup.overview(cidr(1), never),
        (error) => !(error instanceof UpstreamUnavailable),
      );
      await assert.rejects(lists.list(64501, now, never), isUpstreamUnavailable);
      // Headers that arrive before a body that never ends are still one attempt.
      ripe.state.handle = ({ response }) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":');
      };
      await assert.rejects(
        lookup.overview(cidr(2), never),
        (error) => error instanceof UpstreamUnavailable,
      );
      ripe.state.handle = null;
      assert.equal(
        (await lookup.overview(cidr(3), never)).originAsn,
        "64500",
      );
    } finally {
      await ripe.close();
    }
  });

  await t.test("the slot covers the body, not only the headers", async () => {
    const ripe = await registry();
    try {
      const gate = new RipeGate(1);
      const lookup = ripe.overviews(gate);
      ripe.state.handle = ({ response }) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":');
      };
      const first = lookup.overview(cidr(0), never);
      await ripe.reached(1);
      const second = lookup.overview(cidr(1), never);
      await sleep(100);
      assert.equal(ripe.state.requests.length, 1);
      ripe.state.handle = null;
      ripe.state.requests[0].response.end('{"related_prefixes":[]}}');
      await Promise.all([first, second]);
      assert.equal(ripe.state.requests.length, 2);
    } finally {
      await ripe.close();
    }
  });

  await t.test("the timeout starts with the slot, not in the queue", async () => {
    const ripe = await registry();
    try {
      ripe.state.ms = 150;
      const gate = new RipeGate(1);
      const lookup = ripe.overviews(gate, { timeoutMs: 400 });
      const lists = ripe.lists(gate, { timeoutMs: 400 });
      // The last one waits far longer than one attempt may take.
      await Promise.all([
        ...Array.from({ length: 6 }, (_, i) =>
          lookup.overview(cidr(i), never),
        ),
        ...Array.from({ length: 4 }, (_, i) =>
          lists.list(64500 + i, now, never),
        ),
      ]);
      assert.equal(ripe.state.requests.length, 10);
    } finally {
      await ripe.close();
    }
  });

  await t.test("every request names the app beside its parameters", async () => {
    const ripe = await registry();
    try {
      const gate = new RipeGate(1);
      await ripe.overviews(gate).overview("192.0.2.0/24", never);
      await ripe.lists(gate).list(64500, now, never);
      assert.deepEqual(
        ripe.state.requests.map(({ url }) =>
          Object.fromEntries(url.searchParams),
        ),
        [
          {
            resource: "192.0.2.0/24",
            min_peers_seeing: "2",
            sourceapp: "test-app",
          },
          { resource: "AS64500", sourceapp: "test-app" },
        ],
      );
    } finally {
      await ripe.close();
    }
  });
});
