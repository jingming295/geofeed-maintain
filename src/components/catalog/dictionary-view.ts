import type { ApiCall } from "@/lib/client/api";
// Types only: the domain module hashes with node:crypto, which stays on the
// server. The apply body's counts are its contract.
import type { DiffCounts } from "@/modules/catalog/domain/dictionary";
import {
  dictionaryApplyFailedMessage,
  dictionaryCheckFailedMessage,
  dictionaryConfirmCountryMessage,
  dictionaryConfirmShareMessage,
  dictionaryForbiddenMessage,
  dictionaryImpactText,
  dictionaryInvalidReleaseMessage,
  dictionaryLostMessage,
  dictionaryNotSeededMessage,
  dictionaryRoutedText,
  dictionaryStaleMessage,
  dictionaryUpdatedMessage,
  dictionaryUpstreamMessage,
  dictionaryUpToDateMessage,
  originBlockedMessage,
  signInMessage,
} from "@/modules/catalog/messages";

/*
 * Epic 10 stories 1 and 2: how `/admin/dictionary` speaks. Pure on purpose (no
 * React, no Next, no "server-only"): the server-rendered header and the client
 * card share it, and the client tests read the page's words straight off the
 * API's answers. Only the server's answer decides what a result line says, and
 * an apply carries back the counts of exactly what the card showed.
 */

/** The page header's input: the newest sync row, or `null` when it could not be read. */
export type DictionaryHeadlineState = {
  version: string | null;
  syncedAt: Date | null;
  syncedBy: string | null;
};

// When the newest sync was applied, in UTC like every time in the
// application: "17 Nov 2026 08:12 UTC".
const syncDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
});
const syncTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** The sentence and its note: which release the dictionary follows, since when, and by whom. */
export function dictionaryHeadline(state: DictionaryHeadlineState | null): {
  title: string;
  note: string;
} {
  if (state === null)
    return {
      title: "The dictionary.",
      note: "Couldn't load which release it follows. Reload to try again.",
    };
  if (state.version === null || state.syncedAt === null)
    return {
      title: "The dictionary has never been synced.",
      note: "It still holds the bundled GeoNames snapshot.",
    };
  const at = state.syncedAt;
  return {
    title: `The dictionary follows iso-codes ${state.version}.`,
    note: `Last synced ${syncDay.format(at)} ${syncTime.format(at)} UTC by ${state.syncedBy}.`,
  };
}

type Entry = { code: string; name: string };
type Rename = { code: string; from: string; to: string };
/**
 * How many prefix, city and zipcode rows use a code, and how many of the
 * prefixes a feed prints (`routed`: route active, in a live record).
 */
type Usage = {
  prefixes: number;
  routed: number;
  cities: number;
  zipcodes: number;
};
/** A code the sync would retire, and the rows that use it. */
export type RetiredEntry = Entry & Usage;
/** A subdivision the sync would restore, and ISO's name when it differs. */
export type RestoredEntry = Entry & { isoName?: string };
/** The live records an apply would give a pending change, and their owners. */
export type Affected = { records: number; owners: number };

