// Catalog copy shared by server responses and client components. One source
// keeps the ASN and prefix surfaces from drifting after any range or status
// change, and keeps the step-up guidance identical on both.
import { tryAgainIn } from "../shared/retry-after";
import {
  locationTextMaxLength,
  type RetiredMoveResult,
} from "./domain/location";
import type { CatalogFailure, CatalogFailureReason } from "./domain/user-asn";

export const asnRangeMessage = "Enter a whole ASN between 1 and 4294967295.";
// A re-added number whose stored record was soft-deleted is still a 409
// `conflict` — the unique key spans deleted rows, so no second row is possible —
// but the copy names the recoverable record instead of claiming the number is
// simply taken. Restoring it is an administrator action, not this request's.
export const deletedAsnConflictMessage =
  "This ASN was deleted for your account. It cannot be added again, and the deleted record was kept — an administrator can recover it.";
export const locationInvalidMessage =
  "Check the location: the country or region and the subdivision must exist, the subdivision must belong to it, and a city or zipcode must match both.";
// A write that newly chooses a code an ISO 3166 sync retired (epic 10, story
// 3). A prefix keeps a retired code it already has; anything else is refused
// with this sentence instead of the hierarchy one, so a stale tab or a
// hand-made request learns why. Kept to two lines at 390px: the city and
// zipcode forms float it over a gap above their tables.
export const locationRetiredMessage =
  "That country or region or subdivision is retired: ISO 3166 no longer lists it. Reload and choose a current one.";
// The reason the retired refusal carries beside that sentence.
const retiredReason: CatalogFailureReason = "retired_code";

/**
 * The 400 copy of a refused location write. The retired refusal says so in its
 * `reason`, and the page then shows the retired sentence; every other 400 has
 * no reason and gets the hierarchy copy. The reason decides, never the message,
 * so rewording either sentence cannot swap them.
 */
export function locationInvalidCopy(
  result: { reason?: unknown } | null | undefined,
): string {
  return result?.reason === retiredReason
    ? locationRetiredMessage
    : locationInvalidMessage;
}

// An add of a city or zipcode already in the owner's list: the same name or
// code, ignoring case, in the same place (owner's decision, 2026-11-21). The
// API answers 409 with `duplicate_city` or `duplicate_zipcode`, the stored
// spelling of the entry it hit as `existing` (2026-11-22), and one of these
// sentences; the Locations page picks its sentence by that code. Case is
// ignored, so the stored spelling can differ from what was typed, and the
// sentence names it. These two are the sentences without a name: an answer
// that has no usable `existing` (an older server) still reads as before.
export const duplicateCityMessage =
  "That city is already in your list. Nothing changed.";
export const duplicateZipcodeMessage =
  "That zipcode is already in your list. Nothing changed.";

/** The duplicate city sentence, naming the stored entry when it is known. */
export function duplicateCityCopy(existing?: string): string {
  return existing === undefined
    ? duplicateCityMessage
    : `That city is already in your list as “${existing}”. Nothing changed.`;
}

/** The duplicate zipcode sentence, naming the stored entry when it is known. */
export function duplicateZipcodeCopy(existing?: string): string {
  return existing === undefined
    ? duplicateZipcodeMessage
    : `That zipcode is already in your list as “${existing}”. Nothing changed.`;
}

// The stored spelling is only data put into the sentence: a non-empty string
// no longer than an entry can be, or nothing.
function storedSpelling(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= locationTextMaxLength
    ? value
    : undefined;
}

/**
 * The line a refused city or zipcode add shows. A duplicate is told by its
 * code, never by its sentence, and names the stored entry from `existing`; a
 * retired code by its reason (see `locationInvalidCopy`); everything else as
 * any catalog add.
 */
