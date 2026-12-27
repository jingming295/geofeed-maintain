"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  PageHeader,
  ledgerCard,
  floatLine,
  liveLine,
  loadingLine,
  noteText,
  sectionLabel,
} from "@/components/app/page-header";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Cidr,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cellWords, Words } from "@/components/ui/words";
import { userListLimitDefault } from "@/modules/catalog/domain/admin";
import { mfaResetNoteMax } from "@/modules/shared/limits";
import {
  adminPublishRequiredMessage,
  genericMessage,
  locationInvalidCopy,
  signInMessage,
  unavailableMessage,
} from "@/modules/catalog/messages";
import {
  LocationFields,
  call,
  describeLocation,
  editOf,
  emptyLocation,
  listed,
  type ApiResult,
  type CityView,
  type CountryView,
  type LocationSelection,
  type ZipcodeView,
} from "@/components/catalog/location-fields";

// Everything this page renders comes from the admin endpoints, which return
// only the safe user columns and the target's own resources. No credential,
// factor, recovery or session material is ever fetched here.
type UserView = {
  id: string;
  email: string;
  role: string;
  status: string;
  emailVerifiedAt: string | null;
  createdAt: string;
};

type AsnView = {
  id: string;
  asNumber: number;
  publicId: string;
  revision: number;
  status: string;
  /** `null` while the record is live; the server marks a soft-deleted row. */
  deletedAt: string | null;
  /** The independent takedown (FR20), not a deletion: versions and files stay. */
  moderationBlock: boolean;
};

type PrefixView = {
  id: string;
  userAsnId: string;
  cidr: string;
  countryCode: string | null;
  subdivisionCode: string | null;
  /** The stored subdivision is one ISO 3166 no longer lists (epic 10, story 3). */
  subdivisionRetired: boolean;
  cityId: string | null;
  zipcodeId: string | null;
};

type Resources = {
  asns: AsnView[];
  prefixes: PrefixView[];
  cities: CityView[];
  zipcodes: ZipcodeView[];
};

type Page = { users: UserView[]; nextAfter: string | null };

function failureMessage(status: number, context: "read" | "write"): string {
  if (status === 401) return signInMessage;
  if (status === 403)
    return context === "write"
      ? "That change is not allowed. Your administrator role or the target account may have changed."
      : "You are not allowed to view administration data.";
  if (status === 404)
    return "That user, ASN record, prefix or location entry is not available.";
  if (status === 400)
    return "Check the request: the ids, the search term and the location must be well formed.";
  if (status === 413) return "The request body is too large.";
  if (status === 503) return unavailableMessage;
  return genericMessage;
}

// A 400 is the hierarchy copy, or the retired refusal's own sentence when the
// edit newly chose a code ISO 3166 no longer lists (epic 10, story 3).
function locationFailureMessage(
  status: number,
  result: ApiResult | null,
): string {
  return status === 400
    ? locationInvalidCopy(result)
    : failureMessage(status, "write");
}

function resetFailureMessage(status: number): string {
  if (status === 400)
    return "Enter a reason and a verification note, 1–500 characters each.";
  if (status === 403)
    return "That reset is not allowed. You cannot reset your own two-step verification, and your administrator role or the target account may have changed.";
  return failureMessage(status, "write");
}

function disableFailureMessage(status: number): string {
  if (status === 400)
    return "The disable request was not valid. Reload the page and try again.";
  if (status === 403)
    return "That disable is not allowed. You cannot disable your own account, and your administrator role or the target account may have changed.";
  return failureMessage(status, "write");
}

// Enable is only refused with 400 when the guarded write found nothing to
// restore, which on this page means the account was not disabled any more.
function enableFailureMessage(status: number): string {
  if (status === 400)
    return "Only a disabled account can be re-enabled. Reload the page to see this account's current status.";
  if (status === 403)
    return "That enable is not allowed. Your administrator role or the target account may have changed.";
  return failureMessage(status, "write");
}

// A delete answers 404 for an account that is already deleted, because the
// guarded write and the shared 404 are the same answer.
function deleteAccountFailureMessage(status: number): string {
  if (status === 400)
    return "The delete request was not valid. Reload the page and try again.";
  if (status === 403)
    return "That delete is not allowed. You cannot delete your own account, and your administrator role or the target account may have changed.";
  if (status === 404)
    return "This account is already deleted or no longer exists. Reload the directory to see the accounts that are left.";
  return failureMessage(status, "write");
}

// The record delete shares the 404: an unknown id, another account's record and
// an already deleted one cannot be told apart, by design.
function deleteAsnFailureMessage(status: number): string {
  if (status === 400)
    return "The delete request was not valid. Reload the page and try again.";
  if (status === 404)
    return "That ASN record is already deleted or does not belong to this account. Reload this account to see its records as they are now.";
  return failureMessage(status, "write");
}

// Block and unblock share one 400 sentence: the guarded update wrote nothing,
// so the record is unknown, belongs to another account, has been deleted, or is
// already in the state the action asked for.
function asnBlockFailureMessage(status: number): string {
  if (status === 400)
    return "That record cannot change to that state now: it may already be blocked (or already unblocked), deleted, or no longer belong to this account. Reload this account to see its records as they are.";
  return failureMessage(status, "write");
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString().slice(0, 10)
    : value;
}

