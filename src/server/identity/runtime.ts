import "server-only";

import { createPostgresPool } from "@/infra/db/client";
import { PostgresIdentityStore } from "@/infra/db/identity-store";
import { readIdentityRuntimeConfig } from "./config";
import {
  PostgresCredentials,
  readIdentityRateLimits,
} from "@/infra/db/identity-credentials";
import { readMailKeys } from "@/infra/mail/crypto";
import { readSourceConfig } from "./password-http";
import { PostgresMfa } from "@/infra/db/identity-mfa";
import { readMfaKeys } from "@/infra/security/totp";
import { PostgresPasskey } from "@/infra/db/identity-passkey";
import { readPasskeyConfig } from "@/infra/security/passkey";
import { PostgresUserAsns } from "@/infra/db/user-asns";
import { PostgresPrefixes } from "@/infra/db/prefixes";
import { PostgresStripPrefix } from "@/infra/db/strip-prefix";
import { PostgresLocations } from "@/infra/db/locations";
import { PostgresAdmin } from "@/infra/db/admin";
import { PostgresDictionary } from "@/infra/db/dictionary";
import { PostgresEmailSettings } from "@/infra/db/email-settings";
import { PostgresPublicPagesSettings } from "@/infra/db/public-pages-settings";
import {
  IsoCodesReleaseSource,
  readIsoCodesConfig,
} from "@/infra/iso-codes/release";
import { PostgresAccount } from "@/infra/db/account";
import { PostgresPublication } from "@/infra/db/publication";
import { PostgresFeedJobs } from "@/infra/db/feed-jobs";
import { PostgresFeedHistory } from "@/infra/db/feed-history";
import { PostgresPendingDiff } from "@/infra/db/pending-diff";
import { PostgresDraftMark } from "@/infra/db/draft-mark";
import { PostgresPrefixSync } from "@/infra/db/prefix-sync";
import { PostgresFeedSource } from "@/infra/db/feed-source";
import {
  OverviewFailureTracker,
  PostgresPrefixOverviews,
  RecordingPrefixLookup,
  prefixOverviewRefreshBudgetMs,
  refreshPrefixOverviews,
} from "@/infra/db/prefix-overviews";
import {
  RipePrefixOverview,
  defaultRipeOverviewUrl,
} from "@/infra/ripe/prefix-overview";
import {
  RipeAnnouncedPrefixes,
  readAnnouncedPrefixesConfig,
} from "@/infra/ripe/announced-prefixes";
import { readRipeSourceApp, ripeGate } from "@/infra/ripe/gate";
import { PostgresTaskLimiter } from "@/infra/db/rate-limit";
import { createFeedAnchorSigner } from "@/infra/security/anchor";
import { FileFeedStore } from "@/infra/feed-store/file-store";
import { feedStorageRoot } from "@/infra/feed-store/root";
import { getConfig } from "@/server/config";

let runtime: PostgresIdentityStore | undefined;
let pool: ReturnType<typeof createPostgresPool> | undefined;
// The single-flight connections of prefix syncs. A sync holds one for its whole
// run, registry call included, so they come from a pool of their own and can
// never use up the one every page reads through.
let syncLocks: ReturnType<typeof createPostgresPool> | undefined;
const syncLockConnections = 8;
// Process-wide bounded memory of wide prefixes whose overview lookups recently
// failed or timed out, shared across sync requests so persistent timeouts do
// not starve healthy wide prefixes on subsequent syncs.
let overviewFailures: OverviewFailureTracker | undefined;

export function getIdentityStore(): PostgresIdentityStore {
  if (runtime) return runtime;
  const config = readIdentityRuntimeConfig();
  pool = createPostgresPool(config.postgres);
  runtime = new PostgresIdentityStore(pool, config.lifetimes);
  return runtime;
}

/**
 * The shared pool behind the identity runtime. The store is established
 * first — the pool is a side effect of that assignment — so callers never
 * lean on a non-null assertion over module state.
 */
export function getPool(): NonNullable<typeof pool> {
  getIdentityStore();
  if (!pool) throw new Error("The identity runtime pool is not available.");
  return pool;
}

export function identityDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    store: getIdentityStore(),
    origin: config.origin,
    secure: process.env.NODE_ENV === "production",
  };
}