export function locationAddFailureMessage(
  status: number,
  result:
    { code?: unknown; reason?: unknown; existing?: unknown } | null | undefined,
): string {
  if (status === 409) {
    if (result?.code === "duplicate_city")
      return duplicateCityCopy(storedSpelling(result.existing));
    if (result?.code === "duplicate_zipcode")
      return duplicateZipcodeCopy(storedSpelling(result.existing));
  }
  return statusMessage(
    status,
    typeof result?.code === "string" ? result.code : undefined,
    "add",
    locationInvalidCopy(result),
  );
}

export const signInMessage =
  "Your session is no longer valid for this action. Sign in again to continue.";
export const genericMessage = "Something went wrong. Try again in a moment.";
export const goneMessage = "This record is not available for your account.";
// The owner's hard delete has its own copy: "not available" is right for a
// record that may have been deleted, but this action's reader needs to know the
// row is gone rather than merely unreachable, and that the refusal is final.
export const asnDeleteGoneMessage =
  "This ASN record is not available for your account. It may already have been deleted.";
// A blocked record is the one refusal the owner cannot resolve alone, so the copy
// names the remedy instead of repeating the generic conflict sentence.
export const asnDeleteBlockedMessage =
  "This ASN is blocked by an administrator. Ask them to lift the block before deleting it.";
// The hard delete of a city or zipcode. The id comes from the path and the body
// must be empty, so one sentence covers every shape failure.
export const locationDeleteInvalidMessage =
  "Check the request: the id in the path must be a well formed id and the body must be an empty object.";
export const locationDeleteGoneMessage =
  "This entry is not available for your account. It may already have been deleted.";

const usageCount = (count: number, one: string, many: string): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export type LocationUses = {
  prefixes: number;
  zipcodes: number;
  /** How many of `prefixes` sit on a soft-deleted ASN record. */
  unreachable: number;
};

export const locationIsUsed = (uses: LocationUses): boolean =>
  uses.prefixes > 0 || uses.zipcodes > 0;

/**
 * Why an entry cannot be deleted yet, shown as soon as its delete dialog opens.
 * Clearing the references instead would silently change the next publish, so the
 * owner has to change them, and the counts say how much there is to change.
 */
export function locationUseNotice(
  entry: "city" | "zipcode",
  uses: LocationUses,
): string {
  const parts = [
    uses.prefixes > 0 ? usageCount(uses.prefixes, "prefix", "prefixes") : "",
    uses.zipcodes > 0 ? usageCount(uses.zipcodes, "zipcode", "zipcodes") : "",
  ].filter(Boolean);
  const used = `This ${entry} is still used by ${parts.join(" and ")}.`;
  // A prefix under a soft-deleted ASN record holds the entry too, but its owner
  // can neither see nor change it, so "change them first" would be impossible.
  if (uses.unreachable === 0) return `${used} Change or remove them first`;
  const place =
    uses.unreachable === 1
      ? "1 prefix is on a deleted ASN record"
      : `${uses.unreachable.toLocaleString("en-US")} prefixes are on a deleted ASN record`;
  return `${used} ${place} and cannot be changed here, so contact the administrator`;
}

/** The same notice as a refused delete's answer, when the dialog could not know. */
export const locationInUseMessage = (
  entry: "city" | "zipcode",
  uses: LocationUses,
): string => `${locationUseNotice(entry, uses)}; nothing was deleted.`;

/*
 * Replace… on the record page (review finding A13): one save moves every
 * prefix of the record on a retired subdivision to a current one of the same
 * country or region, or to none, with the cities and zipcodes it uses. The
 * result line says what moved, how many of the prefixes are in other records,
 * and which entries were merged; every failure says what happened to the
 * record. Status text, never red.
 */
// The API's 400 for a move it cannot read. The page shows `retiredMoveFailedMessage`.
export const retiredMoveInvalidMessage =
  "Check the request: countryCode and from must name a retired subdivision, and to must be null or another, current subdivision of the same country or region.";
