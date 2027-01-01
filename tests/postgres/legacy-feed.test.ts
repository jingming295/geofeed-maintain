import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LegacyFeedAddress } from "../../src/modules/publication/domain/feed";
import { legacyGeofeedResponse } from "../../src/server/publication/legacy-feed";

// The legacy reader is an outward contract that outlived its writer: existing
// consumers still fetch `/geofeed/<asnumber>/geofeed.csv`, so the two bodies, the
// status codes and the cache headers are frozen. Since 2026-11-21 it no longer
// reads the SQLite-era tree at all: only a migrated record's version is served.
test("the legacy reader keeps its published answers and never reads the disk", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "geofeed-legacy-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  try {
    // A non-digit segment is the old 400: one JSON body, no cache header.
    for (const asnumber of ["abc", "64496a", "", "f_123"]) {
      const response = await legacyGeofeedResponse(asnumber);
      assert.equal(response.status, 400, asnumber);
      assert.deepEqual(await response.json(), {
        message: "Invalid AS number",
      });
      assert.equal(response.headers.get("cache-control"), null, asnumber);
    }

    // A file left at `${DATA_DIR}/geofeed/<asn>/geofeed.csv` is not served any
    // more: without a gate, or for a value no record can carry, every digit id is
    // the old 404, not the new public 404.
    const csv = "203.0.113.0/24,US,US-CA,San Jose,94107\r\n";
    const directory = join(dataDir, "geofeed", "64496");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "geofeed.csv"), csv);
    for (const asnumber of ["64496", "64500", "0", "4294967296"]) {
      let asked = false;
      const miss = await legacyGeofeedResponse(
        asnumber,
        asnumber === "64496"
          ? undefined
          : async () => {
              asked = true;
              return { kind: "unknown" };
            },
      );
      assert.equal(miss.status, 404, asnumber);
      assert.deepEqual(await miss.json(), {
        message: "CSV file not found, please build the geofeed first",
      });
      // Red-team E1-F3 (fix 2026-12-04): the miss body stays frozen, but the
      // headers now keep shared caches from holding an answer that can become
      // a takedown, and no sniffing of the JSON as content.
      assert.equal(miss.headers.get("cache-control"), "no-store", asnumber);
      assert.equal(
        miss.headers.get("x-content-type-options"),
        "nosniff",
        asnumber,
      );
      // A value outside the column's range costs no database round trip.
      if (asnumber === "0" || asnumber === "4294967296")
        assert.equal(asked, false, asnumber);
    }
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    await rm(dataDir, { recursive: true, force: true });
  }
});

// The reader has no way to reach the old tree: it imports no file system module
// and not the legacy root. A refactor that brings the fallback back fails here.
test("the legacy reader imports no file system path", async () => {
  const source = await readFile(
    "src/server/publication/legacy-feed.ts",
    "utf8",
  );
  assert.doesNotMatch(source, /from "node:fs|from "fs|legacyGeofeedRoot/);
});

// FR22: a migrated number is answered by the record's current version, and every
// answer around it (the 200 headers, the 404 body, the 503 body)
// is still the frozen one. The gate is stubbed here because the database cases
// live in the PostgreSQL suites; what this pins is the reader's own decisions.
test("an aliased number serves its record's version, not the file", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "geofeed-legacy-alias-"));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dataDir;
  try {
    const migrated = "192.0.2.0/24,CA,CA-QC,Montreal,H2Y\r\n";
    const file = "198.51.100.0/24,US,US-NY,New York,10001\r\n";
    // The file the digit address used to read, still on disk and different from
    // the imported version: serving it would be a bug.
    const directory = join(dataDir, "geofeed", "65001");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "geofeed.csv"), file);

    const bytes = new TextEncoder().encode(migrated);
    const readVersion = async (versionId: string) =>
      versionId === "v-1" ? bytes : null;
    const gate =
      (address: LegacyFeedAddress) => async (): Promise<LegacyFeedAddress> =>
        address;

    const served = await legacyGeofeedResponse(
      "65001",
      gate({ kind: "version", versionId: "v-1", byteSize: bytes.byteLength }),
      readVersion,
    );
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "application/geofeed+csv");
    // The digit address keeps the header it has always published, on both bodies.
    assert.equal(
      served.headers.get("cache-control"),
      "public, max-age=0, must-revalidate",
    );
    assert.equal(served.headers.get("x-robots-tag"), "noindex");
    assert.equal(await served.text(), migrated);

    // An alias whose record is taken down, or that has nothing servable, is the
    // reader's own 404 — never the file left on disk.
    const hidden = await legacyGeofeedResponse(
      "65001",
      gate({ kind: "hidden" }),
    );
    assert.equal(hidden.status, 404);
    assert.deepEqual(await hidden.json(), {
      message: "CSV file not found, please build the geofeed first",
    });
    // Same header hardening as every other miss (E1-F3 fix).
    assert.equal(hidden.headers.get("cache-control"), "no-store");

    // A version whose bytes are gone, one whose length disagrees with its row,
    // and a gate that supplied no version reader at all are faults, not
    // takedowns: the frozen 503 body, never a 404.
    for (const [address, reader] of [
      [{ kind: "version", versionId: "gone", byteSize: 1 }, readVersion],
      [
        { kind: "version", versionId: "v-1", byteSize: bytes.byteLength + 1 },
        readVersion,
      ],
      // A gate that never supplied a version reader cannot serve one either.
      [{ kind: "version", versionId: "v-1", byteSize: bytes.byteLength }, null],
    ] as const) {
      const broken = await legacyGeofeedResponse(
        "65001",
        gate(address),
        reader ?? undefined,
      );
      assert.equal(broken.status, 503);
      assert.deepEqual(await broken.json(), {
        message: "An error occurred while retrieving the CSV file.",
      });
    }

    // An unanswerable gate fails closed instead of handing out the file: the same
    // frozen 503, and no path or SQL in the body.
    const failed = await legacyGeofeedResponse("65001", async () => {
      throw Object.assign(new Error("connection refused"), { code: "ECONN" });
    });
    assert.equal(failed.status, 503);
    const body = await failed.text();
    assert.equal(
      body,
      JSON.stringify({
        message: "An error occurred while retrieving the CSV file.",
      }),
    );
    assert.doesNotMatch(body, /65001|geofeed\.csv|ECONN/);

    // `unknown` and `file` no longer mean the pre-migration file: they are the
    // same frozen 404 as `hidden`, the file on disk is not read, and the version
    // reader is never consulted for them.
    for (const kind of ["unknown", "file"] as const) {
      let read = false;
      const dark = await legacyGeofeedResponse(
        "65001",
        gate({ kind }),
        async () => {
          read = true;
          return bytes;
        },
      );
      assert.equal(dark.status, 404, kind);
      assert.deepEqual(await dark.json(), {
        message: "CSV file not found, please build the geofeed first",
      });
      assert.equal(dark.headers.get("cache-control"), "no-store", kind);
      assert.equal(read, false, kind);
    }
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    await rm(dataDir, { recursive: true, force: true });
  }
});