export function passwordDependencies() {
  const config = readIdentityRuntimeConfig();
  const keys = readMailKeys();
  const source = readSourceConfig();
  const limits = readIdentityRateLimits();
  const store = getIdentityStore();
  return {
    credentials: new PostgresCredentials(
      pool!,
      store,
      {
        keys,
        origin: config.origin,
      },
      limits,
    ),
    origin: config.origin,
    secure: process.env.NODE_ENV === "production",
    source,
  };
}

export function mfaDependencies() {
  const config = readIdentityRuntimeConfig();
  const keys = readMfaKeys();
  const source = readSourceConfig();
  const limits = readIdentityRateLimits();
  const store = getIdentityStore();
  // Reuse the shared PG limiter; MFA does not enqueue mail or require SMTP.
  const limiter = new PostgresCredentials(
    pool!,
    store,
    {
      keys,
      origin: config.origin,
    },
    limits,
  );
  return {
    mfa: new PostgresMfa(pool!, store, keys, limiter),
    origin: config.origin,
    secure: config.origin.startsWith("https:"),
    source,
  };
}

export function passkeyDependencies() {
  const config = readPasskeyConfig();
  const base = mfaDependencies();
  const keys = readMfaKeys();
  const limits = readIdentityRateLimits();
  const limiter = new PostgresCredentials(
    pool!,
    getIdentityStore(),
    {
      keys,
      origin: config.origin,
    },
    limits,
  );
  return {
    ...base,
    mfa: new PostgresPasskey(pool!, getIdentityStore(), keys, limiter, config),
  };
}

// The account page's session sign-outs (story 9.3) take the same store: the
// token decides whose sessions end, re-checked inside the authorized write.
export function sessionDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    account: new PostgresAccount(getIdentityStore()),
    origin: config.origin,
  };
}

// Catalog entries reuse the identity runtime's store and pool; the store alone
// decides ownership, so there is no second authorization path.
export function catalogDependencies() {
  const config = readIdentityRuntimeConfig();
  const store = getIdentityStore();
  return {
    asns: new PostgresUserAsns(store),
    prefixes: new PostgresPrefixes(store),
    strips: new PostgresStripPrefix(store),
    origin: config.origin,
  };
}

// Admin entries take the same store: `administrative: true` makes the store
// re-check the platform_admin capability from the users row on every request.
// Mail keys and origin are needed only by the MFA reset, which queues the
// target's notice through the same encrypted outbox as the other identity mail,
// so they are read on demand instead of on every directory read.
export function adminDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    admin: new PostgresAdmin(getIdentityStore(), () => ({
      keys: readMailKeys(),
      origin: config.origin,
    })),
    origin: config.origin,
  };
}

// The ISO 3166 dictionary sync (epic 10, story 1) takes the same store:
// `administrative: true` re-checks the platform_admin capability in every one of
// its transactions. The iso-codes client is built on demand, after that check,
// so the page's read of the version needs no upstream configuration and an
// unauthorized caller cannot learn whether `ISO_CODES_URL` is valid.
export function dictionaryDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    dictionary: new PostgresDictionary(
      getIdentityStore(),
      () => new IsoCodesReleaseSource(readIsoCodesConfig()),
    ),
    origin: config.origin,
  };
}

// The site's email settings (ticket 9). The password is encrypted with the mail
// keys the identity mail already uses, and a save counts its tries through the
// credentials adapter. Where the tries come from is read only by a save, so a
// wrong source setting cannot keep the page from showing what is saved.
export function emailSettingsDependencies() {
  const config = readIdentityRuntimeConfig();
  const mail = { keys: readMailKeys(), origin: config.origin };
  const store = getIdentityStore();
  return {
    settings: new PostgresEmailSettings(
      pool!,
      store,
      new PostgresCredentials(pool!, store, mail),
      mail,
    ),
    origin: config.origin,
    source: readSourceConfig,
  };
}

// The switch behind the public pages (epic 11), as the Settings page reads and
// sets it. The pages themselves read it through `loadPublicSite`.
export function publicPagesSettingsDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    settings: new PostgresPublicPagesSettings(getIdentityStore()),
    origin: config.origin,
  };
}