// The `from` an owner saw retired is valid again: a sync restored it since.
export const retiredMoveRestoredMessage =
  "That subdivision is no longer retired. Reload to see the list.";
export const retiredMoveFailedMessage =
  "Couldn't move the prefixes. Nothing changed.";
// No answer, or one the page cannot read: the move may have run.
export const retiredMoveLostMessage =
  "Couldn't tell whether the prefixes moved. Reload to check.";
// A picker whose subdivisions could not be read; reopening the panel reads
// them again.
export const retiredMoveSubdivisionsFailedMessage =
  "Couldn't load the subdivisions of this country or region. Close and reopen Replace… to try again.";
// After the result sentence, when the list could not be read again: the move
// itself stands.
export const listReloadFailedMessage =
  "The list could not be reloaded; reload the page to see it.";

// "A", "A and B", "A, B and C": the owner's lists have no serial comma.
const andList = (parts: string[]): string =>
  parts.length < 2
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/**
 * The result line of one move (owner's copy, 2026-12-09). `target` is the new
 * subdivision as its picker names it ("Kwai Tsing (KI)"), `null` for no
 * subdivision. The first sentence counts the prefixes, then the cities and
 * zipcodes that moved with them; the next says how many of those prefixes are
 * in the owner's other records, which now wait in a draft too; the last names
 * the entries a same-named one in the target took in, three at most. With no
 * city or zipcode it is the first sentence alone.
 */
export function retiredMoveResultMessage(
  result: RetiredMoveResult,
  target: string | null,
): string {
  if (result.moved === 0)
    return "No prefix is on that subdivision any more. Nothing changed.";
  const what = andList(
    [
      usageCount(result.moved, "prefix", "prefixes"),
      result.cities > 0 ? usageCount(result.cities, "city", "cities") : "",
      result.zipcodes > 0
        ? usageCount(result.zipcodes, "zipcode", "zipcodes")
        : "",
    ].filter(Boolean),
  );
  const sentences = [
    target === null
      ? `Removed the subdivision from ${what}.`
      : `Moved ${what} to ${target}.`,
  ];
  if (result.elsewhere > 0) {
    const count = result.elsewhere.toLocaleString("en-US");
    sentences.push(
      result.elsewhere === 1
        ? "1 of the prefixes is in another record, which now has a pending change too."
        : result.elsewhereRecords === 1
          ? `${count} of the prefixes are in another record, which now has a pending change too.`
          : `${count} of the prefixes are in other records, which now have a pending change too.`,
    );
  }
  const merged = result.merged;
  if (merged.length > 0) {
    const names =
      merged.length <= 3
        ? andList(merged)
        : `${merged.slice(0, 3).join(", ")} and ${(merged.length - 3).toLocaleString("en-US")} more`;
    sentences.push(
      merged.length === 1
        ? `${names} was merged into the existing one.`
        : `${names} were merged into the existing ones.`,
    );
  }
  return sentences.join(" ");
}

/**
 * A refused move in words. The status decides, and for a 400 the `reason`:
 * a target retired since the page loaded gets the retired sentence, any other
 * 400 the failure one. A 503 is the API's own refusal, which rolled back; any
 * other 5xx (a proxy's, or a fault outside the handler) may follow a move that
 * ran, so it cannot promise nothing changed.
 */
export function retiredMoveFailureMessage(
  status: number,
  result: { code?: unknown; reason?: unknown } | null | undefined,
): string {
  if (status === 409) return retiredMoveRestoredMessage;
  if (status === 400)
    return result?.reason === retiredReason
      ? locationRetiredMessage
      : retiredMoveFailedMessage;
  if (status === 401 || status === 403 || status === 404)
    return statusMessage(
      status,
      typeof result?.code === "string" ? result.code : undefined,
      "add",
      retiredMoveFailedMessage,
    );
  if (status >= 500 && status !== 503) return retiredMoveLostMessage;
  return retiredMoveFailedMessage;
}