/** What a check found, as the card previews it and an apply carries back. */
export type DictionaryPreview = {
  version: string;
  digest: string;
  countriesAdded: Entry[];
  countriesRenamed: Rename[];
  subdivisionsAdded: Entry[];
  countriesRetired: RetiredEntry[];
  countriesRestored: Entry[];
  subdivisionsRetired: RetiredEntry[];
  subdivisionsRestored: RestoredEntry[];
  affected: Affected;
  /** The apply waits for the operator's confirmation. */
  needsConfirmation: boolean;
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const tally = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * A list whose every item has these string fields (and these counts, each a
 * whole number of at least 0, and these optional string fields, each absent or
 * a non-empty string), else null.
 */
function list<T>(
  value: unknown,
  fields: readonly string[],
  counts: readonly string[] = [],
  optional: readonly string[] = [],
): T[] | null {
  if (!Array.isArray(value)) return null;
  for (const item of value)
    if (
      !record(item) ||
      fields.some((field) => !text(item[field])) ||
      counts.some((field) => !tally(item[field])) ||
      optional.some((field) => item[field] !== undefined && !text(item[field]))
    )
      return null;
  return value as T[];
}

const entryFields = ["code", "name"] as const;
const usageFields = ["prefixes", "routed", "cities", "zipcodes"] as const;

/**
 * The check a 200 answer carries, or null when it is not one: the wire is
 * validated whole, never asserted, because the digest it holds is what an
 * apply will be measured against, and the counts the card shows are what an
 * apply carries back.
 */
export function previewFrom(reply: ApiCall): {
  preview: DictionaryPreview;
  upToDate: boolean;
} | null {
  if (reply.status !== 200 || reply.result?.code !== 0) return null;
  const data = reply.result.data;
  const check = record(data) ? data.check : null;
  if (!record(check)) return null;
  const countries = record(check.countries) ? check.countries : {};
  const subdivisions = record(check.subdivisions) ? check.subdivisions : {};
  const affected = record(check.affected) ? check.affected : {};
  const countriesAdded = list<Entry>(countries.added, entryFields);
  const countriesRenamed = list<Rename>(countries.renamed, [
    "code",
    "from",
    "to",
  ]);
  const subdivisionsAdded = list<Entry>(subdivisions.added, entryFields);
  const countriesRetired = list<RetiredEntry>(
    countries.retired,
    entryFields,
    usageFields,
  );
  const countriesRestored = list<Entry>(countries.restored, entryFields);
  const subdivisionsRetired = list<RetiredEntry>(
    subdivisions.retired,
    entryFields,
    usageFields,
  );
  const subdivisionsRestored = list<RestoredEntry>(
    subdivisions.restored,
    entryFields,
    [],
    ["isoName"],
  );
  if (
    !text(check.version) ||
    typeof check.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(check.digest) ||
    typeof check.upToDate !== "boolean" ||
    typeof check.needsConfirmation !== "boolean" ||
    !tally(affected.records) ||
    !tally(affected.owners) ||
    !countriesAdded ||
    !countriesRenamed ||
    !subdivisionsAdded ||
    !countriesRetired ||
    !countriesRestored ||
    !subdivisionsRetired ||
    !subdivisionsRestored
  )
    return null;
  const preview: DictionaryPreview = {
    version: check.version,
    digest: check.digest,
    countriesAdded,
    countriesRenamed,
    subdivisionsAdded,
    countriesRetired,
    countriesRestored,
    subdivisionsRetired,
    subdivisionsRestored,
    affected: { records: affected.records, owners: affected.owners },
    needsConfirmation: check.needsConfirmation,
  };
  const retired = [...countriesRetired, ...subdivisionsRetired];
  const statusChanges =
    retired.length + countriesRestored.length + subdivisionsRestored.length;
  if (
    // "Up to date" and "something to apply" must agree with the lists.
    check.upToDate !== (previewChanges(preview) === 0) ||
    // Routed prefixes are some of the prefixes, never more.
    retired.some((entry) => entry.routed > entry.prefixes) ||
    // Every record has an owner, and only a retirement or a restore bumps one.
    affected.owners > affected.records ||
    (affected.records === 0) !== (affected.owners === 0) ||
    (statusChanges === 0 && affected.records > 0) ||
    // Retiring a country or region always asks; retiring nothing never does.
    (countriesRetired.length > 0 && !check.needsConfirmation) ||
    (check.needsConfirmation && retired.length === 0)
  )
    return null;
  return { preview, upToDate: check.upToDate };
}

/** How many dictionary entries a preview adds, renames, retires or restores. */
export function previewChanges(preview: DictionaryPreview): number {
  return (
    preview.countriesAdded.length +
    preview.countriesRenamed.length +
    preview.subdivisionsAdded.length +
    preview.countriesRetired.length +
    preview.countriesRestored.length +
    preview.subdivisionsRetired.length +
    preview.subdivisionsRestored.length
  );
}

const count = (value: number, one: string, many: string): string =>
  `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;

/**
 * The preview's count line, in the order of its groups and naming only what
 * moves, then what the apply does to the owners' records: "1 country or region
 * renamed · 284 subdivisions added · 80 subdivisions retired · 1 record of 1
 * owner will get a pending change".
 */
export function previewSummary(preview: DictionaryPreview): string {
  const countries = (value: number) =>
    count(value, "country or region", "countries or regions");
  const subdivisions = (value: number) =>
    count(value, "subdivision", "subdivisions");
  return [
    ...(
      [
        [countries, preview.countriesAdded, "added"],
        [countries, preview.countriesRenamed, "renamed"],
        [subdivisions, preview.subdivisionsAdded, "added"],
        [countries, preview.countriesRetired, "retired"],
        [countries, preview.countriesRestored, "restored"],
        [subdivisions, preview.subdivisionsRetired, "retired"],
        [subdivisions, preview.subdivisionsRestored, "restored"],
      ] as const
    )
      .filter(([, entries]) => entries.length > 0)
      .map(([noun, entries, verb]) => `${noun(entries.length)} ${verb}`),
    dictionaryImpactText(preview.affected),
  ].join(" · ");
}

/**
 * What uses a code the sync would retire, naming only the kinds that do, and
 * how many of its prefixes a feed prints: "used by 10 prefixes (9 routed), 1
 * city", "used by 2 zipcodes", or "unused".
 */
export function usageLine(usage: Usage): string {
  const parts = [
    usage.prefixes > 0
      ? `${count(usage.prefixes, "prefix", "prefixes")} ${dictionaryRoutedText(usage.routed)}`
      : "",
    usage.cities > 0 ? count(usage.cities, "city", "cities") : "",
    usage.zipcodes > 0 ? count(usage.zipcodes, "zipcode", "zipcodes") : "",
  ].filter(Boolean);
  return parts.length > 0 ? `used by ${parts.join(", ")}` : "unused";
}

/**
 * The warning line of a preview whose apply needs the operator's confirmation,
 * by its cause, or null when it needs none. Retiring a country or region always
 * asks; otherwise it was more than 5% of the subdivisions.
 */
export function confirmationNote(preview: DictionaryPreview): string | null {
  if (!preview.needsConfirmation) return null;
  return preview.countriesRetired.length > 0
    ? dictionaryConfirmCountryMessage
    : dictionaryConfirmShareMessage;
}

/** What an apply sends: the preview's version, digest and seven counts. */
export type ApplyBody = {
  version: string;
  digest: string;
  counts: DiffCounts;
  confirmed?: true;
};

/**
 * The apply request for a preview: its version and digest, the counts of the
 * groups the card showed, and the confirmation when the check asked for one
 * and the operator ticked it. The server holds the counts to the diff it
 * recomputes, so a card that dropped a group can never apply it.
 */
export function applyBody(
  preview: DictionaryPreview,
  confirmed: boolean,
): ApplyBody {
  return {
    version: preview.version,
    digest: preview.digest,
    counts: {
      countriesAdded: preview.countriesAdded.length,
      countriesRenamed: preview.countriesRenamed.length,
      subdivisionsAdded: preview.subdivisionsAdded.length,
      countriesRetired: preview.countriesRetired.length,
      countriesRestored: preview.countriesRestored.length,
      subdivisionsRetired: preview.subdivisionsRetired.length,
      subdivisionsRestored: preview.subdivisionsRestored.length,
    },
    ...(preview.needsConfirmation && confirmed
      ? { confirmed: true as const }
      : {}),
  };
}

/** The failure copy both requests share: identity refusals and the upstream. */
function refusal(reply: ApiCall): { message: string; refresh: boolean } | null {
  const code = reply.result?.code;
  // This browser's session ended: the refreshed page goes to sign-in.
  if (reply.status === 401) return { message: signInMessage, refresh: true };
  if (reply.status === 403)
    return code === "origin_not_allowed"
      ? { message: originBlockedMessage, refresh: false }
      : // The role is gone: the refreshed page answers 404 like any other
        // non-admin's would.
        { message: dictionaryForbiddenMessage, refresh: true };
  if (code === "upstream_unavailable")
    return { message: dictionaryUpstreamMessage, refresh: false };
  if (code === "invalid_release")
    return { message: dictionaryInvalidReleaseMessage, refresh: false };
  if (code === "not_seeded")
    return { message: dictionaryNotSeededMessage, refresh: false };
  return null;
}

export type CheckOutcome =
  | { kind: "preview"; preview: DictionaryPreview }
  | { kind: "current" }
  | { kind: "failed"; message: string; refresh: boolean };

/**
 * What a check's answer means for the card. `reply` is null when the request
 * itself failed. A check never writes, so a lost or unreadable answer is just a
 * check that did not happen.
 */
export function checkOutcome(reply: ApiCall | null): CheckOutcome {
  if (reply) {
    const found = previewFrom(reply);
    if (found)
      return found.upToDate
        ? { kind: "current" }
        : { kind: "preview", preview: found.preview };
    const refused = refusal(reply);
    if (refused) return { kind: "failed", ...refused };
  }
  return {
    kind: "failed",
    message: dictionaryCheckFailedMessage,
    refresh: false,
  };
}

export type ApplyOutcome = {
  /** The card's one status line. */
  message: string;
  /** The preview no longer describes anything that can be applied. */
  clear: boolean;
  /** Re-read the page: its header, or the sign-in after a 401. */
  refresh: boolean;
};

/**
 * What an apply's answer means for the card. Only a 200 that names the applied
 * version, and how many records it gave a pending change, is a success. A lost
 * or unreadable answer may sit on top of a commit, so it claims neither outcome
 * and asks for a reload; every refusal the server sends wrote nothing.
 */
export function applyOutcome(
  reply: ApiCall | null,
  version: string,
): ApplyOutcome {
  if (!reply || reply.result === null)
    return { message: dictionaryLostMessage, clear: false, refresh: false };
  const code = reply.result.code;
  if (reply.status === 200) {
    const data = reply.result.data;
    const sync = record(data) ? data.sync : null;
    const bumped = record(sync) ? sync.recordsBumped : null;
    return code === 0 &&
      record(sync) &&
      sync.version === version &&
      tally(bumped)
      ? {
          message: dictionaryUpdatedMessage(version, bumped),
          clear: true,
          refresh: true,
        }
      : { message: dictionaryLostMessage, clear: false, refresh: false };
  }
  // The dictionary moved, or already matches: the preview is spent, and the
  // header may name a newer version than this page was rendered with.
  if (code === "up_to_date")
    return { message: dictionaryUpToDateMessage, clear: true, refresh: true };
  if (code === "stale_preview")
    return { message: dictionaryStaleMessage, clear: true, refresh: true };
  if (code === "not_seeded")
    return { message: dictionaryNotSeededMessage, clear: true, refresh: true };
  const refused = refusal(reply);
  if (refused) return { ...refused, clear: false };
  return {
    message: dictionaryApplyFailedMessage,
    clear: false,
    refresh: false,
  };
}
