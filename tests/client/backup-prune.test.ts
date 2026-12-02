import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultBackupKeep,
  pruneAfterBackup,
  pruneBackups,
  readBackupKeep,
} from "../../src/infra/backup/prune";
import { BackupError } from "../../src/infra/backup/snapshot";

/*
 * Retention after a published backup, on a temp directory: only directories the
 * backup command publishes (`<UTC stamp>-<8 hex>` with a manifest) are
 * candidates, the oldest go first, and the run's own backup always stays.
 */

/** `20261101T023000Z-0000000a` and on, one day apart, oldest first. */
function backupName(day: number): string {
  const at = new Date(Date.UTC(2026, 10, 1 + day, 2, 30));
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${stamp}-${day.toString(16).padStart(8, "0")}`;
}

function withBackups(
  count: number,
  body: (dir: string, names: string[]) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "backup-prune-"));
    try {
      const names = Array.from({ length: count }, (_, day) => backupName(day));
      for (const name of names) {
        mkdirSync(join(dir, name, "feed"), { recursive: true });
        writeFileSync(join(dir, name, "manifest.json"), "{}\n");
        writeFileSync(join(dir, name, "database.dump"), "dump");
      }
      await body(dir, names);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  "16 published plus this run's, keep 14: the 3 oldest go",
  withBackups(17, async (dir, names) => {
    const published = names[16];
    const report = await pruneBackups(dir, 14, published);
    assert.deepEqual(report.deleted, names.slice(0, 3));
    assert.equal(report.kept, 14);
    assert.equal(report.error, undefined);
    assert.deepEqual(readdirSync(dir).sort(), names.slice(3));
  }),
);

test(
  "this run's backup stays even when its stamp is the oldest",
  withBackups(5, async (dir, names) => {
    // A clock that stepped back: the run just published the lowest stamp.
    const report = await pruneBackups(dir, 2, names[0]);
    assert.deepEqual(report.deleted, names.slice(1, 4));
    assert.deepEqual(readdirSync(dir).sort(), [names[0], names[4]]);
  }),
);

test(
  "keep 1 leaves only this run's backup; keep 0 prunes nothing",
  withBackups(4, async (dir, names) => {
    const none = await pruneBackups(dir, 0, names[3]);
    assert.deepEqual(none.deleted, []);
    assert.equal(none.kept, 4);
    assert.equal(readdirSync(dir).length, 4);
    const one = await pruneBackups(dir, 1, names[3]);
    assert.deepEqual(one.deleted, names.slice(0, 3));
    assert.deepEqual(readdirSync(dir), [names[3]]);
  }),
);

test(
  "staging directories, stray files, manifest-less and symlinked dirs are never touched",
  withBackups(3, async (dir, names) => {
    const strays = [
      ".staging-6f1d1c3e-0b39-4b55-9d0d-6d2b9b0f6a11",
      "notes.txt",
      backupName(-3), // the right name, but no manifest.json
      backupName(-2), // a symlink carrying a backup's name
      "20261001T023000Z-ABCDEF12", // upper-case hex is not what the command writes
      "20261001T023000Z-1a2b3c4d-old",
      "last-run.json",
    ];
    mkdirSync(join(dir, strays[0]));
    writeFileSync(join(dir, strays[0], "manifest.json"), "{}\n");
    writeFileSync(join(dir, strays[1]), "keep me\n");
    mkdirSync(join(dir, strays[2]));
    symlinkSync(join(dir, names[0]), join(dir, strays[3]));
    for (const name of strays.slice(4, 6)) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "manifest.json"), "{}\n");
    }
    writeFileSync(join(dir, strays[6]), "{}\n");

    const report = await pruneBackups(dir, 1, names[2]);
    assert.deepEqual(report.deleted, names.slice(0, 2));
    assert.deepEqual(readdirSync(dir).sort(), [...strays, names[2]].sort());
  }),
);

test("BACKUP_KEEP: default 14, 0 allowed, anything else is a config error", () => {
  assert.equal(defaultBackupKeep, 14);
  assert.equal(readBackupKeep({}), 14);
  assert.equal(readBackupKeep({ BACKUP_KEEP: "  " }), 14);
  assert.equal(readBackupKeep({ BACKUP_KEEP: "0" }), 0);
  assert.equal(readBackupKeep({ BACKUP_KEEP: " 30 " }), 30);
  for (const bad of ["-1", "1.5", "1e2", "abc", "0x10", "10001"])
    assert.throws(
      () => readBackupKeep({ BACKUP_KEEP: bad }),
      (error) =>
        error instanceof BackupError && /BACKUP_KEEP/.test(error.message),
      bad,
    );
});

test(
  "a failed run prunes nothing; a succeeded one prunes beside its directory",
  withBackups(4, async (dir, names) => {
    for (const directory of [null, join(dir, names[3])])
      assert.equal(
        await pruneAfterBackup({ state: "failed", directory }, 1),
        null,
      );
    assert.equal(readdirSync(dir).length, 4);
    const report = await pruneAfterBackup(
      { state: "succeeded", directory: join(dir, names[3]) },
      2,
    );
    assert.deepEqual(report?.deleted, names.slice(0, 2));
    const missing = await pruneAfterBackup(
      { state: "succeeded", directory: join(dir, "gone", names[3]) },
      2,
    );
    assert.match(missing?.error ?? "", /nothing was pruned/);
    assert.equal(missing?.kept, null);
  }),
);
