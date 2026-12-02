import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  FeedContentStore,
  FeedVersionWriter,
} from "../../modules/publication/ports/store";

// Version files are uuid-named directories under the feed root:
//   <root>/<version id>/geofeed.csv
// The id is the directory name so a future write can stage a directory and
// rename it into place, and so a stray id can never address another version.
const versionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertVersionId(versionId: string): void {
  // The id always comes from a database row or from this process, never from the
  // request, so a non-uuid is a defect rather than a miss. Rejecting it before
  // joining the path is what keeps `..` and absolute segments out of the tree.
  if (!versionIdPattern.test(versionId))
    throw new Error("Feed version id must be a uuid.");
}

// A rename is only durable once the directory entry itself is flushed (AD-9).
async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Reads and writes immutable feed versions on disk. Reading never mutates or
 * caches: the bytes are served exactly as stored. Writing happens once per
 * version — the bytes are staged in a temp file beside their target, flushed,
 * then renamed into place — so no reader can observe a half-written artefact.
 */
export class FileFeedStore implements FeedContentStore, FeedVersionWriter {
  constructor(private readonly root: string) {}

  async readFeedVersion(
    versionId: string,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    assertVersionId(versionId);
    try {
      return await readFile(join(this.root, versionId, "geofeed.csv"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A pointer whose file is gone is not the same as "nothing published";
      // the caller answers 503 instead of a 404 that would read as a takedown.
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
  }

  async writeFeedVersion(versionId: string, bytes: Uint8Array): Promise<void> {
    assertVersionId(versionId);
    await mkdir(this.root, { recursive: true });
    const directory = join(this.root, versionId);
    // Exclusive creation: an existing directory means this id already holds a
    // version, and an immutable artefact is never replaced.
    await mkdir(directory);
    const target = join(directory, "geofeed.csv");
    const temp = join(
      directory,
      `.geofeed.csv.${process.pid}.${randomUUID()}.tmp`,
    );
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, target);
      await syncDirectory(directory);
    } catch (error) {
      // Nothing was committed: drop the temp file and the directory this call
      // created, so a failed generation leaves no half-version behind.
      await handle?.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
  }

  async discardFeedVersion(versionId: string): Promise<void> {
    assertVersionId(versionId);
    await rm(join(this.root, versionId), { recursive: true, force: true });
  }

  /**
   * Every version-shaped directory in the root, with its own modification time.
   * The collector is the only caller: a directory it is asked about may have no
   * `feed_versions` row at all (a worker that died between the write and the
   * commit), and only the filesystem knows it exists. Anything that is not a
   * version id is not reported, so the sweep can never be pointed at a file the
   * store did not create.
   */
  async listFeedVersions(): Promise<Array<{ id: string; modifiedAt: Date }>> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      // No root at all is "nothing has been published yet", not a failure.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const found: Array<{ id: string; modifiedAt: Date }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !versionIdPattern.test(entry.name)) continue;
      try {
        const info = await stat(join(this.root, entry.name));
        found.push({ id: entry.name, modifiedAt: info.mtime });
      } catch {
        // Gone between the listing and the stat: a previous run collected it.
      }
    }
    return found;
  }
}
