import {
  PublicationFailure,
  feedNotFound,
  parsePublicFeedId,
} from "@/modules/publication/domain/feed";
import type {
  FeedContentStore,
  PublicationStore,
} from "@/modules/publication/ports/store";
import { noStoreHeaders } from "@/server/identity/http";

// Exact headers of a served version. `no-cache` forces a revalidation on every
// request, so the visibility gate runs again and a takedown is never outlived by
// a cached copy; `must-revalidate` forbids serving a stale body when the origin
// cannot be reached. The remaining headers treat the body as what it is — data
// a user wrote, served from the application's own origin: no sniffing
// (`nosniff`), no scripts, styles or framing in it (an empty CSP with
// `sandbox`), a download rather than a document (`attachment`), and `noindex`
// so web search engines do not list published CSV files discovered via WHOIS
// (geofeed readers ignore this header).
export const publicFeedHeaders = {
  "Content-Type": "application/geofeed+csv",
  "Cache-Control": "no-cache, must-revalidate",
  "Content-Disposition": 'attachment; filename="geofeed.csv"',
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

const invalidIdMessage = "The feed address is not valid.";

// The one and only miss answer. Built from the same constant body every time, so
// an unknown id, an unpublished record and every takedown are byte-identical.
function notFound(): Response {
  return Response.json(feedNotFound(), {
    status: 404,
    headers: noStoreHeaders,
  });
}

// Unknown faults are sanitized: no SQL, path, version id or configuration detail
// reaches the reader. Only the error class/code is logged. `PublicationFailure`
// also carries `not_found` (the owner surfaces answer it there); on this path
// that is the one fixed miss body, so the code and the 404 stay in step.
function failureResponse(error: unknown): Response {
  if (error instanceof PublicationFailure) {
    if (error.code === "not_found") return notFound();
    return Response.json(
      { code: error.code, message: invalidIdMessage },
      { status: 400, headers: noStoreHeaders },
    );
  }
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : error instanceof Error
        ? error.name
        : "unknown";
  console.error(`[publication] request failed (${code})`);
  return Response.json(
    { code: "unavailable", message: "This feed is temporarily unavailable." },
    { status: 503, headers: noStoreHeaders },
  );
}

// Dependency injection is server-side composition, never request input.
export function publicationHandlers(
  dependencies: () => { feeds: PublicationStore; files: FeedContentStore },
) {
  return {
    // Anonymous and read-only: no cookie is read, no session is looked up or
    // created, and the path has no write verb to export.
    async read(id: string): Promise<Response> {
      try {
        // Parsing precedes both adapters, so a malformed id reads nothing.
        const publicId = parsePublicFeedId(id);
        const { feeds, files } = dependencies();
        const feed = await feeds.currentFeed(publicId);
        // A miss never touches the file store: nothing published and every
        // takedown look the same from here.
        if (!feed) return notFound();
        const bytes = await files.readFeedVersion(feed.versionId);
        // The pointer says a version exists but its file does not. That is an
        // operational fault, not a takedown, so it must not become a 404.
        if (!bytes) return failureResponse({ code: "missing_file" });
        // A truncated or extended file is the same kind of fault: the recorded
        // length is the contract, so a mismatched artefact is never served as a
        // normal publication.
        if (bytes.byteLength !== feed.byteSize)
          return failureResponse({ code: "size_mismatch" });
        return new Response(bytes, { headers: { ...publicFeedHeaders } });
      } catch (error) {
        return failureResponse(error);
      }
    },
  };
}
