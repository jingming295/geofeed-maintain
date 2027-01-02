"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, ArrowUpDown, RefreshCw } from "lucide-react";
import {
  floatLine,
  ledgerCard,
  liveLine,
  loadingLine,
  noteText,
} from "@/components/app/page-header";
import { GeofeedImport } from "@/components/catalog/geofeed-import";
import { retiredHint } from "@/components/app/record-hints";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { Heirs } from "@/components/ui/held-focus";
import {
  cidrKey,
  cidrMaxLength,
  defaultPrefixSort,
  pageSort,
  prefixLimitDefault,
  type PrefixSort,
} from "@/modules/catalog/domain/prefix";
import type { RetiredMoveResult } from "@/modules/catalog/domain/location";
import {
  accountLimited,
  candidateExpiredMessage,
  candidateGoneMessage,
  candidateStaleMessage,
  errorCode,
  genericMessage,
  listReloadFailedMessage,
  locationInvalidCopy,
  publishRequiredMessage,
  retiredMoveFailureMessage,
  retiredMoveLostMessage,
  retiredMoveResultMessage,
  retiredMoveSubdivisionsFailedMessage,
  statusMessage,
  syncInProgressMessage,
  syncInvalidMessage,
  syncRateLimitedMessage,
  syncRegistryUnavailableMessage,
  syncUnavailableMessage,
  syncUnreadableMessage,
} from "@/modules/catalog/messages";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select-field";
import { Spinner } from "@/components/ui/spinner";
import { Name, Words, type Blocks } from "@/components/ui/words";
import {
  Cidr,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  LocationFields,
  call,
  describeLocation,
  editOf,
  emptyLocation,
  listed,
  useSubdivisions,
  type ApiCall,
  type ApiResult,
  type CityView,
  type CountryView,
  type LocationSelection,
  type ZipcodeView,
} from "@/components/catalog/location-fields";
import {
  entriesMissing,
  keptEntries,
  retiredSubdivisionsInUse,
  subdivisionFieldOptions,
  type RetiredSubdivisionInUse,
} from "@/components/catalog/location-view";

export type PrefixView = {
  id: string;
  cidr: string;
  countryCode: string | null;
  subdivisionCode: string | null;
  /** The stored subdivision is one ISO 3166 no longer lists (epic 10, story 3). */
  subdivisionRetired: boolean;
  cityId: string | null;
  zipcodeId: string | null;
  /** False once a refresh found the network gone from the registry. */
  routeActive: boolean;
  /** The registry's last sighting, as the API renders the timestamp. */
  lastSeenAt: string | null;
};

type Page = { prefixes: PrefixView[]; nextAfter: string | null };

// The owner's cities and zipcodes, which the rows' location column names.
type OwnEntries = { cities: CityView[]; zipcodes: ZipcodeView[] };

// A read that came back unusable: the failing call's status and body.
type Unread = { status: number; result: ApiResult | null };

// Each row an object with an id, as everything the table does reads it.
const rowsWithIds = (rows: unknown[]): boolean =>
  rows.every(
    (row) =>
      typeof row === "object" &&
      row !== null &&
      typeof (row as { id?: unknown }).id === "string",
  );

// A page the list can use: rows it can draw and a cursor that is a string or
// the end (`null`). Anything else is a failed read, wherever the page is read.
function readablePage(data: Partial<Page> | undefined): Page | null {
  if (
    !data ||
    !Array.isArray(data.prefixes) ||
    !rowsWithIds(data.prefixes) ||
    !(data.nextAfter === null || typeof data.nextAfter === "string")
  )
    return null;
  return { prefixes: data.prefixes, nextAfter: data.nextAfter };
}

// How one replacement of the list ended. `superseded` is not a failure: a newer
// request owns the list now and reports for itself.
type FirstPage =
  | { outcome: "applied" | "superseded" }
  | { outcome: "failed"; status: number; result: ApiResult | null };

// How long the search waits for typing to pause before asking the server.
const searchDebounceMs = 150;

const invalidMessage = "The request could not be read.";

const refreshNote =
  "Updates route state only: nothing is removed and annotations stay. A network the registry no longer announces turns inactive and leaves the next published feed. If the registry announces nothing, you are asked to confirm first.";

// Status copy comes from the shared catalog module so the ASN and prefix
// surfaces cannot drift apart.
function failureMessage(status: number, result: ApiResult | null): string {
  return statusMessage(status, errorCode(result?.code), "list", invalidMessage);
}

// A rejected location write is never a CIDR problem, so its 400 copy is the
// shared hierarchy message instead, or the retired refusal's own sentence when
// a code ISO 3166 no longer lists was newly chosen (epic 10, story 3).
function locationFailureMessage(status: number, result: ApiResult | null) {
  return statusMessage(
    status,
    errorCode(result?.code),
    "add",
    locationInvalidCopy(result),
  );
}

// What one refresh reports: how many networks the record gained, how many rows
// moved their route state or last-seen time, how many active rows stopped being
// announced, how many were already current, and whether the record is a draft now.
// An answer that does not say the last reads as a draft, so nothing waits unsaid.
type Refreshed = {
  added: number;
  refreshed: number;
  deactivated: number;
  unchanged: number;
  draft: boolean;
};

function refreshed(value: unknown): Refreshed | null {
  if (!value || typeof value !== "object") return null;
  const counts = value as Record<string, unknown>;
  const number = (key: keyof Refreshed) =>
    typeof counts[key] === "number" ? (counts[key] as number) : null;
  const added = number("added");
  const updated = number("refreshed");
  const deactivated = number("deactivated");
  const unchanged = number("unchanged");
  if (
    added === null ||
    updated === null ||
    deactivated === null ||
    unchanged === null
  )
    return null;
  return {
    added,
    refreshed: updated,
    deactivated,
    unchanged,
    draft: counts.draft !== false,
  };
}

// A zero-active answer changes nothing until its owner confirms: the count of rows
// it would deactivate, the record version and answer digest the confirmation has
// to still match, and the instant after which it must be refreshed again.
type CandidateView = {
  id: string;
  affected: number;
  recordRevision: number;
  inputDigest: string;
  expiresAt: string;
};

function candidateView(value: unknown): CandidateView | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.affected !== "number" ||
    typeof raw.recordRevision !== "number" ||
    typeof raw.inputDigest !== "string" ||
    typeof raw.expiresAt !== "string"
  )
    return null;
  return {
    id: raw.id,
    affected: raw.affected,
    recordRevision: raw.recordRevision,
    inputDigest: raw.inputDigest,
    expiresAt: raw.expiresAt,
  };
}

// One sync answers with either the 4.2 counts or a candidate; anything else is an
// unreadable answer and must not be described as either.
type SyncOutcome = { counts: Refreshed } | { candidate: CandidateView };

export function syncOutcome(value: unknown): SyncOutcome | null {
  if (!value || typeof value !== "object") return null;
  const candidate = candidateView((value as { candidate?: unknown }).candidate);
  if (candidate) return { candidate };
  const counts = refreshed(value);
  return counts ? { counts } : null;
}

// The result line of a refresh. It speaks of publishing only when there is
// something to publish.
export function refreshSummary(counts: Refreshed): string {
  const summary = `Registry refresh: ${counts.added} added, ${counts.refreshed} refreshed, ${counts.deactivated} deactivated, ${counts.unchanged} unchanged.`;
  return counts.draft ? `${summary} ${publishRequiredMessage}` : summary;
}

