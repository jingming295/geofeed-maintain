import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { BackupError, manifestFileName, type BackupReport } from "./snapshot";

// Retention for published backups: after a run publishes, keep the newest
// `BACKUP_KEEP` of them and delete the rest. Only directories the backup command
// itself publishes are candidates — a name `<UTC stamp>-<8 hex>` (the stamp
// `snapshot.ts` builds) holding a `manifest.json` — so a `.staging-*` directory,
// a stray file or anything an operator put next to them is never touched, and the
// directory this run just published is never deleted.

/** How many published backups stay when nothing says otherwise. */
export const defaultBackupKeep = 14;

const maxBackupKeep = 10_000;

/** `20261027T031500Z-1a2b3c4d`: what `runBackup` names a published directory. */
export const publishedBackupName = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

/**
 * `BACKUP_KEEP` as a count: default 14, 0 means never prune. Read before the run
 * starts, so a bad value is a configuration error and no backup is taken.
 */
export function readBackupKeep(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BACKUP_KEEP?.trim();
  if (!raw) return defaultBackupKeep;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value > maxBackupKeep)
    throw new BackupError(
      "aborted",
      `BACKUP_KEEP must be an integer in 0..${maxBackupKeep}; 0 keeps every backup.`,
    );
  return value;
}

export type PruneReport = {
  keep: number;
  /** Directory names removed, oldest first. */
  deleted: string[];
  /**
   * Published backups left in place, this run's included; null when the
   * directory could not be listed.
   */
  kept: number | null;
  /** Set when a deletion failed; fixed wording, never a filesystem detail. */
  error?: string;
};

async function isPublishedBackup(
  backupDir: string,
  name: string,
): Promise<boolean> {
  if (!publishedBackupName.test(name)) return false;
  try {
    // lstat: a symlink that happens to carry the name is not a backup this
    // command published, and is not followed.
    const directory = await lstat(join(backupDir, name));
    if (!directory.isDirectory()) return false;
    const manifest = await lstat(join(backupDir, name, manifestFileName));
    return manifest.isFile();
  } catch {
    return false;
  }
}

/**
 * Deletes the oldest published backups in `backupDir` until `keep` remain.
 * `published` is the directory name this run just published: it is counted
 * among the kept ones and never deleted, whatever its stamp says. Call it only
 * after a successful run.
 */
export async function pruneBackups(
  backupDir: string,
  keep: number,
  published: string,
): Promise<PruneReport> {
  const names: string[] = [];
  for (const name of await readdir(backupDir))
    if (name !== published && (await isPublishedBackup(backupDir, name)))
      names.push(name);
  // The UTC stamp leads the name, so name order is age order; newest first.
  names.sort().reverse();
  // 0 keeps every backup: nothing below runs, the count is still the real one.
  if (keep === 0) return { keep, deleted: [], kept: names.length + 1 };
  // This run's own backup takes one of the places.
  const others = Math.max(keep - 1, 0);
  const doomed = names.slice(others).reverse();
  const deleted: string[] = [];
  for (const name of doomed) {
    try {
      await rm(join(backupDir, name), { recursive: true, force: true });
    } catch {
      // Stop at the first one that will not go: the report still says which
      // ones did, and the run's exit code says retention needs a look.
      return {
        keep,
        deleted,
        kept: names.length - deleted.length + 1,
        error: `${name} could not be deleted; no newer backup was pruned after it.`,
      };
    }
    deleted.push(name);
  }
  return { keep, deleted, kept: names.length - deleted.length + 1 };
}

/**
 * Retention for one finished run: nothing unless it published successfully,
 * otherwise `pruneBackups` next to the directory it published. A listing that
 * fails is reported, never thrown: the backup itself is already good.
 */
export async function pruneAfterBackup(
  report: Pick<BackupReport, "state" | "directory">,
  keep: number,
): Promise<PruneReport | null> {
  if (report.state !== "succeeded" || !report.directory) return null;
  try {
    return await pruneBackups(
      dirname(report.directory),
      keep,
      basename(report.directory),
    );
  } catch {
    return {
      keep,
      deleted: [],
      kept: null,
      error: "The backup directory could not be listed; nothing was pruned.",
    };
  }
}
