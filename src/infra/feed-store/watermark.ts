// The free-space floor of Publish (red-team E6-F5): a click that would start a
// new publish is refused while the feed filesystem has less free space than the
// floor. The feed version tree is the only large, attacker-scalable write this
// system has, so the floor is what keeps "publish forever" from being "fill
// the disk". No `server-only` marker on purpose: `scripts/feed-worker.ts`
// imports feed-store modules without a server runtime.
import { statfs } from "node:fs/promises";
import { feedStorageRoot } from "./root";

const setting = "FEED_STORAGE_MIN_FREE_MB";
const MiB = 1024 * 1024;

/**
 * The figures one check used, as the log line of a refusal prints them. In
 * whole MiB, free and total rounded down and the floor rounded up, so the line
 * never shows a free figure that reaches its floor.
 */
export type StorageShortage = {
  freeMiB: number;
  floorMiB: number;
  totalMiB: number;
  directory: string;
  /** The setting that moves the floor, whether or not it is set. */
  setting: string;
};

/**
 * `FEED_STORAGE_MIN_FREE_MB` in bytes: MiB, fractions allowed, taken as
 * written. `null`, like not set at all, when it is blank, only spaces, negative
 * or not a number.
 */
function configuredFloor(
  env: Record<string, string | undefined>,
): number | null {
  const raw = env[setting]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value * MiB : null;
}

/**
 * `null` while there is room to start another publish; the figures while the
 * filesystem that holds the feed files has less free space than the floor.
 *
 * The floor is the setting, or without one the smaller of 2 GiB and a quarter
 * of the disk, so a small disk can publish too; `0` turns the check off. Sizes
 * are what `df` shows as Size and Avail. A failed `statfs` (directory missing,
 * no permission) is no shortage: the write path reports its own real error;
 * the floor exists to stop a flood, not to shadow real faults.
 */
export async function storageShortage(
  env: Record<string, string | undefined> = process.env,
): Promise<StorageShortage | null> {
  const configured = configuredFloor(env);
  if (configured === 0) return null;
  const directory = feedStorageRoot(env);
  let free: number;
  let total: number;
  try {
    const stats = await statfs(directory);
    // The unit `df` counts in. `bsize` is only the preferred transfer size,
    // which a network volume may put at 1 MiB; older Node has no `frsize`.
    const unit = stats.frsize || stats.bsize;
    free = stats.bavail * unit;
    total = stats.blocks * unit;
  } catch {
    return null;
  }
  const floor = configured ?? Math.min(2048 * MiB, total / 4);
  if (free >= floor) return null;
  return {
    freeMiB: Math.floor(free / MiB),
    floorMiB: Math.ceil(floor / MiB),
    totalMiB: Math.floor(total / MiB),
    directory,
    setting,
  };
}