/** Remaining time in the banner, as `m:ss`; zero once the deadline has passed. */
function remainingText(expiresAt: string, now: number): string {
  const at = new Date(expiresAt).getTime();
  if (Number.isNaN(at)) return "unknown";
  const left = Math.max(0, at - now);
  const minutes = Math.floor(left / 60_000);
  const seconds = Math.floor((left % 60_000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

// The registry's last sighting, in UTC so the text does not depend on the
// reader's time zone. A row that was never announced has no instant at all.
function lastSeenText(value: string | null): string {
  if (!value) return "Never";
  const at = new Date(value);
  return Number.isNaN(at.getTime())
    ? "Unknown"
    : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// The refresh has its own refusals: a concurrent change to this record, a
// registry that could not be reached, a record that is gone and a session that
// has to be renewed. A 503 is only the registry when the API says so — anything
// else is an infrastructure fault whose detail the API deliberately does not
// describe, so the copy says the refresh did not run rather than naming a cause
// it cannot know.
export function syncFailureMessage(
  status: number,
  result: ApiResult | null,
  retryAfter?: string | null,
): string {
  if (status === 409) return syncInProgressMessage;
  // The wait comes from `Retry-After` and the words from the code; a proxy's
  // 429 reads as busy, in 15 minutes.
  if (status === 429)
    return syncRateLimitedMessage(retryAfter, accountLimited(result?.code));
  if (status === 503)
    return errorCode(result?.code) === "upstream_unavailable"
      ? syncRegistryUnavailableMessage
      : syncUnavailableMessage;
  if (status === 400) return syncInvalidMessage;
  return statusMessage(status, errorCode(result?.code), "list", invalidMessage);
}

// A move's answer (Replace…, A13): how many prefixes left the code, how many
// cities and zipcodes went with them, how many of the prefixes are in other
// records and in how many, and the entries merged into existing ones. `kept`
// is always 0 now and is not read. Anything else is an answer the page cannot
// read, and so are counts that cannot all be true (ticket 4).
export function retiredMoved(value: unknown): RetiredMoveResult | null {
  if (!value || typeof value !== "object") return null;
  const { moved, cities, zipcodes, elsewhere, elsewhereRecords, merged } =
    value as Record<string, unknown>;
  const count = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (
    !count(moved) ||
    !count(cities) ||
    !count(zipcodes) ||
    !count(elsewhere) ||
    !count(elsewhereRecords) ||
    !Array.isArray(merged) ||
    !merged.every((name) => typeof name === "string" && name.length > 0)
  )
    return null;
  // A move that moved anything moved some of this record's prefixes, so
  // fewer are elsewhere than in all; prefixes elsewhere are in some record,
  // and each such record holds one at least; a move that moved no prefix moved
  // no entry; and only a moved entry can be merged.
  if (
    (elsewhere >= moved && moved + elsewhere > 0) ||
    (elsewhere === 0) !== (elsewhereRecords === 0) ||
    elsewhereRecords > elsewhere ||
    (moved === 0 && (cities > 0 || zipcodes > 0 || merged.length > 0)) ||
    merged.length > cities + zipcodes
  )
    return null;
  return {
    moved,
    cities,
    zipcodes,
    elsewhere,
    elsewhereRecords,
    merged: merged as string[],
  };
}

// The owner's cities and zipcodes, read again when a page of rows may name
// entries the page lacks: Replace… gave the moved ones new ids, here or in
// another tab (ticket 4). A list that cannot be read answers with that call's
// status and body, as a page of rows would.
async function readOwnEntries(
  signal?: AbortSignal,
): Promise<OwnEntries | Unread> {
  try {
    const [cityCall, zipcodeCall] = await Promise.all([
      call("/api/manage/cities", { signal }),
      call("/api/manage/zipcodes", { signal }),
    ]);
    const cities = listed<CityView>(cityCall, "cities");
    if (!cities || !rowsWithIds(cities))
      return { status: cityCall.status, result: cityCall.result };
    const zipcodes = listed<ZipcodeView>(zipcodeCall, "zipcodes");
    if (!zipcodes || !rowsWithIds(zipcodes))
      return { status: zipcodeCall.status, result: zipcodeCall.result };
    return { cities, zipcodes };
  } catch {
    return { status: 0, result: null };
  }
}

/*
 * One retired subdivision in Replace… (review finding A13): where it is, as the
 * list writes it ("Hong Kong · NKT retired"), a picker of the current
 * subdivisions of the same country or region plus "No subdivision", and the
 * Save that moves every prefix of the record on it. The picker opens on the
 * retired code itself, marked, as the prefix editor does, so nothing is chosen
 * until the owner chooses, and Save waits for another value.
 */
function RetiredSubdivisionForm({
  entry,
  countries,
  busy,
  disabled,
  saveButtonRef,
  heir,
  onSave,
  children,
}: {
  entry: RetiredSubdivisionInUse;
  countries: CountryView[] | null;
  /** This form's save is running. */
  busy: boolean;
  /** A write on the page is running, this one's included. */
  disabled: boolean;
  /** Handle to restore keyboard focus onto this form's Save on failure. */
  saveButtonRef?: (el: HTMLButtonElement | null) => void;
  /** Where focus waits once the panel has closed and the list is read again. */
  heir?: Heirs;
  /** `to` is the new code, `null` for none; `target` names it for the result. */
  onSave: (to: string | null, target: string | null) => void;
  /** Beside Save: the panel's Cancel, when this is its only form. */
  children?: Blocks;
}) {
  // A stored code may hold any character but the edge spaces, so the field's
  // id never comes from it.
  const id = `retired-${useId()}`;
  const { subdivisions, loading, failed } = useSubdivisions(entry.countryCode);
  const [value, setValue] = useState(entry.code);
  // Until the list arrives, the field still names the retired code.
  const options = subdivisionFieldOptions(
    subdivisions,
    value,
    loading || failed,
    true,
  );
  const ready = !loading && !failed;
  const unchanged = value === entry.code;
  return (
    <form
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled || !ready || unchanged) return;
        const to = value || null;
        onSave(
          to,
          to === null
            ? null
            : (options.find((option) => option.value === to)?.label ?? to),
        );
      }}
    >
      <Label id={`${id}-label`} htmlFor={id}>
        {describeLocation(
          {
            countryCode: entry.countryCode,
            subdivisionCode: entry.code,
            subdivisionRetired: true,
            cityId: null,
            zipcodeId: null,
          },
          { countries, cities: null, zipcodes: null },
        )}
      </Label>
      <div className="flex flex-wrap items-center gap-3">
        <div className="w-full min-w-0 sm:w-[320px]">
          <SelectField
            id={id}
            aria-labelledby={`${id}-label`}
            value={value}
            onChange={setValue}
            options={options}
            placeholder="No subdivision"
            disabled={disabled || !ready}
          />
        </div>
        <Button
          ref={saveButtonRef}
          type="submit"
          disabled={disabled || !ready || unchanged}
          heir={heir}
        >
          {busy ? <Spinner /> : null}
          {busy ? "Saving…" : "Save"}
        </Button>
        {children}
      </div>
      {failed ? (
        <p className={noteText}>{retiredMoveSubdivisionsFailedMessage}</p>
      ) : null}
    </form>
  );
}

// The two sortable columns. A click on the one in use turns its direction
// round; a click on the other starts it ascending.
type SortColumn = "network" | "location";

function nextSort(current: PrefixSort, column: SortColumn): PrefixSort {
  if (current === column) return `-${column}`;
  return column;
}

// The address keeps the order, and drops it when it is the default, so a
// plain link and a reload open the same list. Every other parameter stays;
// no history entry is added.
function writeSortToAddress(sort: PrefixSort) {
  const url = new URL(window.location.href);
  if (sort === defaultPrefixSort) url.searchParams.delete("sort");
  else url.searchParams.set("sort", sort);
  window.history.replaceState(
    null,
    "",
    `${url.pathname}${url.search}${url.hash}`,
  );
}

function readSortFromAddress(): PrefixSort {
  const values = new URLSearchParams(window.location.search).getAll("sort");
  return pageSort(values.length === 1 ? values[0] : undefined);
}

export function PrefixManager({
  asnId,
  asNumber,
  retired,
  initialSort,
}: {
  asnId: string;
  asNumber: number | undefined;
  /** The order the address asked for, as the server read it. */
  initialSort: PrefixSort;
  /**
   * The record's prefixes on a code ISO 3166 no longer lists (epic 10, story
   * 3), as the server counted them for the page. A save's `router.refresh()`
   * brings the new count with the sentence.
   */
  retired: number;
}) {
  const router = useRouter();
  const retiredLine = retiredHint(retired);
  const savingLocation = useRef(false);
  const refreshing = useRef(false);
  const candidateWorking = useRef(false);
  const [prefixes, setPrefixes] = useState<PrefixView[] | null>(null);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const term = search.trim();
  // The text the list should end up answering, and the text the rows on screen
  // did answer: until a search lands they differ, and a "Load more" still has to
  // continue the list its cursor came from.
  const wantedTerm = useRef("");
  const shownTerm = useRef("");
  // The same pair for the order: the header shows the wanted one at once, and
  // "Load more" and the deep-link chase continue the order of the rows shown.
  const [sort, setSort] = useState<PrefixSort>(initialSort);
  const wantedSort = useRef<PrefixSort>(initialSort);
  const shownSort = useRef<PrefixSort>(initialSort);
  // Every replacement of the list takes a number and only the newest may commit,
  // so a slow answer can never overwrite a later one. Committing takes a number
  // too: a page still in flight was extending the rows that just went away.
  const listRequest = useRef(0);
  const listPending = useRef(false);
  const listArea = useRef<HTMLDivElement | null>(null);
  const [message, setMessage] = useState("Loading prefixes…");
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  // A failed refresh and a completed one must not read the same: the flag marks
  // the message as a failure and keeps an explicit retry beside it, so the page
  // never looks like it finished while the record is untouched.
  const [syncFailed, setSyncFailed] = useState(false);
  const api = `/api/manage/asns/${asnId}/prefixes`;
  const syncApi = `/api/manage/asns/${asnId}/prefix-sync`;
  const candidateApi = `${syncApi}/candidates`;

  // The location editor needs the same dictionaries the location page offers.
  // A failed load leaves the prefix list fully usable and only disables editing.
  const [countries, setCountries] = useState<CountryView[] | null>(null);
  const [cities, setCities] = useState<CityView[] | null>(null);
  const [zipcodes, setZipcodes] = useState<ZipcodeView[] | null>(null);
  // The same two lists, as the rows on screen are drawn with them (null until
  // both are read), and whether a Replace… since may have moved entries they
  // name (ticket 4). Every read of the list checks both before its rows go on
  // screen: a row is never drawn without its city's or zipcode's name.
  const named = useRef<OwnEntries | null>(null);
  const namesStale = useRef(false);
  // The table waits for these: its location column reads them, and a table drawn
  // first would re-flow every column when the names arrive.
  const [dictionariesRead, setDictionariesRead] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    network: string;
  } | null>(null);
  const [draft, setDraft] = useState<LocationSelection>(emptyLocation);
  const [locationBusyId, setLocationBusyId] = useState<string | null>(null);
  const [locationMessage, setLocationMessage] = useState("");

  // Replace… (review finding A13): the panel under the retired line, the code
  // whose move is running (`HK-NKT`), and the line that reports the last move.
  // The line sits outside the panel and the retired line, so it stays when a
  // move takes the count to zero and both go.
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceBusy, setReplaceBusy] = useState<string | null>(null);
  const [replaceMessage, setReplaceMessage] = useState("");
  const replaceToggle = useRef<HTMLButtonElement | null>(null);
  const replaceStatus = useRef<HTMLParagraphElement | null>(null);
  const replaceSaveButtons = useRef<Map<string, HTMLButtonElement>>(new Map());
  // Set by a move; the next render without it running places focus on Save
  // (on failure, while still mounted) or back on Replace… / the result line.
  const refocusAfterMove = useRef<
    { kind: "after_success" } | { kind: "retry"; key: string } | null
  >(null);
  // Refresh from registry gets the focus of the buttons that go before or after
  // it does its work, and a row's Edit that of the row's other buttons; the last
  // Load more gives it to the row that came first with it.
  const refreshButton = useRef<HTMLButtonElement | null>(null);
  const cameWithMore = useRef<string | undefined>(undefined);
  const replacePanelId = useId();
  const refreshNoteId = useId();
  // A move completes and re-enables controls (or closes the panel on success):
  // focus returns to Save on retry, Replace… while marked rows remain, or
  // the result line when the toggle is gone.
  useEffect(() => {
    if (replaceBusy !== null || !refocusAfterMove.current) return;
    const target = refocusAfterMove.current;
    refocusAfterMove.current = null;
    if (target.kind === "retry") {
      const button = replaceSaveButtons.current.get(target.key);
      if (button && !button.disabled) {
        button.focus();
        return;
      }
    }
    (replaceToggle.current ?? replaceStatus.current)?.focus();
  }, [replaceBusy]);

  // The zero-active candidate: loaded on mount, replaced by every sync, and gone
  // once confirmed, cancelled or refused as stale. `now` ticks so the deadline is
  // visible, and so an expired banner stops offering a confirmation the API would
  // refuse anyway.
  const [candidate, setCandidate] = useState<CandidateView | null>(null);
  const initialCandidateRead = useRef<AbortController | null>(null);
  const [candidateBusy, setCandidateBusy] = useState(false);
  const [candidateMessage, setCandidateMessage] = useState("");
  const [now, setNow] = useState(() => Date.now());

  // Story 8.5: `?prefix=<cidr>` is the inspector card's Edit location target.
  // The parameter is consumed on mount (read once, then stripped from the
  // address), and the matching row — once the list reaches it — is scrolled
  // into view and marked with a temporary ring.
  const [locate, setLocate] = useState<string | null>(null);
  const locatedRow = useRef<HTMLTableRowElement | null>(null);

  // Set on mount, cleared on unmount, and checked after every await of the
  // reads and writes that outlive a render (the list's reads, the deep-link
  // chase, Replace…): leaving the page stops them instead of reading on into a
  // component nobody sees. A layout effect, so it is cleared as the page leaves
  // the document: React may hold a passive cleanup back until the page turn has
  // ended, and an answer arriving during the turn would still read on.
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const fetchPage = useCallback(
    async (
      searchTerm: string,
      order: PrefixSort,
      after?: string,
      signal?: AbortSignal,
    ) => {
      const { status, result } = await call(
        `${api}?limit=${prefixLimitDefault}${searchTerm ? `&q=${encodeURIComponent(searchTerm)}` : ""}${order === defaultPrefixSort ? "" : `&sort=${order}`}${after ? `&after=${encodeURIComponent(after)}` : ""}`,
        { signal },
      );
      const data =
        status === 200 && result?.code === 0
          ? (result.data as Partial<Page> | undefined)
          : undefined;
      return { status, result, data };
    },
    [api],
  );

  const applyPage = useCallback(
    (page: Page, searchTerm: string, order: PrefixSort) => {
      // A new order replaces loaded pages with the first one, like a search.
      const reordered =
        order !== shownSort.current || order !== defaultPrefixSort;
      shownTerm.current = searchTerm;
      shownSort.current = order;
      // Fewer rows can shorten a scrolled page, and the browser would then pull the
      // scroll position, and the toolbar with it, back up. While searching or
      // sorting, the list area reaches at least to the bottom of the viewport so
      // nothing moves.
      const area = listArea.current;
      if (area)
        area.style.minHeight =
          (searchTerm || reordered) && window.scrollY > 0
            ? `${Math.max(0, window.innerHeight - area.getBoundingClientRect().top)}px`
            : "";
      setPrefixes(page.prefixes);
      setNextAfter(page.nextAfter);
      setMessage(
        page.prefixes.length > 0
          ? ""
          : searchTerm
            ? `No prefixes match “${searchTerm}”.`
            : "No prefixes yet. Use Refresh from registry to read this record’s networks.",
      );
    },
    [],
  );

  // Whether a page's rows can be drawn with the lists on screen. The owner's
  // entries are read again when a Replace… may have moved some, or when the
  // rows name one the lists lack (another tab moved it); otherwise nothing is
  // asked. Lists not read yet guard nothing: the table waits for them.
  const namesFor = useCallback(
    async (
      rows: readonly PrefixView[],
      signal?: AbortSignal,
    ): Promise<{ known: true } | { fresh: OwnEntries } | Unread> => {
      const lists = named.current;
      if (!lists || (!namesStale.current && !entriesMissing(rows, lists)))
        return { known: true };
      const fresh = await readOwnEntries(signal);
      return "status" in fresh ? fresh : { fresh };
    },
    [],
  );

  // The lists the rows are drawn with, set in the same tick as the rows so
  // both land in one render. A first page replaces every row, so its lists
  // are all the page needs, and nothing on screen is stale any more.
  const install = useCallback((lists: OwnEntries, replacing: boolean) => {
    named.current = lists;
    setCities(lists.cities);
    setZipcodes(lists.zipcodes);
    if (replacing) namesStale.current = false;
  }, []);

  const readFirstPage = useCallback(
    async (searchTerm: string, signal?: AbortSignal): Promise<FirstPage> => {
      listRequest.current += 1;
      const request = listRequest.current;
      listPending.current = true;
      // A newer request owns the list now, or the page is gone.
      const superseded = () =>
        request !== listRequest.current || !alive.current;
      // The order is taken now: a newer one asked for meanwhile starts its own
      // request, which supersedes this one.
      const order = wantedSort.current;
      let answer: Awaited<ReturnType<typeof fetchPage>>;
      try {
        answer = await fetchPage(searchTerm, order, undefined, signal);
      } catch {
        if (superseded()) return { outcome: "superseded" };
        listPending.current = false;
        return { outcome: "failed", status: 0, result: null };
      }
      if (superseded()) return { outcome: "superseded" };
      const { status, result, data } = answer;
      const page = readablePage(data);
      if (!page) {
        listPending.current = false;
        return { outcome: "failed", status, result };
      }
      // The rows go on screen with the names of their cities and zipcodes,
      // or not at all.
      const names = await namesFor(page.prefixes, signal);
      if (superseded()) return { outcome: "superseded" };
      listPending.current = false;
      if ("status" in names) return { outcome: "failed", ...names };
      listRequest.current += 1;
      applyPage(page, searchTerm, order);
      if ("fresh" in names) install(names.fresh, true);
      return { outcome: "applied" };
    },
    [fetchPage, applyPage, namesFor, install],
  );

  // A failed read keeps whatever rows are on screen; only a list that never
  // loaded falls back to empty, so the page does not wait forever.
  const reportFirstPage = useCallback((first: FirstPage) => {
    if (first.outcome !== "failed") return;
    setPrefixes((current) => current ?? []);
    setMessage(
      first.status === 200
        ? genericMessage
        : failureMessage(first.status, first.result),
    );
  }, []);

  useEffect(() => {
    // The address is the order's source of truth: back and forward may restore
    // a page the router kept with the order it was first served with.
    const order = readSortFromAddress();
    if (order !== wantedSort.current) {
      wantedSort.current = order;
      setSort(order);
    }
    // Every state write in the read happens after its first await.
    void readFirstPage("").then(reportFirstPage);
    return () => {
      listRequest.current += 1;
    };
  }, [readFirstPage, reportFirstPage]);

  // The moment the text changes, whatever is in flight is already out of date,
  // so it is dropped now rather than when the new request starts. The rows stay
  // on screen until the answer replaces them. Only trimmed changes count: padding
  // the text with spaces searches for the same thing.
  useEffect(() => {
    if (term === wantedTerm.current) return;
    wantedTerm.current = term;
    listRequest.current += 1;
    const timer = setTimeout(
      () => void readFirstPage(term).then(reportFirstPage),
      searchDebounceMs,
    );
    return () => clearTimeout(timer);
  }, [term, readFirstPage, reportFirstPage]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      call("/api/locations/countries"),
      call("/api/manage/cities"),
      call("/api/manage/zipcodes"),
    ])
      .then(([countryCall, cityCall, zipcodeCall]) => {
        if (!active) return;
        const countryRows = listed<CountryView>(countryCall, "countries");
        const cityRows = listed<CityView>(cityCall, "cities");
        const zipcodeRows = listed<ZipcodeView>(zipcodeCall, "zipcodes");
        setCountries(countryRows);
        setCities(cityRows);
        setZipcodes(zipcodeRows);
        named.current =
          cityRows && zipcodeRows
            ? { cities: cityRows, zipcodes: zipcodeRows }
            : null;
        if (countryRows === null || cityRows === null || zipcodeRows === null)
          setLocationMessage(
            "Your location choices could not be loaded. Reload the page before annotating a prefix.",
          );
      })
      .catch(() => {
        if (active)
          setLocationMessage(
            "Your location choices could not be loaded. Reload the page before annotating a prefix.",
          );
      })
      .finally(() => {
        if (active) setDictionariesRead(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // A candidate outlives the tab that created it: an owner who reloads the page
  // still has to see what is waiting for a decision. A failed load leaves the page
  // usable and only means no banner is shown; a sync reports its own candidate.
  useEffect(() => {
    const read = new AbortController();
    initialCandidateRead.current = read;
    void call(candidateApi, { signal: read.signal })
      .then(({ status, result }) => {
        if (read.signal.aborted || status !== 200 || result?.code !== 0) return;
        const found = candidateView(
          (result.data as { candidate?: unknown } | undefined)?.candidate,
        );
        setCandidate(found);
        if (found) setNow(Date.now());
      })
      .catch(() => {});
    return () => {
      read.abort();
    };
  }, [candidateApi]);

  useEffect(() => {
    if (!candidate) return;
    // Only the interval touches state: a synchronous set here would be a cascading
    // render, and the current instant is already set wherever a candidate arrives.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [candidate]);

  // One-shot read of the Edit location parameter; `replaceState` keeps the
  // address clean so a reload or a shared link does not re-trigger the jump.
  // Reading, setting state and stripping happen in the same tick: a deferred
  // setLocate would be cancelled by Strict Mode's double mount (the first
  // mount already stripped the address, the second would read nothing).
  useEffect(() => {
    const cidr = new URLSearchParams(window.location.search).get("prefix");
    if (!cidr) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot
       external-input consumption; deferring it breaks under Strict Mode. */
    setLocate(cidr);
    // Only the jump's own parameter goes: the order stays in the address.
    const url = new URL(window.location.href);
    url.searchParams.delete("prefix");
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);

  /*
   * A record can hold far more prefixes than the first page lists, and the
   * keyset order is the database's network order, so the target may sit pages
   * deep. Until it appears (or the record ends), the remaining pages are
   * fetched quietly — no status copy changes, the rows simply grow the way
   * "Load more" would grow them. The page cap is a runaway guard, not a
   * limit the interface promises.
   *
   * The chase runs under a ref, not an effect lifetime: every page commits
   * its rows and its cursor (so any restart or a concurrent "Load more"
   * continues from real state, never a stale one), and those commits re-run
   * this trigger effect — which must see the chase busy and leave it alone
   * instead of killing and restarting it from the same cursor forever.
   */
  const chasing = useRef(false);
  // The page cap lives in a ref, not the loop: every effect restart resumes
  // from a committed cursor, so only a count that survives restarts bounds
  // the whole chase — a restart can no longer reset its own budget.
  const chasePages = useRef(0);
  useEffect(() => {
    if (locate === null || prefixes === null) return;
    if (chasing.current) return;
    // Found rows go to the highlight effect below.
    if (prefixes.some((row) => row.cidr === locate)) return;
    // An exhausted record never held the target: the deep link pointed at a
    // row this record no longer has, and that is worth saying — the marker
    // is dropped so nothing chases or highlights it again.
    if (nextAfter === null) {
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- the
         record is fully read and the target is absent; deferring it would
         re-run this trigger against the same committed state. */
      setMessage(`The prefix ${locate} is no longer in this record.`);
      setLocate(null);
      return;
    }
    chasing.current = true;
    const target = locate;
    let after: string | null = nextAfter;
    const request = listRequest.current;
    void (async () => {
      try {
        while (after !== null) {
          if (chasePages.current >= 200) {
            // The runaway guard: the marker is dropped permanently (the
            // parameter was consumed on mount), not retried on restart.
            setLocate(null);
            return;
          }
          chasePages.current += 1;
          if (!alive.current) return; // Page left: stop chasing quietly.
          const { data } = await fetchPage("", shownSort.current, after);
          if (!alive.current) return;
          // A search or a reload replaced the list under the chase. The trigger
          // effect already ran and returned while this chase held it, so nothing
          // would restart the jump: the marker is dropped.
          if (request !== listRequest.current) {
            setLocate(null);
            return;
          }
          const page = readablePage(data);
          if (!page) return; // Unreadable page: stop quietly, cursor stays committed.
          // The rows' names, as every read of the list brings them; names
          // that cannot be read stop the chase quietly too.
          const names = await namesFor(page.prefixes);
          if (!alive.current) return;
          if (request !== listRequest.current) {
            setLocate(null);
            return;
          }
          if ("status" in names) return;
          const rows = page.prefixes;
          // Keyset pages are disjoint by construction; the filter keeps a
          // repeated cursor from ever rendering a row twice.
          setPrefixes((current) => {
            const have = new Set((current ?? []).map((row) => row.id));
            return [
              ...(current ?? []),
              ...rows.filter((row) => !have.has(row.id)),
            ];
          });
          // The rows on screen keep the entries they name.
          if ("fresh" in names)
            install(keptEntries(names.fresh, named.current), false);
          // The cursor advances in state with every page.
          setNextAfter(page.nextAfter);
          if (rows.some((row) => row.cidr === target)) return;
          after = page.nextAfter;
          if (after === null) {
            // The record ended without the target: the row is gone, not
            // merely unfetched — say so instead of ending silent.
            setMessage(`The prefix ${target} is no longer in this record.`);
            setLocate(null);
            return;
          }
        }
      } finally {
        chasing.current = false;
      }
    })();
  }, [locate, prefixes, nextAfter, fetchPage, namesFor, install]);

  /*
   * Once the target row is rendered it is scrolled into view and focused; the
   * ring below carries the mark for ~2.4s, so the highlight survives the
   * scroll and then leaves the table as it was.
   */
  useEffect(() => {
    if (locate === null || prefixes === null) return;
    if (!prefixes.some((row) => row.cidr === locate)) return;
    locatedRow.current?.scrollIntoView({ block: "center" });
    locatedRow.current?.focus({ preventScroll: true });
    const timer = setTimeout(() => setLocate(null), 2400);
    return () => clearTimeout(timer);
  }, [locate, prefixes]);

  async function loadMore() {
    if (
      loadingMore ||
      refreshing.current ||
      syncing ||
      candidateWorking.current ||
      candidateBusy ||
      savingLocation.current ||
      !nextAfter
    )
      return;
    const request = listRequest.current;
    // A search replaced the rows this page was extending, or the page is gone.
    const superseded = () => request !== listRequest.current || !alive.current;
    // A failed page leaves the cursor untouched; the only way forward is
    // reloading from the first page, so the message says so.
    const unreadable = ({ status, result }: Unread) =>
      setMessage(
        status === 200
          ? "That page could not be read. Reload the page to continue."
          : failureMessage(status, result),
      );
    setLoadingMore(true);
    setMessage("Loading more prefixes…");
    try {
      const { status, result, data } = await fetchPage(
        shownTerm.current,
        shownSort.current,
        nextAfter,
      );
      if (superseded()) return;
      const page = readablePage(data);
      if (!page) {
        unreadable({ status, result });
        return;
      }
      // The rows' names: when they cannot be read, the page is reported as
      // unreadable, and the rows on screen stay as they are.
      const names = await namesFor(page.prefixes);
      if (superseded()) return;
      if ("status" in names) {
        unreadable(names);
        return;
      }
      // Keyset pages are disjoint by construction; a repeat would indicate a
      // broken cursor, so it is filtered instead of rendered twice.
      const seen = new Set(prefixes?.map((row) => row.id) ?? []);
      const more = page.prefixes.filter((row) => !seen.has(row.id));
      cameWithMore.current = (more[0] ?? prefixes?.at(-1))?.id;
      setPrefixes((current) => [...(current ?? []), ...more]);
      // The rows already on screen keep the entries they name.
      if ("fresh" in names)
        install(keptEntries(names.fresh, named.current), false);
      setNextAfter(page.nextAfter);
      setMessage("");
      router.refresh();
    } catch {
      if (!superseded()) setMessage(genericMessage);
    } finally {
      setLoadingMore(false);
    }
  }

  // A header click reorders the whole record, not the rows on screen: the list
  // is read again from the first page in the new order. Like a search, the rows
  // stay until the answer replaces them, whatever is in flight is dropped now,
  // and a deep link's jump ends. The address keeps the order.
  function sortBy(column: SortColumn) {
    if (replaceBusy !== null) return;
    const order = nextSort(sort, column);
    wantedSort.current = order;
    setSort(order);
    setLocate(null);
    writeSortToAddress(order);
    listRequest.current += 1;
    void readFirstPage(wantedTerm.current).then(reportFirstPage);
  }

  // The header of a sortable column: a button that says its column's name,
  // with the direction drawn beside it; `aria-sort` on the cell says it.
  function sortHeader(column: SortColumn, label: string) {
    const active = sort === column || sort === `-${column}`;
    const Arrow = !active ? ArrowUpDown : sort === column ? ArrowUp : ArrowDown;
    return (
      <Button
        variant="bare"
        disabled={replaceBusy !== null}
        onClick={() => sortBy(column)}
        className="-mx-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 outline-none transition-[box-shadow,color] duration-150 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
      >
        {label}
        <Arrow
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            active ? "text-muted-foreground" : "text-ink-tertiary",
          )}
        />
      </Button>
    );
  }
  const ariaSort = (column: SortColumn) =>
    sort === column
      ? ("ascending" as const)
      : sort === `-${column}`
        ? ("descending" as const)
        : undefined;

  // One explicit refresh of this record's route state from the routing registry.
  // It never publishes, never removes a network and never touches an annotation:
  // a network the registry no longer announces is marked inactive and keeps
  // everything else, so the page reports what changed and, when that leaves the
  // record a draft, points at the publish step. A zero-active answer changes
  // nothing at all and leaves a candidate for the owner to confirm below.
  async function refresh() {
    if (
      refreshing.current ||
      syncing ||
      loadingMore ||
      candidateWorking.current ||
      candidateBusy ||
      savingLocation.current
    )
      return;
    refreshing.current = true;
    setSyncing(true);
    setSyncFailed(false);
    setSyncMessage("Reading the routing registry…");
    try {
      // The write's outcome and the reload that follows it are two separate
      // facts. A committed refresh must never be reported as a failed one just
      // because the list could not be re-read afterwards.
      let answer: ApiCall;
      try {
        answer = await call(syncApi, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
      } catch {
        // No answer at all: the request never reached a write.
        setSyncFailed(true);
        setSyncMessage(genericMessage);
        return;
      }
      const { status, result, retryAfter } = answer;
      const accepted = status === 200 && result?.code === 0;
      const outcome = accepted
        ? syncOutcome((result?.data as { sync?: unknown } | undefined)?.sync)
        : null;
      if (!outcome && accepted) {
        // A 200 this page cannot read. The refresh ran, so "nothing changed" would
        // be a guess; the reload is what the owner has to do.
        setSyncMessage(syncUnreadableMessage);
        return;
      }
      if (status === 429) {
        // Over the account's sync limit, or a proxy's: a plain status line,
        // never red, and no Try again — the limit holds until its window ends,
        // which the sentence names.
        setSyncMessage(syncFailureMessage(status, result, retryAfter));
        return;
      }
      if (!outcome) {
        // Nothing was written, so the message names the category and the retry is
        // the same action that just failed.
        setSyncFailed(true);
        setSyncMessage(syncFailureMessage(status, result));
        return;
      }
      if ("candidate" in outcome) {
        // Nothing is announced. Every row is exactly as it was, so the list is not
        // reloaded; the banner is what the owner acts on.
        setCandidate(outcome.candidate);
        setNow(Date.now());
        setCandidateMessage("");
        setSyncMessage(
          `The registry announces nothing for this ASN, so no prefix was changed. Confirm below if these ${outcome.candidate.affected} prefixes should be marked inactive — their annotations stay either way.`,
        );
        return;
      }
      // A non-empty answer supersedes any candidate the record was holding.
      setCandidate(null);
      setCandidateMessage("");
      const summary = refreshSummary(outcome.counts);
      setSyncMessage(summary);
      router.refresh();
      // Added networks belong wherever the database's network order puts them, so
      // the list is reloaded from the first page instead of being patched locally.
      // A reload that fails is its own problem: the refresh above already
      // committed, so the summary stays and only the reload is reported.
      const first = await readFirstPage(wantedTerm.current);
      reportFirstPage(first);
      if (first.outcome !== "failed") return;
      setSyncMessage(
        `${summary} The list could not be reloaded; reload the page to see it.`,
      );
    } catch {
      // The answer was already understood by this point, so nothing here can
      // honestly claim the record was untouched.
      setSyncMessage(syncUnreadableMessage);
    } finally {
      refreshing.current = false;
      setSyncing(false);
    }
  }

  // Confirming a zero-active candidate deactivates exactly the rows it
  // snapshotted at sync time. The API refuses an expired or stale one instead of
  // applying it, so the banner says which and asks for a fresh refresh.
  async function confirmCandidate() {
    // A "Load more" in flight would append pre-confirm rows after the page is
    // reset to page one, and a concurrent location write shares this record.
    if (
      !candidate ||
      candidateWorking.current ||
      candidateBusy ||
      refreshing.current ||
      syncing ||
      loadingMore ||
      savingLocation.current
    )
      return;
    candidateWorking.current = true;
    setCandidateBusy(true);
    setCandidateMessage("Deactivating the listed prefixes…");
    try {
      const { status, result } = await call(
        `${candidateApi}/${candidate.id}/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            recordRevision: candidate.recordRevision,
            inputDigest: candidate.inputDigest,
          }),
        },
      );
      const confirmed = (
        result?.data as { confirmed?: { deactivated?: unknown } } | undefined
      )?.confirmed;
      if (
        status === 200 &&
        result?.code === 0 &&
        confirmed &&
        typeof confirmed.deactivated === "number"
      ) {
        setCandidate(null);
        // The rows moved, so a stale "nothing changed" line must not survive.
        setSyncFailed(false);
        const done = `${confirmed.deactivated} prefix(es) marked inactive with their annotations kept. ${publishRequiredMessage}`;
        setCandidateMessage(done);
        router.refresh();
        // The rows changed state, so the list is reloaded from page one rather
        // than patched; an in-flight "Load more" was excluded above, so this
        // replacement cannot be interleaved with older rows.
        const first = await readFirstPage(wantedTerm.current);
        reportFirstPage(first);
        if (first.outcome === "failed")
          setCandidateMessage(
            `${done} The list could not be reloaded; reload the page to see it.`,
          );
        return;
      }
      if (status === 409) {
        // Only an expired or stale candidate is a dead end: its snapshot no
        // longer describes the record, so it is dropped and the owner refreshes
        // again. Any other 409 is a transient conflict (another change to this
        // record) — the candidate is still valid, so the banner stays and the
        // shared copy asks for a retry.
        const code = errorCode(result?.code);
        if (code === "candidate_expired" || code === "stale_candidate") {
          setCandidate(null);
          setCandidateMessage(
            code === "candidate_expired"
              ? candidateExpiredMessage
              : candidateStaleMessage,
          );
          return;
        }
        setCandidateMessage(
          statusMessage(status, code, "list", invalidMessage),
        );
        return;
      }
      if (status === 404) {
        // Another tab confirmed or cancelled it, or a newer sync replaced it:
        // the banner is dead, and the confirm would answer 404 forever.
        setCandidate(null);
        setCandidateMessage(candidateGoneMessage);
        return;
      }
      setCandidateMessage(
        statusMessage(status, errorCode(result?.code), "list", invalidMessage),
      );
    } catch {
      setCandidateMessage(genericMessage);
    } finally {
      candidateWorking.current = false;
      setCandidateBusy(false);
    }
  }

  async function cancelCandidate() {
    if (
      !candidate ||
      candidateWorking.current ||
      candidateBusy ||
      refreshing.current ||
      syncing ||
      loadingMore ||
      savingLocation.current
    )
      return;
    candidateWorking.current = true;
    setCandidateBusy(true);
    setCandidateMessage("Cancelling the confirmation…");
    try {
      const { status, result } = await call(
        `${candidateApi}/${candidate.id}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      if (status === 200 && result?.code === 0) {
        setCandidate(null);
        setSyncFailed(false);
        setCandidateMessage(
          "Confirmation cancelled. Every prefix keeps its route state and its annotation.",
        );
        return;
      }
      if (status === 404) {
        // Already decided elsewhere (or replaced): nothing to cancel, so the
        // banner must not keep offering a button that can only 404.
        setCandidate(null);
        setCandidateMessage(candidateGoneMessage);
        return;
      }
      setCandidateMessage(
        statusMessage(status, errorCode(result?.code), "list", invalidMessage),
      );
    } catch {
      setCandidateMessage(genericMessage);
    } finally {
      candidateWorking.current = false;
      setCandidateBusy(false);
    }
  }

  function edit(prefix: PrefixView) {
    if (
      savingLocation.current ||
      loadingMore ||
      refreshing.current ||
      syncing ||
      candidateWorking.current ||
      candidateBusy
    )
      return;
    // One location form at a time: Replace… folds away and clears its status.
    setReplaceOpen(false);
    setReplaceMessage("");
    setEditing({ id: prefix.id, network: cidrKey(prefix.cidr) });
    setDraft({
      countryCode: prefix.countryCode ?? "",
      subdivisionCode: prefix.subdivisionCode ?? "",
      cityId: prefix.cityId ?? "",
      zipcodeId: prefix.zipcodeId ?? "",
    });
    setLocationMessage("");
  }

  // One whole-location PUT for both save and clear: the body is the complete
  // desired location, so `{}` is the clear operation.
  async function writeLocation(
    prefix: PrefixView,
    body: Record<string, string>,
  ) {
    if (
      savingLocation.current ||
      refreshing.current ||
      syncing ||
      loadingMore ||
      candidateWorking.current ||
      candidateBusy
    )
      return;
    savingLocation.current = true;
    setReplaceOpen(false);
    setReplaceMessage("");
    setLocationBusyId(prefix.id);
    setLocationMessage("Saving the location…");
    try {
      const { status, result } = await call(`${api}/${prefix.id}/location`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const saved = (result?.data as { prefix?: PrefixView } | undefined)
        ?.prefix;
      if (
        status === 200 &&
        result?.code === 0 &&
        saved &&
        typeof saved.id === "string"
      ) {
        // Only the four location fields can change, so the row is replaced in
        // place and the current page position is kept.
        setSyncFailed(false);
        setPrefixes((current) =>
          current
            ? current.map((row) =>
                row.id === saved.id ? { ...row, ...saved } : row,
              )
            : current,
        );
        setEditing(null);
        setLocationMessage(
          `${saved.cidr} location saved. ${publishRequiredMessage}`,
        );
        // The sentence and the sidebar's draft mark read the server.
        router.refresh();
        // A list request sent before this write would bring the old location
        // back when it lands, so it is replaced by one that reads the new one.
        if (listPending.current)
          void readFirstPage(wantedTerm.current).then(reportFirstPage);
        return;
      }
      setLocationMessage(locationFailureMessage(status, result));
    } catch {
      setLocationMessage(genericMessage);
    } finally {
      savingLocation.current = false;
      setLocationBusyId(null);
    }
  }

  async function saveLocation(
    event: FormEvent<HTMLFormElement>,
    prefix: PrefixView,
  ) {
    event.preventDefault();
    // Absent fields are omitted; the API treats an omitted field as no value and
    // rejects any field that arrives without a country.
    const body: Record<string, string> = {};
    if (draft.countryCode) body.countryCode = draft.countryCode;
    if (draft.subdivisionCode) body.subdivisionCode = draft.subdivisionCode;
    if (draft.cityId) body.cityId = draft.cityId;
    if (draft.zipcodeId) body.zipcodeId = draft.zipcodeId;
    await writeLocation(prefix, body);
  }

  // Replace… opens under the retired line in place of any open prefix editor,
  // over a clear status line, and closes back onto its toggle.
  function toggleReplace() {
    if (
      savingLocation.current ||
      refreshing.current ||
      syncing ||
      loadingMore ||
      candidateWorking.current ||
      candidateBusy ||
      replaceBusy !== null
    )
      return;
    if (replaceOpen) {
      setReplaceOpen(false);
      return;
    }
    setEditing(null);
    setReplaceMessage("");
    setReplaceOpen(true);
  }

  function cancelReplace() {
    setReplaceOpen(false);
    setReplaceMessage("");
    replaceToggle.current?.focus();
  }

  /*
   * One save of Replace… (A13): every prefix of this record on the retired
   * subdivision moves to `to` (none when `null`), routed or not, with the
   * cities and zipcodes it uses, and the owner's prefixes in other records on
   * those move too. Only the server's answer counts: on success the panel
   * closes, the result line says what moved, and the sentence, the count and
   * the list are read again, the rows with the owner's cities and zipcodes
   * whenever the move may have changed them (ticket 4); a refusal keeps the
   * panel open and says why, and an answer that is lost or unreadable cannot
   * promise either. Once the answer is understood, the line starts with it
   * whatever fails after; leaving the page ends the save where it stands.
   */
  async function replaceRetired(
    entry: RetiredSubdivisionInUse,
    to: string | null,
    target: string | null,
  ) {
    if (
      savingLocation.current ||
      refreshing.current ||
      syncing ||
      loadingMore ||
      candidateWorking.current ||
      candidateBusy
    )
      return;
    const key = `${entry.countryCode}-${entry.code}`;
    savingLocation.current = true;
    setReplaceBusy(key);
    setReplaceMessage("");
    // The result line, once the server's answer is understood: the move
    // stands from then on, whatever fails after it.
    let done: string | null = null;
    try {
      let answer: ApiCall;
      try {
        answer = await call(`${api}/retired-subdivision`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            countryCode: entry.countryCode,
            from: entry.code,
            to,
          }),
        });
      } catch {
        if (!alive.current) return;
        setReplaceMessage(retiredMoveLostMessage);
        refocusAfterMove.current = { kind: "retry", key };
        return;
      }
      // The page was left meanwhile: nothing more is read for it.
      if (!alive.current) return;
      const { status, result } = answer;
      if (status !== 200) {
        setReplaceMessage(retiredMoveFailureMessage(status, result));
        refocusAfterMove.current = { kind: "retry", key };
        return;
      }
      const counts = result?.code === 0 ? retiredMoved(result.data) : null;
      if (!counts) {
        setReplaceMessage(retiredMoveLostMessage);
        refocusAfterMove.current = { kind: "retry", key };
        return;
      }
      done = retiredMoveResultMessage(counts, target);
      setReplaceOpen(false);
      setReplaceMessage(done);
      setSyncFailed(false);
      // The sentence, the retired count and the sidebar's draft mark read the
      // server; the rows' codes and marks come back with the first page.
      router.refresh();
      // Moved cities and zipcodes have new ids, and a move that found nothing
      // to move may mean another tab moved them: whichever read of the list
      // lands next (this one, or a search that takes it over) brings the
      // owner's entries with its rows. When either cannot be read, the rows on
      // screen keep the names they were drawn with.
      if (counts.moved === 0 || counts.cities > 0 || counts.zipcodes > 0)
        namesStale.current = true;
      const first = await readFirstPage(wantedTerm.current);
      if (!alive.current) return;
      if (first.outcome === "failed") {
        setPrefixes((current) => current ?? []);
        setReplaceMessage(`${done} ${listReloadFailedMessage}`);
      }
      refocusAfterMove.current = { kind: "after_success" };
    } catch {
      if (!alive.current) return;
      if (done === null) {
        // The answer was not understood: the move may or may not have run.
        setReplaceMessage(retiredMoveLostMessage);
        refocusAfterMove.current = { kind: "retry", key };
      } else {
        // The move stands; only what came after it failed.
        setReplaceMessage(`${done} ${listReloadFailedMessage}`);
        refocusAfterMove.current = { kind: "after_success" };
      }
    } finally {
      savingLocation.current = false;
      setReplaceBusy(null);
    }
  }

  // The import dialog stays modal through the server answer and the list
  // reload. A failed reload never turns a confirmed save into a failed one.
  async function imported(networks: string[]) {
    if (!alive.current) return;
    const count = networks.length;
    const done = `Imported ${count} ${count === 1 ? "location" : "locations"}. ${publishRequiredMessage}`;
    initialCandidateRead.current?.abort();
    setCandidate(null);
    setCandidateMessage(candidate ? candidateStaleMessage : "");
    // A search may have hidden the editor. Only close it when saving its
    // draft would overwrite the import, even under another IPv6 spelling.
    if (editing && networks.some((cidr) => cidrKey(cidr) === editing.network)) {
      setEditing(null);
      setLocationMessage("");
    }
    setSyncFailed(false);
    setSyncMessage(done);
    namesStale.current = true;
    const reloadFailed = () => {
      if (!alive.current) return;
      // Our read superseded even the first load. If it failed, no earlier
      // answer will now clear the loading text or replace the spinner.
      setPrefixes((current) => current ?? []);
      setMessage("");
      setSyncMessage(`${done} ${listReloadFailedMessage}`);
    };
    try {
      router.refresh();
      const first = await readFirstPage(
        wantedTerm.current,
        AbortSignal.timeout(30_000),
      );
      if (first.outcome === "failed") reloadFailed();
    } catch {
      reloadFailed();
    }
  }

  // An empty country list is "not ready": the editor could only clear a
  // location, never set one. An actor with no cities/zipcodes can still set a
  // country, so that case gets a pointer instead of a disabled button.
  const dictionariesReady =
    countries !== null &&
    countries.length > 0 &&
    cities !== null &&
    zipcodes !== null;
  const candidateExpired =
    candidate !== null && new Date(candidate.expiresAt).getTime() <= now;
  // The table is on screen: the dictionaries are read and the list has rows.
  const rowsShown =
    dictionariesRead && prefixes !== null && prefixes.length > 0;
  // The retired subdivisions Replace… offers: those the rows on screen use.
  const retiredGroups = retiredSubdivisionsInUse(prefixes ?? [], countries);
  // With no retired subdivision on screen (a search, or a Clear on the last
  // marked row), the panel closes rather than waiting to reopen by itself,
  // except while a Replace… request is actively finishing.
  if (replaceOpen && replaceBusy === null && retiredGroups.length === 0)
    setReplaceOpen(false);
  const replaceShown = replaceOpen && retiredGroups.length > 0;
  // Any write or read that rewrites the list stands Replace… down.
  const replaceBlocked =
    syncing ||
    loadingMore ||
    candidateBusy ||
    locationBusyId !== null ||
    replaceBusy !== null;
  const cancelReplaceButton = (
    <Button
      type="button"
      variant="outline"
      disabled={replaceBusy !== null}
      onClick={cancelReplace}
    >
      Cancel
    </Button>
  );
  const dictionaryGap =
    countries !== null && countries.length === 0
      ? "The public dictionaries are empty. Ask the operator to run `npm run locations:seed`."
      : cities !== null &&
          zipcodes !== null &&
          cities.length === 0 &&
          zipcodes.length === 0
        ? "Add cities or zipcodes on the locations page, or import them from a geofeed."
        : null;

  return (
    <div className="mt-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Name id={refreshNoteId}>{refreshNote}</Name>
          <Button
            ref={refreshButton}
            type="button"
            variant="outline"
            disabled={replaceBlocked}
            onClick={() => void refresh()}
            className="p-0"
            aria-describedby={refreshNoteId}
          >
            {/* It fills the button, for the pointer to find its title. Under a
                title the browser translates once, so with other words it is
                another element. */}
            <span
              key={String(syncing)}
              title={refreshNote}
              className="flex h-full items-center gap-2 px-2.5"
            >
              {syncing ? <Spinner /> : <RefreshCw aria-hidden="true" />}
              <span>{syncing ? "Refreshing…" : "Refresh from registry"}</span>
            </span>
          </Button>
          <GeofeedImport
            key={asnId}
            api={api}
            asNumber={asNumber}
            disabled={replaceBlocked || !dictionariesReady}
            onSaved={imported}
          />
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="prefix-search" className="sr-only">
            Search networks
          </Label>
          <Input
            id="prefix-search"
            name="prefix-search"
            type="search"
            autoComplete="off"
            placeholder="Search networks…"
            className="w-[240px] font-mono text-[12.5px]"
            disabled={replaceBusy !== null}
            value={search}
            maxLength={cidrMaxLength}
            onChange={(event) => {
              setSearch(event.target.value);
              // Starting a search ends a deep link's jump: the row it was
              // looking for may no longer be in the list.
              if (event.target.value.trim()) setLocate(null);
            }}
          />
        </div>
      </div>

      {dictionaryGap ? <p className={noteText}>{dictionaryGap}</p> : null}

      <p
        role="status"
        aria-live="polite"
        className={cn(liveLine, syncFailed && "text-destructive")}
      >
        <Words>{syncMessage}</Words>
      </p>
      {syncFailed ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={replaceBlocked}
            heir={() => [refreshButton.current]}
            onClick={() => void refresh()}
          >
            {syncing ? <Spinner /> : null}
            Try again
          </Button>
          <p className={noteText}>Nothing on this record changed.</p>
        </div>
      ) : null}

      {candidate ? (
        <div className="space-y-3 rounded-[12px] bg-plus-wash p-4 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--draft)_35%,transparent)]">
          <Words as="p" className="text-[13px] leading-[1.5]">
            <span className="font-medium">
              The registry announces nothing for this ASN.
            </span>{" "}
            Nothing has been changed. Confirming marks{" "}
            <span className="font-medium">
              {candidate.affected}{" "}
              {candidate.affected === 1 ? "prefix" : "prefixes"}
            </span>{" "}
            inactive and keeps every annotation; networks that are announced
            again later come back on the same row.
          </Words>
          <Words as="p" className={noteText}>
            {candidateExpired
              ? "This confirmation has expired. Refresh from the registry to start again."
              : `This confirmation expires in ${remainingText(candidate.expiresAt, now)}.`}
          </Words>
          <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              disabled={replaceBlocked || candidateExpired}
              heir={() => [refreshButton.current]}
              task={candidateExpired}
              onClick={() => void confirmCandidate()}
            >
              {candidateBusy ? <Spinner /> : null}
              {candidateBusy ? "Working…" : "Confirm deactivation"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={replaceBlocked}
              heir={() => [refreshButton.current]}
              onClick={() => void cancelCandidate()}
            >
              Cancel
            </Button>
          </div>
          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{candidateMessage}</Words>
          </p>
        </div>
      ) : candidateMessage ? (
        <p role="status" aria-live="polite" className={liveLine}>
          <Words>{candidateMessage}</Words>
        </p>
      ) : null}

      <p
        role="status"
        aria-live="polite"
        className={cn(floatLine, "shift-above")}
      >
        <Words>{message}</Words>
      </p>

      <div ref={listArea}>
        {/* The record's count of the rows marked "retired" below, heading the
            list rather than the sentence (owner's decision, 2026-11-19):
            ink-secondary 12px like the Overview's hint, gone at zero, and
            drawn with the table it heads. Replace… (A13) rides on it while
            the rows on screen use a retired subdivision, and opens its panel
            under it: a white card, as the prefix editor's, without motion. */}
        {(retiredLine || retiredGroups.length > 0) && rowsShown ? (
          <div className="ledger-settle mb-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {/* The count is the server's (routed prefixes); Replace…
                  follows the marked rows on screen, inactive ones too, so it
                  stays when the count is 0 or could not be read. */}
              <Words as="p" className="text-[12px] text-muted-foreground">
                {retiredLine}
              </Words>
              {retiredGroups.length > 0 ? (
                <Button
                  ref={replaceToggle}
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={replaceShown}
                  aria-controls={replacePanelId}
                  disabled={replaceBlocked || !dictionariesReady}
                  className={cn(
                    "text-muted-foreground hover:text-foreground",
                    replaceShown && "bg-hover-wash text-foreground",
                  )}
                  onClick={toggleReplace}
                >
                  Replace…
                </Button>
              ) : null}
            </div>
            <div id={replacePanelId}>
              {replaceShown ? (
                <div className={cn(ledgerCard, "mt-2 space-y-4 p-4")}>
                  <p className={noteText}>
                    Every prefix on the retired subdivision moves, routed or
                    not, with the cities and zipcodes it uses. Prefixes in your
                    other records on those cities and zipcodes move too.
                  </p>
                  {retiredGroups.map((entry) => {
                    const key = `${entry.countryCode}-${entry.code}`;
                    return (
                      <RetiredSubdivisionForm
                        key={key}
                        entry={entry}
                        countries={countries}
                        busy={replaceBusy === key}
                        disabled={replaceBlocked}
                        saveButtonRef={(el) => {
                          if (el) replaceSaveButtons.current.set(key, el);
                          else replaceSaveButtons.current.delete(key);
                        }}
                        heir={() => [replaceToggle.current]}
                        onSave={(to, target) =>
                          void replaceRetired(entry, to, target)
                        }
                      >
                        {retiredGroups.length === 1
                          ? cancelReplaceButton
                          : null}
                      </RetiredSubdivisionForm>
                    );
                  })}
                  {retiredGroups.length > 1 ? (
                    <div>{cancelReplaceButton}</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        {/* The last move's result, kept when the count and its line go, and
            where focus lands after a move that took the toggle with it. */}
        <p
          ref={replaceStatus}
          role="status"
          aria-live="polite"
          tabIndex={-1}
          className={cn(liveLine, "mb-2 break-words outline-none")}
        >
          <Words>{replaceMessage}</Words>
        </p>
        {prefixes === null || !dictionariesRead ? (
          <p className={loadingLine}>
            <Spinner /> Loading…
          </p>
        ) : prefixes.length === 0 ? null : (
          // Fixed columns (DESIGN.md · Data table): a sort, a search, Load
          // more or an edit row never moves them. Network holds about 20
          // monospace characters and Location takes the rest, wrapping; the
          // others keep room for a wider system font. Below 632px from md
          // (768px beside the open sidebar) the table scrolls in its own box
          // rather than squeeze Location to nothing.
          <Table className="ledger-settle table-fixed md:min-w-[39.5rem]">
            {/* The edit row spans all five columns; below md only three
                are shown, so the two it would add are held at no width and
                Location keeps its room. */}
            <colgroup>
              <col />
              <col />
              <col />
              <col className="w-0 md:w-auto" />
              <col className="w-0 md:w-auto" />
            </colgroup>
            <TableHeader>
              <TableRow>
                <TableHead
                  aria-sort={ariaSort("network")}
                  className="w-[11rem]"
                >
                  {sortHeader("network", "Network")}
                </TableHead>
                <TableHead className="hidden w-[4.5rem] md:table-cell">
                  State
                </TableHead>
                <TableHead className="hidden w-[9.75rem] md:table-cell">
                  Last seen
                </TableHead>
                <TableHead aria-sort={ariaSort("location")}>
                  {sortHeader("location", "Location")}
                </TableHead>
                {/* Edit and Clear side by side; in a table narrower than
                    24rem (a phone) they stack, so Location keeps room to wrap
                    beside a 20-character network. */}
                <TableHead className="w-[4.75rem] text-right @min-[24rem]:w-[7.75rem]">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {prefixes.map((prefix) => (
                <Fragment key={prefix.id}>
                  <TableRow
                    ref={
                      locate === prefix.cidr
                        ? (el) => {
                            locatedRow.current = el;
                          }
                        : undefined
                    }
                    tabIndex={locate === prefix.cidr ? -1 : undefined}
                    className={
                      locate === prefix.cidr
                        ? "bg-accent-soft ring-2 ring-ring ring-inset"
                        : undefined
                    }
                  >
                    <TableCell className="whitespace-normal font-mono text-xs">
                      <Cidr value={prefix.cidr} />
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      {prefix.routeActive ? (
                        "Active"
                      ) : (
                        <span className="text-muted-foreground">Inactive</span>
                      )}
                    </TableCell>
                    <TableCell className="hidden md:table-cell text-xs text-muted-foreground">
                      {lastSeenText(prefix.lastSeenAt)}
                    </TableCell>
                    <TableCell className="whitespace-normal break-words">
                      {prefix.routeActive ? null : (
                        <span className="block text-xs text-muted-foreground md:hidden">
                          Inactive
                        </span>
                      )}
                      {describeLocation(prefix, {
                        countries,
                        cities,
                        zipcodes,
                      }) ?? (
                        <span className="text-muted-foreground">
                          No location
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex flex-col items-end gap-1 @min-[24rem]:flex-row @min-[24rem]:justify-end">
                        <Button
                          id={`edit-${prefix.id}`}
                          size="sm"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          type="button"
                          aria-label={`Edit location of ${prefix.cidr}`}
                          disabled={replaceBlocked || !dictionariesReady}
                          onClick={() => edit(prefix)}
                        >
                          Edit
                        </Button>
                        {prefix.countryCode ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-muted-foreground hover:text-foreground"
                            type="button"
                            aria-label={`Clear location of ${prefix.cidr}`}
                            disabled={replaceBlocked}
                            heir={() => editOf(prefix.id)}
                            onClick={() => void writeLocation(prefix, {})}
                          >
                            Clear
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                  {editing?.id === prefix.id ? (
                    <TableRow>
                      <TableCell colSpan={5} className="whitespace-normal">
                        <form
                          className={cn(ledgerCard, "my-1.5 space-y-3 p-4")}
                          onSubmit={(event) => void saveLocation(event, prefix)}
                        >
                          <p className={noteText}>
                            Pick every level you need; changing a level clears
                            the ones below it. Choose “No country or region” to
                            clear the whole location.
                          </p>
                          <LocationFields
                            id={`prefix-${prefix.id}`}
                            countries={countries}
                            cities={cities}
                            zipcodes={zipcodes}
                            value={draft}
                            onChange={setDraft}
                            disabled={replaceBlocked}
                            withZipcode
                          />
                          <div className="flex gap-3">
                            <Button
                              type="submit"
                              disabled={replaceBlocked || !dictionariesReady}
                              heir={() => editOf(prefix.id)}
                            >
                              {locationBusyId === prefix.id ? (
                                <Spinner />
                              ) : null}
                              {locationBusyId === prefix.id
                                ? "Saving…"
                                : "Save location"}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              disabled={replaceBlocked}
                              heir={() => editOf(prefix.id)}
                              onClick={() => setEditing(null)}
                            >
                              Cancel
                            </Button>
                          </div>
                        </form>
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        )}
      </div>

      <p role="status" aria-live="polite" className={liveLine}>
        <Words>{locationMessage}</Words>
      </p>

      {nextAfter === null ? null : (
        <Button
          variant="outline"
          onClick={loadMore}
          disabled={replaceBlocked}
          heir={() => editOf(cameWithMore.current)}
        >
          {loadingMore ? <Spinner /> : null}
          {loadingMore ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}
