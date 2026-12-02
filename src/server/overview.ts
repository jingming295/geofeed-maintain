import "server-only";

import { cache } from "react";

import { cookies } from "next/headers";
import {
  PostgresOverview,
  pendingTarget,
  type OperatorLogEvent,
  type Overview,
  type OverviewAsn,
  type OverviewStrips,
} from "@/infra/db/overview";
import type { PendingDiffView } from "@/infra/db/pending-diff";
import {
  getIdentityStore,
  pendingDiffDependencies,
} from "@/server/identity/runtime";
import { identityCookieName } from "@/server/identity/http";

/*
 * The one server-side entry both `/app` and the `(app)` layout use to read the
 * overview aggregate. The token is taken from the same cookie the page gate
 * (`requireAppPage`) already validated; every query inside re-checks the
 * session in its own authorized transaction, so this helper grants nothing on
 * its own. Wrapped in React's `cache()` so a navigation that renders the
 * layout and the page deduplicates to one aggregate read per request per
 * token instead of running the aggregation twice.
 */
export const loadOverview = cache(async (): Promise<Overview> => {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  return new PostgresOverview(getIdentityStore()).list(token);
});

/*
 * Story 8.6: what the sentence tail counts and the Pending diff card shows.
 * `drafts` is the cheap mark over non-blocked records (a blocked record shows
 * no card and no Publish, so it cannot "wait"); `diff` is the precise read for
 * one record — the first pending, else the most recent publish for the quiet
 * "Last publish" card. `failed` means the diff read itself errored: the page
 * degrades to a sanitized line and never to fake `+0 −0` numbers.
 */
export type OverviewPending = {
  drafts: number;
  diff: PendingDiffView | null;
  /** The first pending record's id, when the card answers a waiting draft. */
  asnId: string | null;
  failed: boolean;
};

/*
 * The waiting drafts the card can flip through, as AS numbers in aggregate
 * order (story 8.6 follow-up: the "1 of K" note is user-switchable — a plain
 * link with `?draft=<asn>` re-renders the chosen record's diff server-side).
 */
export type WaitingDrafts = { asNumbers: number[]; selected: number | null };

/*
 * The `/app` page read (story 8.4): the aggregate plus per-ASN address strips.
 * The layout keeps `loadOverview()` — the strip payload is page-only. If the
 * strips statement fails while the aggregate still answers, the page degrades
 * row by row (`strips: null`) instead of losing the sentence and the row
 * metadata; only a total failure reaches the caller. Story 8.6 adds the
 * pending-diff read after the aggregate, as a second authorized transaction —
 * serial on purpose (an internal tool can afford the snapshot seam) so the
 * diff never rides the aggregate's connection.
 */
export type OverviewPageData = {
  totals: Overview["totals"];
  asns: (OverviewAsn & { strips: OverviewStrips | null })[];
  pending: OverviewPending;
  waitingDrafts: WaitingDrafts;
};

/*
 * Cached per request like `loadOverview`: the aggregate and strips statement
 * run once per navigation however many components await it, keyed by the
 * `?draft=` argument as well.
 */
export const loadOverviewWithStrips = cache(
  async (preferredDraft?: string): Promise<OverviewPageData> => {
    const token = (await cookies()).get(identityCookieName)?.value ?? "";
    const overview = new PostgresOverview(getIdentityStore());
    let asns: (OverviewAsn & { strips: OverviewStrips | null })[];
    let totals: Overview["totals"];
    try {
      const withStrips = await overview.listWithStrips(token);
      totals = withStrips.totals;
      asns = withStrips.asns;
    } catch {
      const base = await overview.list(token);
      totals = base.totals;
      asns = base.asns.map((asn) => ({ ...asn, strips: null }));
    }

    // The cheap marks above pick the one record worth the precise read. Blocked
    // records never become the target (they show no card at all), and when
    // nothing waits the read still serves the quiet card's published preview —
    // the precise diff itself only runs inside `get`, and only for a hit.
    const target = pendingTarget(asns, preferredDraft);
    const waiting = asns.filter((asn) => !asn.blocked && asn.pending);
    const waitingDrafts: WaitingDrafts = {
      asNumbers: waiting.map((asn) => asn.asNumber),
      selected: waiting.some((asn) => asn.id === target.asnId)
        ? (waiting.find((asn) => asn.id === target.asnId)?.asNumber ?? null)
        : null,
    };
    let pending: OverviewPending = {
      drafts: target.drafts,
      diff: null,
      asnId: null,
      failed: false,
    };
    if (target.asnId) {
      try {
        pending = {
          drafts: target.drafts,
          diff: await pendingDiffDependencies().diff.get(token, target.asnId),
          asnId: target.asnId,
          failed: false,
        };
      } catch {
        pending = {
          drafts: target.drafts,
          diff: null,
          asnId: null,
          failed: true,
        };
      }
    }
    return { totals, asns, pending, waitingDrafts };
  },
);

/*
 * Story 8.8: the Operator log's own read, assembled beside the aggregate in
 * the same page. It runs in its own authorized transaction (Design Notes: the
 * simplest composition that keeps the token-derived ownership), so a failure
 * here degrades only the log column to a sanitized line — the sentence, the
 * strips and the card are already rendered from their own reads.
 */
export type OperatorLogView = {
  events: OperatorLogEvent[];
  /** The log read itself failed: a sanitized line, never invented events. */
  failed: boolean;
};

export const loadOperatorLog = cache(async (): Promise<OperatorLogView> => {
  const token = (await cookies()).get(identityCookieName)?.value ?? "";
  try {
    return {
      events: await new PostgresOverview(getIdentityStore()).operatorLog(token),
      failed: false,
    };
  } catch {
    return { events: [], failed: true };
  }
});
