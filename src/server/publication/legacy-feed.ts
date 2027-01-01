import {
  parseLegacyAsNumber,
  type LegacyFeedAddress,
} from "@/modules/publication/domain/feed";

/**
 * The database half of the legacy address, supplied by the caller so this reader
 * still imports no database, configuration or session module. It answers what
 * may be served for an AS number: the migrated record's version (`version`), or
 * nothing at all (`unknown`, `file`, `hidden`).
 */
export type LegacyAddressGate = (
  asNumber: number,
) => Promise<LegacyFeedAddress>;

/**
 * The immutable version reader for a migrated number. Keyed by the version id the
 * gate returned, so no path, AS number or request value is ever joined into it.
 */
export type LegacyVersionReader = (
  versionId: string,
) => Promise<Uint8Array<ArrayBuffer> | null>;

// The one body this reader has always answered when a digit address has nothing
// to serve, reused so a takedown and a number no record carries are
// indistinguishable. It is the pre-migration contract and stays byte-for-byte.
// Red-team E1-F3: the miss and fault answers carry no-store themselves — the
// body is frozen, the headers are not part of that freeze, and a shared cache
// must never keep an answer that can turn into a takedown.
const missHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
function notFound(): Response {
  return Response.json(
    { message: "CSV file not found, please build the geofeed first" },
    { status: 404, headers: missHeaders },
  );
}

// The one failure answer: the frozen body of the gate failure, reused for a
// version whose bytes are gone or whose length disagrees with its row. A fault
// must not read as a takedown, and its body must not gain a path or a version id.
function unavailable(): Response {
  return Response.json(
    { message: "An error occurred while retrieving the CSV file." },
    { status: 503, headers: missHeaders },
  );
}

/** Only the anonymous-fault class or code is logged, never a path or SQL. */
function describe(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : error instanceof Error
      ? error.name
      : "unknown";
}

// The headers of a legacy 200. They are part of the published contract: the CSV
// type and `public, max-age=0, must-revalidate` are what every third-party device
// already read on the SQLite-era file, and the migrated answer keeps them.
// Red-team E1-F3: nosniff rides along — an additive hardening header changes no
// device's parsing, while a text sniff must never reinterpret the CSV.
// `X-Robots-Tag: noindex` likewise keeps web search engines from indexing CSVs
// discovered via WHOIS without affecting geofeed consumers.
const hitHeaders = {
  "Content-Type": "application/geofeed+csv",
  "Cache-Control": "public, max-age=0, must-revalidate",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

/**
 * The legacy reader, kept byte-for-byte in its answers: a non-digit id answers
 * `400 {"message":"Invalid AS number"}` with no cache header. It shares the
 * dynamic segment with the new public id but nothing else.
 *
 * An all-digit id is served only from PostgreSQL. When the number has a
 * migration alias (FR22), the gate names that record's current version and the
 * address serves those bytes — so the address follows the migrated record
 * forever, including the owner's later publishes and every takedown, and a
 * same-number record added by another account can never take it over. Every
 * other answer of the gate (`hidden`, a record with no alias, or no record at
 * all) is this reader's own 404, and so is a call without a gate. The
 * SQLite-era files under `<DATA_DIR>/geofeed` are never read here any more
 * (retired 2026-11-21); only the migration tooling and the cutover check still
 * look at that tree. A gate that cannot answer fails closed with the frozen 503.
 *
 * It is separate from the publication handlers so those stay free of the
 * configuration module, and so no publication code path can import the legacy
 * reader by accident. The URL, the bodies and the cache headers are an outward
 * contract, testable without a Next runtime.
 */
export async function legacyGeofeedResponse(
  asnumber: string,
  gate?: LegacyAddressGate,
  readVersion?: LegacyVersionReader,
): Promise<Response> {
  if (!/^\d+$/.test(asnumber)) {
    return Response.json({ message: "Invalid AS number" }, { status: 400 });
  }

  // A value outside `user_asns.as_number`'s range cannot name a record, so there
  // is nothing to ask and nothing to serve.
  const asNumber = parseLegacyAsNumber(asnumber);
  if (!gate || asNumber === null) return notFound();

  let address: LegacyFeedAddress;
  try {
    address = await gate(asNumber);
  } catch (error) {
    // The gate is a database read. Only the error class/code is logged, never a
    // connection string or SQL, and a fault must not read as a takedown.
    console.error(`[legacy-feed] visibility check failed (${describe(error)})`);
    return unavailable();
  }
  if (address.kind !== "version") return notFound();

  // The alias's own fault branches: a missing file or a length that disagrees
  // with the recorded `byte_size` is an operational failure, not a takedown.
  try {
    const bytes = readVersion ? await readVersion(address.versionId) : null;
    if (!bytes || bytes.byteLength !== address.byteSize) {
      console.error("[legacy-feed] version unavailable");
      return unavailable();
    }
    return new Response(bytes, { headers: { ...hitHeaders } });
  } catch (error) {
    console.error(`[legacy-feed] version unreadable (${describe(error)})`);
    return unavailable();
  }
}
