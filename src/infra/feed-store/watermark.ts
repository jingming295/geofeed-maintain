// The disk watermark of the publish gate (red-team E6-F5): a publish click is
// refused while the feed filesystem has less free space than the configured
// floor. The feed version tree is the only large, attacker-scalable write this
// system has, so the floor is what keeps "publish forever" from being "fill
// the disk". No `server-only` marker on purpose: `scripts/feed-worker.ts`
// imports feed-store modules without a server runtime.
import { statfs } from "node:fs/promises";
import { feedStorageRoot } from "./root";

/** `FEED_STORAGE_MIN_FREE_MB`: floor of free bytes on the feed filesystem.
 * Default 2048 MiB; `0` disables the gate; a negative, non-numeric or missing
 * beyond default value falls back to the default. */
export function storageWatermarkMinBytes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.FEED_STORAGE_MIN_FREE_MB;
  const value = raw === undefined ? 2048 : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value) * 1024 * 1024;
}

/**
 * `true` while the filesystem holding the immutable feed root has fewer free
 * bytes than the floor. A statfs failure (root missing, permissions) answers
 * `false`: the gate is best-effort and the write path reports its own real
 * error; the gate exists to stop a flood, not to shadow real faults.
 */
export async function storageWatermarkBreached(
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  const min = storageWatermarkMinBytes(env);
  if (min <= 0) return false;
  try {
    const stats = await statfs(feedStorageRoot(env));
    return Number(stats.bavail) * stats.bsize < min;
  } catch {
    return false;
  }
}