export const originBlockedMessage =
  "This site address is not configured for this action. Contact the administrator.";
export const stepUpMessage =
  "Complete two-step verification, then come back to continue.";
export const unavailableMessage = "Catalog service is unavailable.";

// Saving content is never publishing (FR16). Every surface that writes feed input
// repeats this on success; a registry refresh only when it leaves the record a
// draft. The copy has to be true for a record that was never published too, where
// the link answers 404 rather than an older version.
export const publishRequiredMessage =
  "The public link keeps its last published version — and still answers 404 if nothing was ever published — until you publish.";
export const adminPublishRequiredMessage =
  "The owner's public link keeps its last published version — and still answers 404 if nothing was ever published — until they publish.";

// Copy for the registry refresh (Epic 4). Shared by the API response and the
// prefix page so a 409 and a registry failure cannot be described differently on
// the two sides.
export const syncInvalidMessage = "The refresh request is not valid.";
export const syncInProgressMessage =
  "Another change to this ASN is in progress. Try again in a moment.";
export const syncRegistryUnavailableMessage =
  "The routing registry could not be read. Nothing was changed — try again shortly.";
// A 503 the API cannot attribute to the registry: a database or configuration
// fault, deliberately sanitized. No cause can be named, but the outcome the owner
// needs — nothing moved — still can.
export const syncUnavailableMessage =
  "The refresh could not be completed, so nothing was changed. Try again in a moment.";
// A 200 the page cannot parse: the refresh ran, so the record may well have
// moved. Neither "succeeded" nor "nothing changed" can be claimed — reloading is
// the only honest remedy.
export const syncUnreadableMessage =
  "The refresh ran, but its answer could not be read. Reload the page to see this record as it is now.";

// Starting a publish and a registry refresh are each limited per account (60
// per 15 minutes, AD-14/CAP-7, owner decision 2026-11-21), and so are their
// requests whatever they answer (600, owner decision 2026-11-25). The API
// answers 429 `rate_limited` with `Retry-After` set to the seconds until a
// retry can pass. The API and every page that starts one build the same
// sentence from the code and that header, never from the server's text.

/** Whether a 429 is the account's own limit: only `rate_limited` is. Anything
 * else — a proxy's 429 with no body, an older server's code — is not the
 * account's doing, so the page says the service is busy. */
export const accountLimited = (code: unknown): boolean =>
  code === "rate_limited";

// N is the ceiling of `Retry-After / 60` (`../shared/retry-after.ts`, shared
// with the identity pages). A missing or unusable header (a proxy's 429, an
// HTTP date, garbage) reads as the full window.
const inMinutes = tryAgainIn;

export const publishRateLimitedMessage = (
  retryAfter: string | number | null | undefined,
  limited: boolean,
) =>
  `${limited ? "Too many publishes." : "Publishing is busy right now."} ${inMinutes(retryAfter)}`;

export const syncRateLimitedMessage = (
  retryAfter: string | number | null | undefined,
  limited: boolean,
) =>
  `${limited ? "Too many syncs." : "Syncing is busy right now."} ${inMinutes(retryAfter)}`;

// A zero-active answer waits for its owner (Story 4.3). Both refusals name the
// same remedy — a fresh refresh — because in each case the snapshot no longer
// describes the record, and applying it would be a decision about different data.
export const candidateExpiredMessage =
  "This confirmation expired before it was answered. Refresh from the registry and confirm again.";
export const candidateStaleMessage =
  "This ASN changed after the refresh, so this confirmation is out of date. Refresh from the registry and confirm again.";
// A candidate that is gone rather than refused: another tab confirmed or
// cancelled it, or a newer sync replaced it. The banner is dead either way, so
// the copy must not send the owner looking for a record that is right there.
export const candidateGoneMessage =
  "This confirmation is no longer waiting — it was confirmed, cancelled or replaced by a newer refresh. Refresh from the registry to see what is pending now.";

