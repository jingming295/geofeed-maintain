import "server-only";
import { isPublicFeedSegment } from "@/modules/publication/domain/feed";
import { publicationHandlers } from "@/server/publication/http";
import { publicReadGate } from "@/server/identity/public-throttle";
import {
  legacyGeofeedResponse,
  type LegacyAddressGate,
  type LegacyVersionReader,
} from "@/server/publication/legacy-feed";
import { publicationDependencies } from "@/server/identity/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Next forbids two dynamic segment names at one position, so the legacy
// `/geofeed/<asnumber>/geofeed.csv` and the new `/geofeed/<f_ id>/geofeed.csv`
// share this one segment. Only the `f_` prefix names a public feed; every other
// value keeps the legacy reader's answers unchanged.
const handlers = publicationHandlers(publicationDependencies);

// The digit address is served only from PostgreSQL: a migrated number keeps
// pointing at the record the import created, through the record's current
// version, and every other number answers the legacy 404. The SQLite-era files
// on disk are no longer read (retired 2026-11-21).
const legacyGate: LegacyAddressGate = (asNumber) =>
  publicationDependencies().feeds.legacyAddress(asNumber);

// The bytes of that version, from the same immutable tree the `f_` link reads.
// Only called for a version id the gate returned.
const legacyVersion: LegacyVersionReader = (versionId) =>
  publicationDependencies().files.readFeedVersion(versionId);

// `GET` is the only exported verb. Any write method answers 405 from the
// framework, and there is no code path here that could write.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  if (!isPublicFeedSegment(id))
    return legacyGeofeedResponse(id, legacyGate, legacyVersion);

  // Red-team E1-F5: the public read budget, before the pointer query; the
  // legacy branch above is deliberately outside it (its frozen answers carry
  // no amplification worth throttling, and a digit probe stays cheap).
  const gate = await publicReadGate(request);
  if (gate) return gate;

  return handlers.read(id);
}