// Location entries take the same store for owner-scoped writes and the pool for
// the session-free public dictionaries.
export function locationDependencies() {
  const config = readIdentityRuntimeConfig();
  const store = getIdentityStore();
  return {
    locations: new PostgresLocations(store, pool!),
    origin: config.origin,
  };
}

// Public feed reads are the only session-free surface with a database gate: the
// reader is anonymous, so no token is verified and the pool is used directly.
// The file root is configuration, never request input.
export function publicationDependencies() {
  getIdentityStore(); // Establish the shared pool before borrowing it.
  return {
    feeds: new PostgresPublication(pool!),
    files: new FileFeedStore(getConfig().feedStorageDir),
  };
}

// Generation clicks take the owner-scoped job store; the anchor is signed with
// the same server secret the session cookie is encrypted with, so a stale tab's
// anchor can be refused instead of trusted. Every click counts on its account's
// request budget, and one that inserts a new job is charged to its account's
// publish budget in the same shared rate counter, inside the enqueue transaction.
export function feedJobDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    jobs: new PostgresFeedJobs(getIdentityStore()),
    anchors: createFeedAnchorSigner(getConfig().sessionSecret),
    origin: config.origin,
    // The shared counter, per account; needs the pool only.
    limiter: new PostgresTaskLimiter(getPool()),
  };
}

// Version history takes the same owner-scoped store: the token decides whose
// record is listed or restored, never the URL. Reads need no origin, the restore
// write does, so both values travel together.
export function feedHistoryDependencies() {
  const config = readIdentityRuntimeConfig();
  return {
    history: new PostgresFeedHistory(getIdentityStore()),
    origin: config.origin,
  };
}

// The Overview page's pending-diff read (story 8.6): the same owner-scoped
// store, the shared pool behind the generator's session-free source, and the
// same immutable tree the public read serves published bytes from.
export function pendingDiffDependencies() {
  return {
    diff: new PostgresPendingDiff(
      getIdentityStore(),
      getPool(),
      new FileFeedStore(getConfig().feedStorageDir),
    ),
  };
}

// One explicit registry refresh of a record the token owns. The record lock and the
// bounded upstream call are the store's own business, so the composition of the
// owner-scoped store, its single-flight connection and the RIPE client lives here:
// neither adapter knows about the other's configuration.
export function prefixSyncDependencies() {
  const config = readIdentityRuntimeConfig();
  const store = getIdentityStore(); // Establish the shared pool before borrowing it.
  const registry = readAnnouncedPrefixesConfig();
  // Both RIPE clients share the app's gate and name themselves the same way.
  const upstream = { gate: ripeGate("app"), sourceApp: readRipeSourceApp() };
  syncLocks ??= createPostgresPool(config.postgres, {
    max: syncLockConnections,
  });
  overviewFailures ??= new OverviewFailureTracker();
  const overviews = new PostgresPrefixOverviews(pool!, overviewFailures);
  // The versions the public link serves. The root comes from the shared rule and
  // not from `getConfig()`: a sync needs no `SESSION_SECRET`.
  const mark = new PostgresDraftMark(
    pool!,
    new FileFeedStore(feedStorageRoot()),
  );
  return {
    sync: new PostgresPrefixSync(
      store,
      new RipeAnnouncedPrefixes({ ...registry, ...upstream }),
      pool!,
      syncLocks,
    ),
    origin: config.origin,
    // Charged to the account right before the registry call, in a transaction
    // on the single-flight connection; the request count uses the pool.
    limiter: new PostgresTaskLimiter(pool!),
    settleDraft: async (asnId: string) => {
      await refreshPrefixOverviews(
        new PostgresFeedSource(pool!),
        new RecordingPrefixLookup(
          // One attempt each: the budget below is short and a miss is harmless.
          new RipePrefixOverview({
            url: defaultRipeOverviewUrl,
            timeoutMs: registry.timeoutMs,
            maxRetry: 1,
            ...upstream,
          }),
          overviews,
        ),
        overviews,
        asnId,
        AbortSignal.timeout(prefixOverviewRefreshBudgetMs),
      );
      return mark.settle(asnId);
    },
  };
}

export async function closeIdentityRuntime(): Promise<void> {
  await Promise.all([pool?.end(), syncLocks?.end()]);
  pool = undefined;
  syncLocks = undefined;
  overviewFailures = undefined;
  runtime = undefined;
}
