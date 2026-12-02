import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  dataDirectory,
  feedStorageRoot,
  legacyGeofeedRoot,
} from "../../src/infra/feed-store/root";

// The read side and the worker have to agree on where a version file lives: the
// worker writes `FEED_STORAGE_DIR/<id>/geofeed.csv` and every public link reads
// it back. They computed it separately until both call this resolver, so the
// cases below are the ones a deployment can actually configure — including the
// shapes that used to disagree (a trailing slash, a whitespace value).
test("the read path and the worker resolve one feed root", async () => {
  const cases: Array<
    [
      env: Record<string, string | undefined>,
      expectedFeeds: string,
      expectedLegacy: string,
    ]
  > = [
    [{}, "./data/feeds", "./data/geofeed"],
    [
      { DATA_DIR: "/srv/geofeed" },
      "/srv/geofeed/feeds",
      "/srv/geofeed/geofeed",
    ],
    [
      { DATA_DIR: "/srv/geofeed/" },
      "/srv/geofeed/feeds",
      "/srv/geofeed/geofeed",
    ],
    [
      { DATA_DIR: "/srv/geofeed", FEED_STORAGE_DIR: "/var/lib/feeds" },
      "/var/lib/feeds",
      "/srv/geofeed/geofeed",
    ],
    [
      { DATA_DIR: "/srv/geofeed", FEED_STORAGE_DIR: "  /var/lib/feeds  " },
      "/var/lib/feeds",
      "/srv/geofeed/geofeed",
    ],
    [
      { DATA_DIR: "/srv/geofeed", FEED_STORAGE_DIR: "   " },
      "/srv/geofeed/feeds",
      "/srv/geofeed/geofeed",
    ],
  ];
  for (const [env, expectedFeeds, expectedLegacy] of cases) {
    assert.equal(feedStorageRoot(env), expectedFeeds, JSON.stringify(env));
    assert.equal(legacyGeofeedRoot(env), expectedLegacy, JSON.stringify(env));
    // The immutable root is always inside the data directory the legacy tree
    // uses, unless it was pointed somewhere else on purpose.
    if (!env.FEED_STORAGE_DIR?.trim())
      assert.equal(
        feedStorageRoot(env),
        `${dataDirectory(env)}/feeds`,
        JSON.stringify(env),
      );
  }

  // Both sides call the resolver instead of spelling the rule out: the worker
  // cannot import the server config module, which is exactly how the second copy
  // appeared, and a hand-written fallback there would drift again.
  const config = await readFile("src/server/config.ts", "utf8");
  assert.match(config, /feedStorageDir: feedStorageRoot\(\)/);
  // The legacy tree is read only by the migration tooling and the cutover check
  // now; the running app no longer serves it, so the config does not name it.
  assert.doesNotMatch(config, /legacyGeofeedRoot/);
  assert.doesNotMatch(config, /\$\{dataDir\}\/feeds/);
  const worker = await readFile("scripts/feed-worker.ts", "utf8");
  assert.match(worker, /new FileFeedStore\(feedStorageRoot\(process\.env\)\)/);
  assert.doesNotMatch(worker, /DATA_DIR/);
});