/*
 * Publish copy (story 8.7; EXPERIENCE Voice — the canonical sentence lives in
 * Component Patterns · Publish button and every failure answer carries it).
 * The four failure codes are four different problems, but every one ends
 * the same way for the operator: the public bytes did not move.
 */
export const publishDeadlineExceededMessage =
  "Publishing did not finish within its 60-second limit. Public content is unchanged.";
export const publishUpstreamUnavailableMessage =
  "The registry could not be reached, so nothing was published. Public content is unchanged. Try again in a moment.";
export const publishGenerationFailedMessage =
  "Publishing failed. Public content is unchanged.";
/**
 * The finish was refused because the record or an account changed while the
 * job ran (`stale`): nothing was wrong with the feed, and publishing again
 * includes the change (owner's wording, 2026-11-25).
 */
export const publishStaleMessage =
  "This record changed while publishing, so nothing was published. Public content is unchanged. Publish again to include the change.";
/** A terminal state without a known failure code: the same honest outcome. */
export const publishStoppedMessage =
  "Publishing stopped. Public content is unchanged.";

// The click-time anchors. A stale anchor is refused before anything is
// written.
export const publishAnchorExpiredMessage =
  "The server time check expired before the click. Try again.";
export const publishClockUnavailableMessage =
  "The server clock is not available yet. Try again in a moment.";

// The submission edges: a refused click and an answer without a job.
export const publishNotAcceptedMessage =
  "The publish request was not accepted. Try again.";
// The API's 503 `storage_low`: the disk that holds the feed files has less free
// space than its floor. Another try does not help until some is freed, so the
// sentence names who to tell instead of asking for one.
export const publishStorageLowMessage =
  "This site is low on storage space, so nothing was published. Public content is unchanged. Contact the administrator.";
export const publishNoJobMessage =
  "The request was accepted, but no job was returned. Reload to check.";

/**
 * The copy for a publish the server did not accept, the same on the Overview
 * and on My ASNs. Chosen by status and code (and, on a 429, by its
 * `Retry-After`), never by the server's text, so a 429 from a proxy in front of
 * the app reads as busy and its 503 as not accepted.
 */
export function publishRefusedMessage(
  status: number,
  retryAfter?: string | null,
  code?: unknown,
): string {
  if (status === 409) return publishAnchorExpiredMessage;
  if (status === 429)
    return publishRateLimitedMessage(retryAfter, accountLimited(code));
  if (status === 503 && code === "storage_low") return publishStorageLowMessage;
  return publishNotAcceptedMessage;
}

/*
 * The polling edges. The deadline stop is a failure the server will record
 * (its read-and-sweep turns the expired job into `deadline_exceeded`), so it
 * carries the canonical sentence. The lost-contact and session-ended cases
 * are indeterminate — the job kept running, the public bytes may or may not
 * have moved — so their copy defers to a reload and never claims the
 * unchanged outcome it cannot promise.
 */
export const publishDeadlineReachedMessage =
  "Publishing reached its 60-second limit. Public content is unchanged. The server records the final result; reload to check.";
export const publishLostContactMessage =
  "Lost contact with the server, so the job's outcome is unknown. Reload to check the published version.";
export const publishSessionEndedMessage =
  "Your session ended while the job was running, so its outcome is unknown. Sign in again and check the published version.";

/*
 * The ISO 3166 dictionary sync (epic 10, story 1), shared by the API answers
 * and `/admin/dictionary`. Every failure says what the operator needs most:
 * nothing changed. A check never writes, so its refusals carry the sentence
 * too; the one answer that cannot promise it is an apply whose reply was lost.
 */
export const dictionaryUpstreamMessage =
  "Couldn't reach iso-codes. Nothing changed.";
export const dictionaryInvalidReleaseMessage =
  "The iso-codes release didn't pass validation. Nothing changed.";
