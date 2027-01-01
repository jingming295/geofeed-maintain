import {
  parseCityInput,
  parseCountryCode,
  parseZipcodeInput,
} from "./location";
import { cidrKey, cidrMaxLength } from "./prefix";
import { CatalogFailure } from "./user-asn";

export const importMaxBytes = 1024 * 1024;
export const importMaxRows = 10_000;
export const importLimitMessage =
  "Use up to 1 MiB and 10,000 data lines per import.";

export type ImportLocation = {
  country: string;
  subdivision: string | null;
  city: string | null;
  zipcode: string | null;
  countryRetired?: boolean;
  subdivisionRetired?: boolean;
};

type SourceLine = { line: number; cidr: string };
type RejectedLine = SourceLine & {
  issue:
    | "network"
    | "duplicate"
    | "format"
    | "country"
    | "subdivision"
    | "city"
    | "zipcode"
    | "empty"
    | "retired"
    | "unmatched"
    | "unchanged";
};
export type ImportCandidate = SourceLine & ImportLocation;
export type ParsedLine = ImportCandidate | RejectedLine;
export type ImportChange = SourceLine & {
  current: ImportLocation | null;
  next: ImportLocation;
};
export type ImportRow = RejectedLine | ImportChange;
export type ImportPreview = { previewId: string; rows: ImportRow[] };
export type ImportSelection = { previewId: string; lines: number[] };

export function parseImport(body: Record<string, unknown>): {
  text: string;
  selection: ImportSelection | null;
} {
  const { text, previewId, lines } = body;
  if (typeof text !== "string" || !text.isWellFormed())
    throw new CatalogFailure("invalid_request");
  if (Object.keys(body).length === 1) return { text, selection: null };
  if (
    Object.keys(body).length !== 3 ||
    typeof previewId !== "string" ||
    !/^[a-f0-9]{64}$/.test(previewId) ||
    !Array.isArray(lines) ||
    !lines.length ||
    lines.length > importMaxRows ||
    lines.some((n) => !Number.isSafeInteger(n) || n < 1) ||
    new Set(lines).size !== lines.length
  )
    throw new CatalogFailure("invalid_request");
  return { text, selection: { previewId, lines } };
}

// One record per physical line. A geofeed field may be quoted, but cannot
// itself contain a comma or a line break. Ignore future fields after postal.
function field(raw: string): string | null {
  const value = raw.trim();
  if (!value.includes('"')) return value;
  if (!/^"(?:[^"]|"")*"$/.test(value)) return null;
  return value.slice(1, -1).replaceAll('""', '"').trim();
}

function location(source: SourceLine, fields: (string | null)[]): ParsedLine {
  if (
    fields.length !== 5 ||
    fields.some((value) => value === null || value.includes("\0"))
  )
    return { ...source, issue: "format" };
  const [, alpha, region, name, postal] = fields;
  if (!alpha && !region && !name && !postal)
    return { ...source, issue: "empty" };
  let issue: RejectedLine["issue"] = "country";
  try {
    const country = parseCountryCode(alpha);
    if (
      region &&
      (!/^[a-z]{2}-[a-z0-9]{1,3}$/i.test(region) ||
        region.slice(0, 2).toUpperCase() !== country)
    )
      return { ...source, issue: "subdivision" };
    const subdivision = region ? region.slice(3).toUpperCase() : null;
    const place = subdivision
      ? { countryCode: country, subdivisionCode: subdivision }
      : { countryCode: country };
    issue = "city";
    const city = name ? parseCityInput({ ...place, name }).name : null;
    issue = "zipcode";
    const zipcode = postal
      ? parseZipcodeInput({ ...place, code: postal }).code
      : null;
    return { ...source, country, subdivision, city, zipcode };
  } catch (error) {
    if (!(error instanceof CatalogFailure)) throw error;
    return { ...source, issue };
  }
}

// Count a recognisable network even where its location is bad or entirely
// blank. Otherwise fixing or reordering one line could silently select another.
export function parseGeofeed(
  text: string,
  quotedLines?: Map<number, string>,
): ParsedLine[] {
  if (new TextEncoder().encode(text).length > importMaxBytes)
    throw new CatalogFailure("invalid_request", false, importLimitMessage);
  const rows: ParsedLine[] = [];
  const first = new Map<string, number>();
  let line = 0;
  for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    line++;
    const data = raw.split("#", 1)[0].trim();
    if (!data) continue;
    if (rows.length === importMaxRows)
      throw new CatalogFailure("invalid_request", false, importLimitMessage);
    // Bound work on a single malformed line, even long runs of joiners in a
    // name. Its network can still collide with a well-formed line.
    const fields = data.slice(0, 4096).split(",", 5).map(field);
    const address = fields[0] ?? "";
    // A single IP is a host route in RFC 8805. All other CIDR rules are
    // exactly the registry's, including the check on host bits.
    const cidr = address.includes("/")
      ? address
      : address + (address.includes(":") ? "/128" : "/32");
    let key: string;
    try {
      key = cidrKey(cidr);
    } catch (error) {
      if (!(error instanceof CatalogFailure)) throw error;
      rows.push({
        line,
        cidr: address.slice(0, cidrMaxLength),
        issue: "network",
      });
      continue;
    }
    const previous = first.get(key);
    if (previous !== undefined) {
      const earlier = rows[previous];
      rows[previous] = {
        line: earlier.line,
        cidr: earlier.cidr,
        issue: "duplicate",
      };
      rows.push({ line, cidr, issue: "duplicate" });
      continue;
    }
    first.set(key, rows.length);
    if (data.includes('"')) quotedLines?.set(line, data);
    rows.push(
      data.length > 4096
        ? { line, cidr, issue: "format" }
        : location({ line, cidr }, fields),
    );
  }
  return rows;
}