export function AdminUsers() {
  const savingLocation = useRef(false);
  const resetting = useRef(false);
  const disabling = useRef(false);
  const enabling = useRef(false);
  const deleting = useRef(false);
  const deletingAsn = useRef(false);
  const blockingAsn = useRef(false);
  // A slow answer for a previously selected account or search must never
  // overwrite the newer one.
  const inspectRequest = useRef(0);
  const usersRequest = useRef(0);
  // The account that came first with the last Load more, whose Inspect gets the
  // focus once that button has nothing more to load and goes.
  const cameWithMore = useRef<string | undefined>(undefined);
  const [users, setUsers] = useState<UserView[] | null>(null);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [message, setMessage] = useState("Loading users…");

  const [selected, setSelected] = useState<UserView | null>(null);
  const [resources, setResources] = useState<Resources | null>(null);
  const [resourcesMessage, setResourcesMessage] = useState("");
  const [resourcesLoading, setResourcesLoading] = useState(false);

  // The public dictionaries are the same for every account; the target's own
  // cities and zipcodes arrive with its resources, because the annotation is
  // validated against the target as the dictionary owner.
  const [countries, setCountries] = useState<CountryView[] | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<LocationSelection>(emptyLocation);
  const [locationBusyId, setLocationBusyId] = useState<string | null>(null);
  const [locationMessage, setLocationMessage] = useState("");

  // The reset dialog belongs to the selected account and is discarded with it,
  // so a note typed for one target can never be submitted against another.
  const [resetOpen, setResetOpen] = useState(false);
  const [resetReason, setResetReason] = useState("");
  const [resetVerification, setResetVerification] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMessage, setResetMessage] = useState("");

  // The disable confirmation belongs to the selected account too: the target is
  // the selection, so a dialog opened for one account is discarded with it.
  const [disableOpen, setDisableOpen] = useState(false);
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableMessage, setDisableMessage] = useState("");

  // Same ownership for the re-enable confirmation: it can only ever be answered
  // for the account currently selected.
  const [enableOpen, setEnableOpen] = useState(false);
  const [enableBusy, setEnableBusy] = useState(false);
  const [enableMessage, setEnableMessage] = useState("");

  // The delete of the whole account: it goes dark at once and is erased 30 days
  // later, with no way back, so the dialog says so before it runs.
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState("");

  // One record's delete: the target row is held, never an id the page guessed, and
  // the dialog is dropped with the selection like the others.
  const [asnDeleteTarget, setAsnDeleteTarget] = useState<AsnView | null>(null);
  const [asnDeleteBusy, setAsnDeleteBusy] = useState(false);
  const [asnDeleteMessage, setAsnDeleteMessage] = useState("");
  // One record's independent takedown, in either direction. The held value is
  // the state the action will write, taken from the row the operator saw, so the
  // dialog and the request cannot disagree about which record or which state.
  const [asnBlockTarget, setAsnBlockTarget] = useState<{
    row: AsnView;
    blocked: boolean;
  } | null>(null);
  const [asnBlockBusy, setAsnBlockBusy] = useState(false);
  const [asnBlockMessage, setAsnBlockMessage] = useState("");
  const [asnMessage, setAsnMessage] = useState("");

  const fetchPage = useCallback(async (after: string | null, term: string) => {
    const params = new URLSearchParams({
      limit: String(userListLimitDefault),
    });
    if (after) params.set("after", after);
    if (term) params.set("search", term);
    const { status, result } = await call(`/api/admin/users?${params}`);
    const data =
      status === 200 && result?.code === 0
        ? (result.data as Partial<Page> | undefined)
        : undefined;
    return { status, result, data };
  }, []);

  const applyPage = useCallback((page: Page, term: string) => {
    setUsers(page.users);
    setNextAfter(page.nextAfter);
    setAppliedSearch(term);
    setMessage(
      page.users.length === 0
        ? term
          ? `No account starts with “${term}”.`
          : "No accounts yet."
        : "Select an account to inspect its ASNs, prefixes and annotations.",
    );
  }, []);

  useEffect(() => {
    let active = true;
    void fetchPage(null, "")
      .then(({ status, data }) => {
        if (!active) return;
        // `nextAfter` is `string | null`; `null` is the valid end-of-pages
        // state, so anything else means the response is not a usable page.
        if (
          !data ||
          !Array.isArray(data.users) ||
          !(data.nextAfter === null || typeof data.nextAfter === "string")
        ) {
          setUsers([]);
          setNextAfter(null);
          setMessage(
            status === 200 ? genericMessage : failureMessage(status, "read"),
          );
          return;
        }
        applyPage(
          { users: data.users as UserView[], nextAfter: data.nextAfter },
          "",
        );
      })
      .catch(() => {
        if (!active) return;
        setUsers([]);
        setNextAfter(null);
        setMessage(genericMessage);
      });
    return () => {
      active = false;
    };
  }, [fetchPage, applyPage]);

  useEffect(() => {
    let active = true;
    void call("/api/locations/countries")
      .then((response) => {
        if (!active) return;
        const rows = listed<CountryView>(response, "countries");
        setCountries(rows);
        if (rows === null)
          setLocationMessage(
            "The public list of countries or regions could not be loaded. Reload the page before editing an annotation.",
          );
      })
      .catch(() => {
        if (active)
          setLocationMessage(
            "The public list of countries or regions could not be loaded. Reload the page before editing an annotation.",
          );
      });
    return () => {
      active = false;
    };
  }, []);

  async function loadMore() {
    if (loadingMore || !nextAfter) return;
    setLoadingMore(true);
    setMessage("Loading more accounts…");
    try {
      const { status, data } = await fetchPage(nextAfter, appliedSearch);
      if (
        !data ||
        !Array.isArray(data.users) ||
        !(data.nextAfter === null || typeof data.nextAfter === "string")
      ) {
        // A failed page leaves the cursor untouched; the only way forward is
        // reloading from the first page, so the message says so.
        setMessage(
          status === 200
            ? "That page could not be read. Reload the page to continue."
            : failureMessage(status, "read"),
        );
        return;
      }
      // Keyset pages are disjoint by construction; a repeat would indicate a
      // broken cursor, so it is filtered instead of rendered twice.
      const seen = new Set(users?.map((row) => row.id) ?? []);
      const more = data.users.filter((row) => !seen.has(row.id));
      cameWithMore.current = (more[0] ?? users?.at(-1))?.id;
      setUsers((current) => [...(current ?? []), ...more]);
      setNextAfter(data.nextAfter);
      setMessage(
        "Select an account to inspect its ASNs, prefixes and annotations.",
      );
    } catch {
      setMessage(genericMessage);
    } finally {
      setLoadingMore(false);
    }
  }

  async function searchUsers(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loadingMore) return;
    const term = search.trim().toLowerCase();
    const request = ++usersRequest.current;
    setUsers(null);
    setNextAfter(null);
    setMessage("Searching users…");
    try {
      const { status, data } = await fetchPage(null, term);
      if (request !== usersRequest.current) return;
      if (
        !data ||
        !Array.isArray(data.users) ||
        !(data.nextAfter === null || typeof data.nextAfter === "string")
      ) {
        setUsers([]);
        setNextAfter(null);
        setMessage(
          status === 200
            ? genericMessage
            : status === 400
              ? "Enter an email address fragment: letters, digits and the usual address punctuation."
              : failureMessage(status, "read"),
        );
        return;
      }
      applyPage(
        { users: data.users as UserView[], nextAfter: data.nextAfter },
        term,
      );
    } catch {
      if (request !== usersRequest.current) return;
      setUsers([]);
      setNextAfter(null);
      setMessage(genericMessage);
    }
  }

  async function inspect(user: UserView) {
    const request = ++inspectRequest.current;
    setSelected(user);
    setResources(null);
    setEditingId(null);
    setLocationMessage("");
    // A dialog left open for the previous selection would carry its note over.
    setResetOpen(false);
    setResetMessage("");
    setResetReason("");
    setResetVerification("");
    setDisableOpen(false);
    setDisableMessage("");
    setEnableOpen(false);
    setEnableMessage("");
    setDeleteOpen(false);
    setDeleteMessage("");
    setAsnDeleteTarget(null);
    setAsnDeleteMessage("");
    setAsnBlockTarget(null);
    setAsnBlockMessage("");
    setAsnMessage("");
    setResourcesLoading(true);
    setResourcesMessage("Loading this account's resources…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${user.id}/resources`,
      );
      if (request !== inspectRequest.current) return;
      const data =
        status === 200 && result?.code === 0
          ? (result.data as Partial<Resources> | undefined)
          : undefined;
      if (
        !data ||
        !Array.isArray(data.asns) ||
        !Array.isArray(data.prefixes) ||
        !Array.isArray(data.cities) ||
        !Array.isArray(data.zipcodes)
      ) {
        setResourcesMessage(
          status === 200 ? genericMessage : failureMessage(status, "read"),
        );
        return;
      }
      setResources({
        asns: data.asns as AsnView[],
        prefixes: data.prefixes as PrefixView[],
        cities: data.cities as CityView[],
        zipcodes: data.zipcodes as ZipcodeView[],
      });
      setResourcesMessage(
        data.prefixes.length === 0
          ? "This account has no prefixes to annotate."
          : "Editing an annotation is audited with your account as the actor.",
      );
    } catch {
      if (request === inspectRequest.current)
        setResourcesMessage(genericMessage);
    } finally {
      if (request === inspectRequest.current) setResourcesLoading(false);
    }
  }

  function edit(prefix: PrefixView) {
    if (savingLocation.current) return;
    setEditingId(prefix.id);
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
    if (savingLocation.current || !selected) return;
    savingLocation.current = true;
    // The write belongs to the account inspected when it started. A newer
    // selection bumps the same counter, so a late answer is dropped instead of
    // restoring an editor or a message under the account now on screen.
    const request = inspectRequest.current;
    setLocationBusyId(prefix.id);
    setLocationMessage("Saving the location…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${selected.id}/prefixes/${prefix.id}/location`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (request !== inspectRequest.current) return;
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
        setResources((current) =>
          current
            ? {
                ...current,
                prefixes: current.prefixes.map((row) =>
                  row.id === saved.id ? { ...row, ...saved } : row,
                ),
              }
            : current,
        );
        setEditingId(null);
        setLocationMessage(
          `${saved.cidr} location saved and audited. ${adminPublishRequiredMessage}`,
        );
        return;
      }
      setLocationMessage(locationFailureMessage(status, result));
    } catch {
      if (request === inspectRequest.current)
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

  function openReset() {
    if (resetting.current) return;
    setResetReason("");
    setResetVerification("");
    setResetMessage("");
    setResetOpen(true);
  }

  // One audited reset: factors, recovery codes, challenges and sessions go,
  // nothing about the account's status, role or email moves, and no session is
  // issued. The server refuses the operator's own account.
  async function resetMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (resetting.current || !selected) return;
    // The parser rejects untrimmed notes, so the dialog normalizes what a
    // paste brought in before sending it.
    const reason = resetReason.trim();
    const verification = resetVerification.trim();
    if (!reason || !verification) {
      setResetMessage("Enter both a reason and a verification note.");
      return;
    }
    resetting.current = true;
    setResetBusy(true);
    setResetMessage("Resetting two-step verification…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${selected.id}/mfa-reset`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason, verification }),
        },
      );
      if (status === 200 && result?.code === 0) {
        setResetOpen(false);
        setResetReason("");
        setResetVerification("");
        // Nothing this page otherwise shows is stale after a reset — the six
        // directory fields never move — but an open annotation editor and its
        // message belong to the pre-reset selection, so they are cleared.
        setEditingId(null);
        setLocationMessage("");
        setResourcesMessage(
          "Two-step verification was reset and audited. Every session was revoked and a notice was queued. The account must sign in again and bind a new factor.",
        );
        setResetMessage("");
        return;
      }
      setResetMessage(resetFailureMessage(status));
    } catch {
      setResetMessage(genericMessage);
    } finally {
      resetting.current = false;
      setResetBusy(false);
    }
  }

  function openDisable() {
    if (disabling.current) return;
    setDisableMessage("");
    setDisableOpen(true);
  }

  // One audited takedown: `status='disabled'`, `auth_version` bumped, every
  // session revoked, one audit row — and nothing about the feed. The published
  // pointer, every retained version, every file and every annotation stay, so
  // re-enabling this account serves the same version again. The server refuses
  // the operator's own account.
  async function disableAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabling.current || !selected) return;
    disabling.current = true;
    // The action belongs to the account inspected when it started. A newer
    // selection or inspect bumps the same counter, so a late answer is dropped
    // instead of reporting a takedown under the account now on screen.
    const request = inspectRequest.current;
    const target = selected.id;
    setDisableBusy(true);
    setDisableMessage("Disabling this account…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${target}/disable`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The action carries no value at all: the target is the path.
          body: JSON.stringify({}),
        },
      );
      // A newer selection owns the page now: neither its copy nor its editor may
      // be overwritten by this answer, whether it succeeded or failed.
      if (request !== inspectRequest.current) return;
      if (status === 200 && result?.code === 0) {
        const data = result.data as
          { revokedSessions?: number; authVersion?: number } | undefined;
        // An inspect that started before this action is still in flight and
        // would land after the result below; retiring the counter it captured
        // makes its answer drop instead of replacing this one.
        inspectRequest.current += 1;
        setDisableOpen(false);
        setDisableMessage("");
        // The directory row and the header both show the new status, so the
        // disabled account is visible as such without reloading the page.
        setSelected((current) =>
          current && current.id === target
            ? { ...current, status: "disabled" }
            : current,
        );
        setUsers((current) =>
          current
            ? current.map((row) =>
                row.id === target ? { ...row, status: "disabled" } : row,
              )
            : current,
        );
        // The editor and its message belong to the pre-disable account; the MFA
        // reset stays available because it only clears authentication material.
        setEditingId(null);
        setLocationMessage("");
        setResourcesMessage(
          `Account disabled and audited. ${data?.revokedSessions ?? 0} session(s) were revoked; every public link, including the AS number address, now answers 404. The published version, every retained version, every file and every annotation were kept, so enabling this account again regenerates nothing.`,
        );
        return;
      }
      setDisableMessage(disableFailureMessage(status));
    } catch {
      if (request === inspectRequest.current) setDisableMessage(genericMessage);
    } finally {
      disabling.current = false;
      setDisableBusy(false);
    }
  }

  function openEnable() {
    if (enabling.current) return;
    setEnableMessage("");
    setEnableOpen(true);
  }

  // One audited restore: the mirror of the takedown. Only the account state
  // moves — `status` back to `active`, or to `pending` for an account that never
  // verified its email — plus a version bump and one audit row. The pointer,
  // every retained version, every file and every annotation are untouched, so
  // the public links serve the pre-disable version again on the next request and
  // nothing is regenerated. No session is issued: signing in still needs the
  // password and the second factor.
  async function enableAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enabling.current || !selected) return;
    enabling.current = true;
    // Same staleness guard as the takedown: a newer selection or inspect owns
    // the page, so its editor and its message are not overwritten by this answer.
    const request = inspectRequest.current;
    const target = selected.id;
    setEnableBusy(true);
    setEnableMessage("Enabling this account…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${target}/enable`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The action carries no value at all: the target is the path.
          body: JSON.stringify({}),
        },
      );
      if (request !== inspectRequest.current) return;
      if (status === 200 && result?.code === 0) {
        const data = result.data as
          { status?: string; authVersion?: number } | undefined;
        // An inspect that started before this action is still in flight and
        // would land after the result below; retiring the counter it captured
        // makes its answer drop instead of replacing this one.
        inspectRequest.current += 1;
        setEnableOpen(false);
        setEnableMessage("");
        // The state written is the server's, not the page's guess: an account
        // that never verified its email comes back as `pending`, not `active`.
        const restored = data?.status === "pending" ? "pending" : "active";
        setSelected((current) =>
          current && current.id === target
            ? { ...current, status: restored }
            : current,
        );
        setUsers((current) =>
          current
            ? current.map((row) =>
                row.id === target ? { ...row, status: restored } : row,
              )
            : current,
        );
        // Nothing this page shows for the feed moved, so only the editor and its
        // message — which belong to the disabled account — are cleared.
        setEditingId(null);
        setLocationMessage("");
        setResourcesMessage(
          restored === "pending"
            ? "Account enabled and audited, but it returns to pending: it stays without management access and its public links stay 404 until its email is verified. If it signed up more than 30 days ago, it is erased within the hour, unless the person asks for a new verification email first. The version it had published was kept and nothing was regenerated."
            : "Account enabled and audited. Nothing was regenerated and no new version was created: whatever it had already published is served again from the version it had, and an account that never published keeps answering 404. Signing in still needs the password and the second factor.",
        );
        return;
      }
      setEnableMessage(enableFailureMessage(status));
    } catch {
      if (request === inspectRequest.current) setEnableMessage(genericMessage);
    } finally {
      enabling.current = false;
      setEnableBusy(false);
    }
  }

  function openDelete() {
    if (deleting.current) return;
    setDeleteMessage("");
    setDeleteOpen(true);
  }

  // One audited soft delete of the whole account: `deleted_at` and a version bump,
  // every session revoked, one audit row. Every public and private gate already
  // reads that column, so the account's `f_` links and its AS number addresses
  // answer 404 on the next request. What it owns stays until the clean-up of stale
  // accounts erases it, 30 days later. The server refuses the operator's own
  // account, and the directory hides deleted accounts, so the row and the selection
  // leave this page together.
  async function deleteAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deleting.current || !selected) return;
    deleting.current = true;
    // The action belongs to the account inspected when it started; a newer
    // selection or inspect retires this answer instead of reporting it elsewhere.
    const request = inspectRequest.current;
    const target = selected.id;
    setDeleteBusy(true);
    setDeleteMessage("Deleting this account…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${target}/delete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The action carries no value at all: the target is the path.
          body: JSON.stringify({}),
        },
      );
      if (request !== inspectRequest.current) return;
      if (status === 200 && result?.code === 0) {
        // An inspect that started before this action would land after the result
        // below and re-select the account that no longer exists.
        inspectRequest.current += 1;
        setDeleteOpen(false);
        setDeleteMessage("");
        setUsers((current) =>
          current ? current.filter((row) => row.id !== target) : current,
        );
        setSelected(null);
        setResources(null);
        setAsnMessage("");
        setAsnDeleteTarget(null);
        setAsnBlockTarget(null);
        setEditingId(null);
        setLocationMessage("");
        setMessage(
          "Account deleted. Its public links and AS number addresses no longer work, and every session was signed out. After 30 days the account and everything in it is erased; it cannot be restored.",
        );
        return;
      }
      setDeleteMessage(deleteAccountFailureMessage(status));
    } catch {
      if (request === inspectRequest.current) setDeleteMessage(genericMessage);
    } finally {
      deleting.current = false;
      setDeleteBusy(false);
    }
  }

  function openAsnDelete(row: AsnView) {
    if (deletingAsn.current || row.deletedAt) return;
    setAsnDeleteTarget(row);
    setAsnDeleteMessage("");
  }

  // One audited soft delete of a single record. Only that row's `deleted_at` moves:
  // the same number under another account keeps serving, the record keeps its id,
  // revision, prefixes, versions and files, and its prefixes leave the live list
  // exactly as a reload would show them.
  async function deleteAsnRecord(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (deletingAsn.current || !selected || !asnDeleteTarget) return;
    deletingAsn.current = true;
    const request = inspectRequest.current;
    const target = selected.id;
    const row = asnDeleteTarget;
    setAsnDeleteBusy(true);
    setAsnDeleteMessage("Deleting this ASN record…");
    try {
      const { status, result } = await call(
        `/api/admin/users/${target}/asns/${row.id}/delete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (request !== inspectRequest.current) return;
      if (status === 200 && result?.code === 0) {
        const data = result.data as { deletedAt?: string } | undefined;
        // The row stays in the table as a deleted record — the server keeps
        // returning it with its marker — but its prefixes are joined out of the
        // live resources, so they are dropped here too.
        const deletedAt =
          typeof data?.deletedAt === "string"
            ? data.deletedAt
            : new Date().toISOString();
        setResources((current) =>
          current
            ? {
                ...current,
                asns: current.asns.map((asn) =>
                  asn.id === row.id ? { ...asn, deletedAt } : asn,
                ),
                prefixes: current.prefixes.filter(
                  (prefix) => prefix.userAsnId !== row.id,
                ),
              }
            : current,
        );
        setEditingId(null);
        setLocationMessage("");
        setAsnDeleteTarget(null);
        setAsnDeleteMessage("");
        setAsnMessage(
          `AS${row.asNumber} deleted and audited. Its public link answers 404 from the next request, while the record, its prefixes, versions, files and annotations were kept. The same number under another account is unaffected.`,
        );
        return;
      }
      setAsnDeleteMessage(deleteAsnFailureMessage(status));
    } catch {
      if (request === inspectRequest.current)
        setAsnDeleteMessage(genericMessage);
    } finally {
      deletingAsn.current = false;
      setAsnDeleteBusy(false);
    }
  }

  function openAsnBlock(row: AsnView) {
    if (blockingAsn.current || row.deletedAt) return;
    setAsnBlockTarget({ row, blocked: !row.moderationBlock });
    setAsnBlockMessage("");
  }

  // One audited takedown of a single record, or one audited lifting of it. Both
  // write only `moderation_block`, the record's revision and its update time, so
  // neither publishes: blocking darkens both address shapes on the next request,
  // unblocking serves the version the pointer already held, and a record that
  // never published keeps answering 404 either way. The revision bump is why a
  // generation already running finds itself stale and publishes nothing.
  async function setAsnBlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blockingAsn.current || !selected || !asnBlockTarget) return;
    blockingAsn.current = true;
    const request = inspectRequest.current;
    const target = selected.id;
    const { row, blocked } = asnBlockTarget;
    setAsnBlockBusy(true);
    setAsnBlockMessage(
      blocked ? "Blocking this ASN record…" : "Unblocking this ASN record…",
    );
    try {
      const { status, result } = await call(
        `/api/admin/users/${target}/asns/${row.id}/${
          blocked ? "block" : "unblock"
        }`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      );
      if (request !== inspectRequest.current) return;
      if (status === 200 && result?.code === 0) {
        const data = result.data as
          { blocked?: boolean; revision?: number } | undefined;
        // The state and the revision written are the server's, not the page's
        // guess; the fallback only covers an unexpected shape.
        const next =
          typeof data?.blocked === "boolean" ? data.blocked : blocked;
        const revision =
          typeof data?.revision === "number" ? data.revision : row.revision + 1;
        setResources((current) =>
          current
            ? {
                ...current,
                asns: current.asns.map((asn) =>
                  asn.id === row.id
                    ? { ...asn, moderationBlock: next, revision }
                    : asn,
                ),
              }
            : current,
        );
        setAsnBlockTarget(null);
        setAsnBlockMessage("");
        setAsnMessage(
          next
            ? `AS${row.asNumber} blocked and audited, now at revision ${revision}. Its f_ link answers 404 from the next request, and the AS number address follows only when no other active account still manages that number; the published version, every retained version, every file and every annotation were kept, and a generation already running is now stale. Unblocking it serves the version the pointer already held.`
            : `AS${row.asNumber} unblocked and audited, now at revision ${revision}. Nothing was published: the f_ link serves the version the pointer already held again and a record that never published keeps answering 404 there, while the AS number address keeps its own pre-existing behaviour and serves its file whenever the number still has an active owner.`,
        );
        return;
      }
      setAsnBlockMessage(asnBlockFailureMessage(status));
    } catch {
      if (request === inspectRequest.current)
        setAsnBlockMessage(genericMessage);
    } finally {
      blockingAsn.current = false;
      setAsnBlockBusy(false);
    }
  }

  // An empty country list is "not ready": the editor could only clear a
  // location, never set one.
  const dictionariesReady =
    countries !== null && countries.length > 0 && resources !== null;
  const asnNumber = (userAsnId: string) =>
    resources?.asns.find((row) => row.id === userAsnId)?.asNumber ?? null;

  return (
    <section className="space-y-6">
      <PageHeader
        title={
          users === null
            ? "Accounts"
            : `${users.length.toLocaleString("en-US")}${nextAfter === null ? "" : "+"} ${users.length === 1 ? "account" : "accounts"}.`
        }
        className="mb-8"
        note="Shows account identity only. Every annotation you change is audited under your name."
      >
        <form onSubmit={searchUsers} className="flex items-center gap-2">
          <Label htmlFor="user-search" className="sr-only">
            Find an account by email
          </Label>
          <Input
            id="user-search"
            name="search"
            type="search"
            autoComplete="off"
            placeholder="Find by email"
            className="w-[200px]"
            value={search}
            maxLength={254}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
      </PageHeader>

      {/* Floats in the gap above the table, in two lines at most. Below 1280px the
          search can sit under the sentence, which leaves that gap room for one:
          any further line then moves the table down, rather than cover the
          search. */}
      <p
        role="status"
        aria-live="polite"
        className={cn(
          floatLine,
          "shift-above xl:max-w-[760px]",
          "max-xl:static max-xl:-mt-[calc(1lh+2px)] max-xl:mb-0.5 max-xl:min-h-[1lh] max-xl:shift-none",
        )}
      >
        <Words>{message}</Words>
      </p>

      {users === null ? (
        <p className={loadingLine}>
          <Spinner /> Loading…
        </p>
      ) : users.length === 0 ? null : (
        // Fixed columns (DESIGN.md · Data table), with room for a wider system
        // font: a search or Load more never moves them. Email takes the rest
        // and wraps; below 600px from md (768px beside the open sidebar) the
        // table scrolls in its own box rather than squeeze it to nothing.
        <Table className="ledger-settle table-fixed md:min-w-[37.5rem]">
          <TableHeader>
            <TableRow>
              <TableHead>Email</TableHead>
              <TableHead className="hidden w-[6.5rem] md:table-cell">
                Role
              </TableHead>
              <TableHead className="w-[4.75rem]">Status</TableHead>
              <TableHead className="hidden w-[6rem] md:table-cell">
                Verified
              </TableHead>
              <TableHead className="hidden w-[5.75rem] md:table-cell">
                Created
              </TableHead>
              <TableHead className="w-[5.25rem] text-right">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((user) => (
              <TableRow
                key={user.id}
                className={
                  selected?.id === user.id ? "bg-hover-wash" : undefined
                }
              >
                <TableCell className="whitespace-normal break-words font-medium">
                  {user.email}
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  {user.role === "platform_admin" ? "Administrator" : "User"}
                </TableCell>
                <TableCell>{user.status}</TableCell>
                <TableCell className="hidden md:table-cell">
                  {user.emailVerifiedAt
                    ? formatDate(user.emailVerifiedAt)
                    : "Not verified"}
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  {formatDate(user.createdAt)}
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    id={`inspect-${user.id}`}
                    size="sm"
                    variant={selected?.id === user.id ? "default" : "outline"}
                    type="button"
                    onClick={() => void inspect(user)}
                  >
                    Inspect
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {nextAfter === null ? null : (
        <Button
          variant="outline"
          onClick={() => void loadMore()}
          disabled={loadingMore}
          heir={() => [
            document.getElementById(`inspect-${cameWithMore.current}`),
          ]}
        >
          {loadingMore ? <Spinner /> : null}
          {loadingMore ? "Loading…" : "Load more"}
        </Button>
      )}

      {selected ? (
        <section className="space-y-8 border-t pt-8">
          <header className="space-y-1">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-[20px] font-medium tracking-[-0.015em] break-all">
                  <Words>{selected.email}</Words>
                </h2>
                <Words as="p" className={noteText}>
                  {selected.role === "platform_admin"
                    ? "Administrator"
                    : "User"}{" "}
                  · {selected.status}
                </Words>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  type="button"
                  disabled={
                    resetBusy || disableBusy || enableBusy || deleteBusy
                  }
                  onClick={openReset}
                >
                  Reset MFA
                </Button>
                {/* The two state actions are mirrors, and exactly one applies to
                    the account's current status: a disabled account is enabled,
                    any other is disabled. */}
                {selected.status === "disabled" ? (
                  <Button
                    type="button"
                    disabled={
                      resetBusy || disableBusy || enableBusy || deleteBusy
                    }
                    onClick={openEnable}
                  >
                    Enable account
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    className="text-destructive hover:text-destructive"
                    type="button"
                    disabled={
                      resetBusy || disableBusy || enableBusy || deleteBusy
                    }
                    onClick={openDisable}
                  >
                    Disable account
                  </Button>
                )}
                {/* Delete is not another state toggle: it takes the account out of
                    every surface and out of this directory, so it sits apart from
                    the two mirrors above. */}
                <Button
                  variant="outline"
                  className="text-destructive hover:text-destructive"
                  type="button"
                  disabled={
                    resetBusy || disableBusy || enableBusy || deleteBusy
                  }
                  onClick={openDelete}
                >
                  Delete account
                </Button>
              </div>
            </div>
            {selected.status === "disabled" ? (
              <p className={noteText}>
                This account is disabled: every session was revoked, its private
                surfaces answer 401 and its published feeds answer 404, while
                the published version, every retained version, every file and
                every annotation are kept. Enabling restores the status only —
                whatever it had published is served again and nothing is
                regenerated — and its annotations cannot be edited while it is
                disabled.
              </p>
            ) : null}
          </header>

          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{resourcesMessage}</Words>
          </p>

          {resources === null ? (
            resourcesLoading ? (
              <p className={cn(noteText, "flex items-center gap-2")}>
                <Spinner /> Loading…
              </p>
            ) : null
          ) : (
            <>
              <div className="space-y-3">
                <h3 className={sectionLabel}>ASNs</h3>
                <p role="status" aria-live="polite" className={liveLine}>
                  <Words>{asnMessage}</Words>
                </p>
                {resources.asns.length === 0 ? (
                  <p className={noteText}>This account has no ASN records.</p>
                ) : (
                  // Fixed columns (DESIGN.md · Data table). The public id
                  // takes the rest from md, the status below it; Block and
                  // Delete stack in a table narrower than 24rem (a phone).
                  <Table className="table-fixed md:min-w-[38.5rem]">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-[7rem]">ASN</TableHead>
                        <TableHead className="hidden md:table-cell">
                          Public id
                        </TableHead>
                        <TableHead className="hidden w-[4rem] md:table-cell">
                          Revision
                        </TableHead>
                        <TableHead className="md:w-[7.75rem]">Status</TableHead>
                        <TableHead className="w-[6rem] text-right @min-[24rem]:w-[10.25rem]">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {resources.asns.map((asn) => (
                        <TableRow key={asn.id}>
                          <TableCell className="font-mono text-xs">
                            <Words className={cellWords}>
                              AS{asn.asNumber}
                            </Words>
                          </TableCell>
                          <TableCell className="hidden whitespace-normal font-mono text-xs break-all md:table-cell">
                            {asn.publicId}
                          </TableCell>
                          <TableCell className="hidden md:table-cell">
                            {asn.revision}
                          </TableCell>
                          <TableCell className="whitespace-normal">
                            <span>{asn.status}</span>
                            {asn.deletedAt ? (
                              <Words className="block text-xs text-muted-foreground">
                                Deleted {formatDate(asn.deletedAt)}
                              </Words>
                            ) : null}
                            {asn.moderationBlock ? (
                              <span className="block text-xs text-muted-foreground">
                                Blocked
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="text-right">
                            {asn.deletedAt ? null : (
                              <div className="flex flex-col items-end gap-1 @min-[24rem]:flex-row @min-[24rem]:justify-end @min-[24rem]:gap-2">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  type="button"
                                  disabled={
                                    asnBlockBusy ||
                                    asnDeleteBusy ||
                                    // An administrative write needs an active,
                                    // verified target, exactly like the delete.
                                    selected.status !== "active" ||
                                    !selected.emailVerifiedAt
                                  }
                                  onClick={() => openAsnBlock(asn)}
                                >
                                  {asn.moderationBlock ? "Unblock" : "Block"}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="text-destructive hover:text-destructive"
                                  type="button"
                                  disabled={
                                    asnDeleteBusy ||
                                    asnBlockBusy ||
                                    // An administrative write needs an active,
                                    // verified target, so a pending or disabled
                                    // account could only earn a 403 here.
                                    selected.status !== "active" ||
                                    !selected.emailVerifiedAt
                                  }
                                  onClick={() => openAsnDelete(asn)}
                                >
                                  Delete
                                </Button>
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>

              <div className="space-y-3">
                <h3 className={sectionLabel}>Prefixes and annotations</h3>
                <Words as="p" className={noteText}>
                  Editing here is audited and never publishes.{" "}
                  {adminPublishRequiredMessage}
                  {selected.status === "disabled"
                    ? " This account is disabled, so its annotations cannot be edited."
                    : null}
                </Words>
                {resources.prefixes.length === 0 ? (
                  <p className={noteText}>This account has no prefixes.</p>
                ) : (
                  // The gutter is held even before the box scrolls, so an edit
                  // row that adds a scrollbar never moves a column.
                  <div className="max-h-[520px] overflow-y-auto [scrollbar-gutter:stable]">
                    {/* Fixed columns, as the owner's list has them. */}
                    <Table className="table-fixed md:min-w-[31.5rem]">
                      {/* The edit row spans four columns; below md only
                          three are shown, so the one it would add is held at
                          no width and Location keeps its room. */}
                      <colgroup>
                        <col />
                        <col />
                        <col />
                        <col className="w-0 md:w-auto" />
                      </colgroup>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-[11rem]">Network</TableHead>
                          <TableHead className="hidden w-[6.5rem] md:table-cell">
                            ASN
                          </TableHead>
                          <TableHead>Location</TableHead>
                          <TableHead className="w-[4.75rem] text-right @min-[24rem]:w-[7.75rem]">
                            <span className="sr-only">Actions</span>
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {resources.prefixes.map((prefix) => {
                          const number = asnNumber(prefix.userAsnId);
                          return (
                            <Fragment key={prefix.id}>
                              <TableRow>
                                <TableCell className="whitespace-normal font-mono text-xs">
                                  <Cidr value={prefix.cidr} />
                                </TableCell>
                                <TableCell className="hidden md:table-cell font-mono text-xs">
                                  {number === null ? "—" : `AS${number}`}
                                </TableCell>
                                <TableCell className="whitespace-normal break-words">
                                  {describeLocation(prefix, {
                                    countries,
                                    cities: resources.cities,
                                    zipcodes: resources.zipcodes,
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
                                      aria-label={`Edit location of ${prefix.cidr}`}
                                      type="button"
                                      disabled={
                                        locationBusyId !== null ||
                                        !dictionariesReady ||
                                        // An administrative annotation write
                                        // requires an active target, so a disabled
                                        // account could only earn a 403 here.
                                        selected.status === "disabled"
                                      }
                                      onClick={() => edit(prefix)}
                                    >
                                      Edit
                                    </Button>
                                    {prefix.countryCode ? (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        className="text-muted-foreground hover:text-foreground"
                                        aria-label={`Clear location of ${prefix.cidr}`}
                                        type="button"
                                        disabled={
                                          locationBusyId !== null ||
                                          selected.status === "disabled"
                                        }
                                        heir={() => editOf(prefix.id)}
                                        onClick={() =>
                                          void writeLocation(prefix, {})
                                        }
                                      >
                                        Clear
                                      </Button>
                                    ) : null}
                                  </div>
                                </TableCell>
                              </TableRow>
                              {editingId === prefix.id ? (
                                <TableRow>
                                  <TableCell
                                    colSpan={4}
                                    className="whitespace-normal"
                                  >
                                    <form
                                      className={cn(
                                        ledgerCard,
                                        "my-1.5 space-y-3 p-4",
                                      )}
                                      onSubmit={(event) =>
                                        void saveLocation(event, prefix)
                                      }
                                    >
                                      <p className={noteText}>
                                        Only this account&apos;s own cities and
                                        zipcodes are offered. Choose “No country
                                        or region” to clear the whole location.
                                      </p>
                                      <LocationFields
                                        id={`admin-prefix-${prefix.id}`}
                                        countries={countries}
                                        cities={resources.cities}
                                        zipcodes={resources.zipcodes}
                                        value={draft}
                                        onChange={setDraft}
                                        disabled={locationBusyId !== null}
                                        withZipcode
                                      />
                                      <div className="flex gap-3">
                                        <Button
                                          type="submit"
                                          disabled={
                                            locationBusyId !== null ||
                                            !dictionariesReady
                                          }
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
                                          disabled={locationBusyId !== null}
                                          heir={() => editOf(prefix.id)}
                                          onClick={() => setEditingId(null)}
                                        >
                                          Cancel
                                        </Button>
                                      </div>
                                    </form>
                                  </TableCell>
                                </TableRow>
                              ) : null}
                            </Fragment>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>
            </>
          )}

          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{locationMessage}</Words>
          </p>

          <Dialog
            open={resetOpen}
            dismissible={!resetBusy}
            onOpenChange={(open, details) => {
              if (resetBusy && !open) {
                details.cancel();
                return;
              }
              setResetOpen(open);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Reset two-step verification</DialogTitle>
                <DialogDescription>
                  Only continue after verifying this person&apos;s identity by
                  another channel. Their authenticator, passkeys, recovery
                  codes, challenges and every session are removed and they must
                  bind a new factor. The account&apos;s status, role and email
                  do not change, and no password or MFA-bypassing session is
                  created.
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-3"
                onSubmit={(event) => void resetMfa(event)}
              >
                <div className="space-y-2">
                  <Label htmlFor="mfa-reset-reason">Reason</Label>
                  <Input
                    id="mfa-reset-reason"
                    name="reason"
                    required
                    maxLength={mfaResetNoteMax}
                    value={resetReason}
                    disabled={resetBusy}
                    onChange={(event) => setResetReason(event.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mfa-reset-verification">
                    How you verified their identity
                  </Label>
                  <Input
                    id="mfa-reset-verification"
                    name="verification"
                    required
                    maxLength={mfaResetNoteMax}
                    value={resetVerification}
                    disabled={resetBusy}
                    onChange={(event) =>
                      setResetVerification(event.target.value)
                    }
                  />
                </div>
                <p className={noteText}>
                  Both notes are stored with your account, this account and the
                  time in the audit record. The account is emailed a notice and
                  signed out everywhere, including on this page.
                </p>
                <DialogFooter>
                  <Button type="submit" disabled={resetBusy}>
                    {resetBusy ? <Spinner /> : null}
                    {resetBusy ? "Resetting…" : "Reset MFA"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={resetBusy}
                    onClick={() => setResetOpen(false)}
                  >
                    Cancel
                  </Button>
                </DialogFooter>
              </form>
              <p role="status" aria-live="polite" className={liveLine}>
                <Words>{resetMessage}</Words>
              </p>
            </DialogContent>
          </Dialog>

          <Dialog
            open={disableOpen}
            dismissible={!disableBusy}
            onOpenChange={(open, details) => {
              if (disableBusy && !open) {
                details.cancel();
                return;
              }
              setDisableOpen(open);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Disable this account</DialogTitle>
                <DialogDescription>
                  Its public feeds stop being served on the very next request —
                  both the <code>f_</code> link and the AS number address —
                  every session is revoked, and the account can no longer sign
                  in or change anything. The published version, every retained
                  version, every file and every annotation are kept: nothing is
                  deleted and nothing is republished. Enabling the account later
                  serves that same version again.
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-3"
                onSubmit={(event) => void disableAccount(event)}
              >
                <p className={noteText}>
                  The action is stored with your account, this account and the
                  time in the audit record. Only enabling the account again
                  reverses it, and you cannot disable your own account.
                </p>
                <DialogFooter>
                  <Button
                    type="submit"
                    variant="destructive"
                    disabled={disableBusy}
                  >
                    {disableBusy ? <Spinner /> : null}
                    {disableBusy ? "Disabling…" : "Disable account"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disableBusy}
                    onClick={() => setDisableOpen(false)}
                  >
                    Cancel
                  </Button>
                </DialogFooter>
              </form>
              <p role="status" aria-live="polite" className={liveLine}>
                <Words>{disableMessage}</Words>
              </p>
            </DialogContent>
          </Dialog>

          <Dialog
            open={enableOpen}
            dismissible={!enableBusy}
            onOpenChange={(open, details) => {
              if (enableBusy && !open) {
                details.cancel();
                return;
              }
              setEnableOpen(open);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Enable this account</DialogTitle>
                <DialogDescription>
                  The account becomes servable again on the very next request:
                  whatever it had already published is served again on both the{" "}
                  <code>f_</code> link and the AS number address, while an
                  account that never published keeps answering 404. Nothing is
                  regenerated, no version is created and the pointer does not
                  move, so annotations changed while it was disabled do not
                  reach the published file. An account that never verified its
                  email returns to <code>pending</code> instead of{" "}
                  <code>active</code>. If it signed up more than 30 days ago, it
                  is erased within the hour, unless the person asks for a new
                  verification email first.
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-3"
                onSubmit={(event) => void enableAccount(event)}
              >
                <p className={noteText}>
                  The action is stored with your account, this account and the
                  time in the audit record. It issues no session: the account
                  still signs in with its password and its second factor.
                </p>
                <DialogFooter>
                  <Button type="submit" disabled={enableBusy}>
                    {enableBusy ? <Spinner /> : null}
                    {enableBusy ? "Enabling…" : "Enable account"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={enableBusy}
                    onClick={() => setEnableOpen(false)}
                  >
                    Cancel
                  </Button>
                </DialogFooter>
              </form>
              <p role="status" aria-live="polite" className={liveLine}>
                <Words>{enableMessage}</Words>
              </p>
            </DialogContent>
          </Dialog>

          <Dialog
            open={asnDeleteTarget !== null}
            dismissible={!asnDeleteBusy}
            onOpenChange={(open, details) => {
              if (asnDeleteBusy && !open) {
                details.cancel();
                return;
              }
              if (!open) setAsnDeleteTarget(null);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  Delete AS{asnDeleteTarget?.asNumber ?? ""}
                </DialogTitle>
                <DialogDescription>
                  This record is soft-deleted: its <code>f_</code> link stops
                  being served on the very next request, and the AS number
                  address follows only when no other active account still
                  manages that number. The record, its prefixes, its versions,
                  its files and every annotation are kept and only the record is
                  marked deleted. Deleting it cannot be undone here, and adding
                  the number again while it is deleted is refused.
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-3"
                onSubmit={(event) => void deleteAsnRecord(event)}
              >
                <p className={noteText}>
                  The action is stored with your account, this account, the
                  record and the time in the audit record.
                </p>
                <DialogFooter>
                  <Button
                    type="submit"
                    variant="destructive"
                    disabled={asnDeleteBusy}
                  >
                    {asnDeleteBusy ? <Spinner /> : null}
                    {asnDeleteBusy ? "Deleting…" : "Delete record"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={asnDeleteBusy}
                    onClick={() => setAsnDeleteTarget(null)}
                  >
                    Cancel
                  </Button>
                </DialogFooter>
              </form>
              <p role="status" aria-live="polite" className={liveLine}>
                <Words>{asnDeleteMessage}</Words>
              </p>
            </DialogContent>
          </Dialog>

          <Dialog
            open={asnBlockTarget !== null}
            dismissible={!asnBlockBusy}
            onOpenChange={(open, details) => {
              if (asnBlockBusy && !open) {
                details.cancel();
                return;
              }
              if (!open) setAsnBlockTarget(null);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {asnBlockTarget?.blocked ? "Block" : "Unblock"} AS
                  {asnBlockTarget?.row.asNumber ?? ""}
                </DialogTitle>
                <DialogDescription>
                  {asnBlockTarget?.blocked
                    ? "This is a takedown, not a deletion. On the very next request the record's f_ link answers 404, and the AS number address follows only when no other active account still manages that number. The published pointer, every retained version, every file and every annotation are kept, and a generation already running finds its revision stale and publishes nothing."
                    : "Lifting the takedown publishes nothing of its own: no version is created and the pointer does not move. The f_ link serves the version the pointer already held again, and a record that never published keeps answering 404 there. The AS number address never reads the pointer — it keeps its own pre-existing behaviour and serves its file whenever the number still has an active owner. Annotations changed while it was blocked do not reach the published file."}
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-3"
                onSubmit={(event) => void setAsnBlock(event)}
              >
                <p className={noteText}>
                  The action is stored with your account, this account, the
                  record and the time in the audit record. It moves the
                  record&apos;s revision, so it takes effect on the next
                  request.
                </p>
                <DialogFooter>
                  <Button
                    type="submit"
                    variant={
                      asnBlockTarget?.blocked ? "destructive" : "default"
                    }
                    disabled={asnBlockBusy}
                  >
                    {asnBlockBusy ? <Spinner /> : null}
                    {asnBlockBusy
                      ? asnBlockTarget?.blocked
                        ? "Blocking…"
                        : "Unblocking…"
                      : asnBlockTarget?.blocked
                        ? "Block record"
                        : "Unblock record"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={asnBlockBusy}
                    onClick={() => setAsnBlockTarget(null)}
                  >
                    Cancel
                  </Button>
                </DialogFooter>
              </form>
              <p role="status" aria-live="polite" className={liveLine}>
                <Words>{asnBlockMessage}</Words>
              </p>
            </DialogContent>
          </Dialog>
        </section>
      ) : null}

      <Dialog
        open={deleteOpen}
        dismissible={!deleteBusy}
        onOpenChange={(open, details) => {
          if (deleteBusy && !open) {
            details.cancel();
            return;
          }
          setDeleteOpen(open);
        }}
      >
        <DialogContent
          // On cancel, leave default focus return to the Delete account button;
          // on success `selected` unmounts that section, so fall back to search.
          finalFocus={
            selected ? undefined : () => document.getElementById("user-search")
          }
        >
          <DialogHeader>
            <DialogTitle>Delete this account</DialogTitle>
            <DialogDescription>
              Its public links and AS number addresses stop working at once, and
              every session is signed out. After 30 days the account and
              everything in it is erased. It cannot be restored. To only block
              this person, use Disable account instead.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => void deleteAccount(event)}
          >
            <p className={noteText}>
              The deletion is recorded with your account and the time. You
              cannot delete your own account.
            </p>
            <DialogFooter>
              <Button type="submit" variant="destructive" disabled={deleteBusy}>
                {deleteBusy ? <Spinner /> : null}
                {deleteBusy ? "Deleting…" : "Delete account"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={deleteBusy}
                onClick={() => setDeleteOpen(false)}
              >
                Cancel
              </Button>
            </DialogFooter>
          </form>
          <p role="status" aria-live="polite" className={liveLine}>
            <Words>{deleteMessage}</Words>
          </p>
        </DialogContent>
      </Dialog>
    </section>
  );
}