export const dictionaryNotSeededMessage =
  "The dictionary has not been seeded yet. Run npm run locations:seed before syncing. Nothing changed.";
export const dictionaryUpToDateMessage = "Already up to date. Nothing changed.";
export const dictionaryStaleMessage =
  "The dictionary changed since you checked. Check again.";
export const dictionaryInvalidRequestMessage =
  "Check the request: Check takes an empty body, and Apply takes exactly the version and digest Check returned, the seven counts of the lists it showed, and confirmed: true when Check asks for a confirmation.";
export const dictionaryCheckFailedMessage =
  "Couldn't check for updates. Nothing changed.";
export const dictionaryApplyFailedMessage =
  "Couldn't update the dictionary. Nothing changed.";
export const dictionaryLostMessage =
  "Couldn't tell whether the update was applied. Reload to check.";
export const dictionaryForbiddenMessage =
  "Only platform admins can sync the dictionary. Nothing changed.";
/** A check whose diff is empty; the API's message and the page's line. */
export const dictionaryCurrentMessage = "Already up to date.";
/**
 * An applied sync, and how many live records it gave a pending change; no
 * second sentence when it gave none.
 */
export function dictionaryUpdatedMessage(
  version: string,
  recordsBumped: number,
): string {
  const updated = `Dictionary updated to iso-codes ${version}.`;
  if (recordsBumped === 0) return updated;
  const records =
    recordsBumped === 1
      ? "1 record now has"
      : `${recordsBumped.toLocaleString("en-US")} records now have`;
  return `${updated} ${records} a pending change.`;
}
/**
 * The end of a preview's count line: the live records the apply would give a
 * pending change, and how many owners they belong to.
 */
export function dictionaryImpactText(affected: {
  records: number;
  owners: number;
}): string {
  if (affected.records === 0) return "no record will get a pending change";
  return `${usageCount(affected.records, "record", "records")} of ${usageCount(affected.owners, "owner", "owners")} will get a pending change`;
}
/** How many of a code's prefixes a feed prints, after their count: "(9 routed)". */
export const dictionaryRoutedText = (routed: number): string =>
  `(${routed.toLocaleString("en-US")} routed)`;
/** ISO's own name for a subdivision to restore, beside the dictionary's. */
export const dictionaryIsoNameText = (isoName: string): string =>
  `ISO: ${isoName}`;
/*
 * The confirmation a preview asks for before an apply that retires a country
 * or region, or more than 5% of the valid subdivisions (owner's decision,
 * 2026-11-19): one warning line in ink-secondary, by its cause, and the
 * checkbox Apply waits for.
 */
export const dictionaryConfirmCountryMessage =
  "This release retires a country or region, which is rare. Check the list before you apply.";
export const dictionaryConfirmShareMessage =
  "This release retires more than 5% of the subdivisions, which is rare. Check the list before you apply.";
export const dictionaryConfirmLabel = "I've checked the list.";

/** The API returns `code: 0` for success and a string code for failures. */
export function errorCode(
  code: number | string | undefined,
): string | undefined {
  return typeof code === "string" ? code : undefined;
}

/** Copy for a failed catalog request, shared by every client component. */
export function statusMessage(
  status: number,
  code: CatalogFailure["code"] | string | undefined,
  context: "list" | "add",
  invalid: string,
): string {
  if (status === 404) return goneMessage;
  if (status === 400)
    return context === "add"
      ? invalid
      : "This page could not load its data. Go back and reopen it.";
  if (status === 401 || status === 403) {
    if (code === "origin_not_allowed") return originBlockedMessage;
    // A live session that has not completed step-up cannot be fixed by
    // signing in again, so the copy points at the real remediation.
    if (code === "forbidden") return stepUpMessage;
    return signInMessage;
  }
  // A 409 on this surface is a concurrent change to the same record, not a
  // conflict about the submitted value; retrying is the only remedy.
  if (status === 409) return syncInProgressMessage;
  return genericMessage;
}
