import { createHash, randomUUID } from "node:crypto";
import type {
  FeedGenerator,
  FeedSource,
  FeedSourceRecord,
  GeneratedFeed,
  PrefixLookup,
  PrefixOverview,
} from "../ports/generator";
import type { FeedJobClaim, FeedJobQueue } from "../ports/jobs";
import type { FeedVersionWriter } from "../ports/store";
import { clean } from "../domain/feed";
import { UpstreamUnavailable, type FeedJobFailureCode } from "../domain/job";

// The CSV contract is the legacy one: five columns, CRLF, a `/24` split for IPv4
// and IPv6 verbatim (AD-12 keeps the existing algorithm until it is replaced on
// purpose, not by accident).
export const maxFeedLines = 200_000;
export const minIpv4Mask = 8;

export type FeedBuildFailureCode =
  | "max_lines_exceeded"
  | "prefix_too_broad"
  | "invalid_prefix";

/**
 * A deterministic feed-calculation error with a stable, prefix-free business
 * code so callers such as `draft-mark.ts` can log what failed without leaking
 * any prefix text. Remains a plain `Error` (not `UpstreamUnavailable`), so the
 * publish worker keeps recording it as `generation_failed`.
 */
export class FeedBuildFailure extends Error {
  constructor(
    readonly code: FeedBuildFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "FeedBuildFailure";
  }
}

/** How much of the budget is kept for the finish transaction and the file. */
export const feedCommitMarginMs = 2_000;

function ipv4ToNumber(ip: string): number {
  const raw = ip.split(".");
  if (
    raw.length !== 4 ||
    raw.some((part) => !/^(?:0|[1-9][0-9]{0,2})$/.test(part))
  )
    throw new FeedBuildFailure("invalid_prefix", "Invalid IPv4 address.");
  const parts = raw.map(Number);
  if (parts.some((part) => part > 255))
    throw new FeedBuildFailure("invalid_prefix", "Invalid IPv4 address.");
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

/** An IPv6 address as its 128 bits; `::` fills the missing groups with zeros. */
function ipv6ToNumber(ip: string): bigint {
  const halves = ip.split("::");
  if (halves.length > 2)
    throw new FeedBuildFailure("invalid_prefix", `Invalid IPv6 address: ${ip}`);
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = [...head];
  if (halves.length === 2)
    groups.push(...Array(8 - head.length - tail.length).fill("0"), ...tail);
  if (groups.length !== 8)
    throw new FeedBuildFailure("invalid_prefix", `Invalid IPv6 address: ${ip}`);
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group))
      throw new FeedBuildFailure(
        "invalid_prefix",
        `Invalid IPv6 address: ${ip}`,
      );
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

/** Both families reduce to one integer, so containment needs one rule. */
function addressBits(ip: string): bigint {
  return ip.includes(":") ? ipv6ToNumber(ip) : BigInt(ipv4ToNumber(ip));
}

/**
 * A cidr's family, mask and address bits; `null` for anything malformed, an
 * address with bits set right of its mask included: that is not a network.
 */
export function parseCidr(
  cidr: string,
): { ipv6: boolean; mask: number; bits: bigint } | null {
  const parts = cidr.split("/");
  if (parts.length !== 2) return null;
  const [ip, maskText] = parts;
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(maskText)) return null;
  const ipv6 = ip.includes(":");
  const mask = Number(maskText);
  if (mask > (ipv6 ? 128 : 32)) return null;
  try {
    const bits = addressBits(ip);
    if (bits !== networkBits(bits, mask, ipv6)) return null;
    return { ipv6, mask, bits };
  } catch {
    return null;
  }
}

/** The address bits with everything past `mask` cleared. */
export function networkBits(bits: bigint, mask: number, ipv6: boolean): bigint {
  const width = ipv6 ? 128 : 32;
  return (
    bits & (((1n << BigInt(width)) - 1n) ^ ((1n << BigInt(width - mask)) - 1n))
  );
}

/*
 * A feed compares every prefix with every other a few times over, and parsing both
 * sides again each time was nearly all the work: over six seconds for a thousand
 * prefixes, and every sync works a feed out in the app's own process. So each text
 * is parsed once and remembered, up to a limit; a full memory starts over empty.
 */
const maxParsedCidrs = 20_000;
const parsedCidrs = new Map<string, ReturnType<typeof parseCidr>>();

function parsedCidr(cidr: string): ReturnType<typeof parseCidr> {
  let parsed = parsedCidrs.get(cidr);
  if (parsed === undefined) {
    parsed = parseCidr(cidr);
    if (parsedCidrs.size >= maxParsedCidrs) parsedCidrs.clear();
    parsedCidrs.set(cidr, parsed);
  }
  return parsed;
}

/**
 * `child` lies strictly inside `parent`; both must be the same family — an IPv4
 * prefix never contains an IPv6 one or the reverse.
 */
function isSubnet(child: string, parent: string): boolean {
  const c = parsedCidr(child);
  const p = parsedCidr(parent);
  if (!c || !p || c.ipv6 !== p.ipv6 || p.mask >= c.mask) return false;
  return (
    networkBits(c.bits, p.mask, c.ipv6) === networkBits(p.bits, p.mask, p.ipv6)
  );
}

/**
 * Related prefixes that could be another AS announcing part of `prefix`:
 * strictly more-specific sub-prefixes of an IPv4 `prefix`, `/24` or broader,
 * outside the record's own annotated children. IPv6 is published verbatim and
 * the IPv4 split works in `/24`s, so nothing else can change a line.
 * Less-specific covering parents (e.g. a foreign `/21` over an owned `/22`),
 * equal, disjoint, IPv6, `/25`+ and malformed entries are ignored so they
 * neither trigger extra RIPE lookups nor block the owned prefix.
 */
export function foreignRelatedCandidates(
  prefix: string,
  relatedPrefixes: readonly string[],
  annotatedCidrs: readonly string[] = [],
): string[] {
  if (relatedPrefixes.length === 0 || prefix.includes(":")) return [];
  const parsed = parsedCidr(prefix);
  if (!parsed || parsed.ipv6 || parsed.mask >= 24) return [];
  const children = annotatedCidrs.filter(
    (candidate) => candidate !== prefix && isSubnet(candidate, prefix),
  );
  return relatedPrefixes.filter(
    (candidate) =>
      isSubnet(candidate, prefix) &&
      Number(candidate.split("/")[1]) <= 24 &&
      !children.some(
        (child) => candidate === child || isSubnet(candidate, child),
      ),
  );
}

/**
 * One IPv4 prefix as `/24`s, the unit the legacy feed publishes. A prefix that is
 * already `/24` or longer stays as it is; anything broader than `minIpv4Mask` is
 * refused instead of being expanded into millions of lines.
 */
function split24(prefix: string): string[] {
  const [ip, maskText] = prefix.split("/");
  const mask = Number(maskText);
  if (!Number.isInteger(mask) || mask < 0 || mask > 32)
    throw new FeedBuildFailure(
      "invalid_prefix",
      `Invalid IPv4 prefix: ${prefix}`,
    );
  if (mask >= 24) return [prefix];
  if (mask < minIpv4Mask)
    throw new FeedBuildFailure(
      "prefix_too_broad",
      `Prefix too broad to expand: ${prefix}`,
    );
  const start = ipv4ToNumber(ip);
  const count = 2 ** (24 - mask);
  const result: string[] = [];
  for (let index = 0; index < count; index++) {
    const address = (start + index * 256) >>> 0;
    result.push(
      `${(address >>> 24) & 255}.${(address >>> 16) & 255}.${(address >>> 8) & 255}.0/24`,
    );
  }
  return result;
}

async function overviewOf(
  resource: string,
  lookup: PrefixLookup,
  signal: AbortSignal,
  cache: Map<string, PrefixOverview>,
): Promise<PrefixOverview> {
  const cached = cache.get(resource);
  if (cached) return cached;
  const overview = await lookup.overview(resource, signal);
  cache.set(resource, overview);
  return overview;
}

/*
 * How many RIPE answers are read at once. Asked one after another, a record
 * of a few dozen prefixes spent most of a publish waiting (about 17 s for 42
 * answers); a handful at a time stays polite to RIPE Stat.
 */
const lookupConcurrency = 6;

/**
 * Reads every overview `expand` is going to ask for into the cache, a few at a
 * time: first the record's own IPv4 prefixes, then the related prefixes each
 * one consults — the same filter `expand` applies, so nothing extra is asked.
 * `expand` then finds every answer cached, and its output cannot differ from a
 * one-by-one run: only the order of the network reads changed.
 */
async function prefetchOverviews(
  annotatedCidrs: string[],
  lookup: PrefixLookup,
  signal: AbortSignal,
  cache: Map<string, PrefixOverview>,
): Promise<void> {
  const readAll = async (resources: string[]) => {
    const queue = [...new Set(resources)].filter((r) => !cache.has(r));
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        signal.throwIfAborted();
        await overviewOf(next, lookup, signal, cache);
      }
    };
    await Promise.all(Array.from({ length: lookupConcurrency }, worker));
  };
  await readAll(annotatedCidrs);
  const related: string[] = [];
  for (const prefix of annotatedCidrs)
    related.push(
      ...foreignRelatedCandidates(
        prefix,
        cache.get(prefix)?.relatedPrefixes ?? [],
        annotatedCidrs,
      ),
    );
  await readAll(related);
}

type Split = { prefix: string; sourcePrefix: string };

/**
 * The legacy expansion, recursively: a prefix's own children are expanded first
 * and their /24s are excluded from the parent's range, and a /24 whose RIPE
 * origin is another AS is excluded as well. Both exclusions are why a public
 * feed never claims a network that is announced by someone else.
 */
async function expand(
  prefix: string,
  asNumber: string,
  annotatedCidrs: string[],
  lookup: PrefixLookup,
  signal: AbortSignal,
  cache: Map<string, PrefixOverview>,
): Promise<Split[]> {
  signal.throwIfAborted();
  const children = annotatedCidrs.filter(
    (candidate) => candidate !== prefix && isSubnet(candidate, prefix),
  );
  const overview = await overviewOf(prefix, lookup, signal, cache);
  const blocked: string[] = [];
  for (const related of foreignRelatedCandidates(
    prefix,
    overview.relatedPrefixes,
    annotatedCidrs,
  )) {
    const relatedOverview = await overviewOf(related, lookup, signal, cache);
    if (relatedOverview.originAsn && relatedOverview.originAsn !== asNumber)
      blocked.push(related);
  }
  const result: Split[] = [];
  for (const child of children)
    result.push(
      ...(await expand(child, asNumber, annotatedCidrs, lookup, signal, cache)),
    );
  const subnets = split24(prefix);
  for (const [index, subnet] of subnets.entries()) {
    // The budget is checked during the long loop, not only between prefixes.
    if ((index & 0xff) === 0) signal.throwIfAborted();
    // A /24 that *is* one of our own children is the child's line, not this
    // prefix's: the more specific annotation owns the overlap (AD-12 forbids a
    // parent location covering a child).
    if (children.some((child) => subnet === child || isSubnet(subnet, child)))
      continue;
    if (blocked.some((block) => subnet === block || isSubnet(subnet, block)))
      continue;
    result.push({ prefix: subnet, sourcePrefix: prefix });
  }
  return [...new Map(result.map((item) => [item.prefix, item])).values()];
}

/**
 * Source rows to CSV lines. Only annotated rows take part: for IPv4 a parent is
 * expanded to `/24`s and its children's `/24`s are left to the children, while
 * `/25`+ exceptions stand alongside their covering `/24`. IPv6 rows are
 * published verbatim (both parent and more specific child prefixes are kept),
 * relying on RFC 8805 longest-prefix match so children override their own range
 * without leaving the rest of the parent unannotated. The order follows the
 * source (PostgreSQL CIDR order) and no prefix is printed twice.
 */
export async function buildFeedLines(
  source: FeedSourceRecord,
  lookup: PrefixLookup,
  signal: AbortSignal,
): Promise<string[]> {
  const rows = source.rows;
  const byCidr = new Map(rows.map((row) => [row.cidr, row]));
  const annotatedCidrs = rows
    .map((row) => row.cidr)
    .filter((cidr) => !cidr.includes(":"));
  const cache = new Map<string, PrefixOverview>();
  await prefetchOverviews(annotatedCidrs, lookup, signal, cache);
  const lines: string[] = [];
  const emitted = new Set<string>();
  for (const row of rows) {
    signal.throwIfAborted();
    const ipv6 = row.cidr.includes(":");
    // IPv4: a row inside a wider one is emitted by that row's expansion, with
    // this row's own location, so it is not a line of its own. IPv6: every
    // annotated prefix is emitted verbatim (both parent and child), relying on
    // RFC 8805 longest-prefix match so the parent still covers the unsplit rest.
    const superseded =
      !ipv6 &&
      rows.some(
        (other) => other.cidr !== row.cidr && isSubnet(row.cidr, other.cidr),
      );
    if (superseded) continue;
    const splits = ipv6
      ? [{ prefix: row.cidr, sourcePrefix: row.cidr }]
      : await expand(
          row.cidr,
          source.asNumber,
          annotatedCidrs,
          lookup,
          signal,
          cache,
        );
    for (const split of splits) {
      const location = byCidr.get(split.sourcePrefix);
      // Every split names the annotated row it came from, so this is a defect
      // rather than a gap; skipping it keeps a wrong location out of the feed.
      if (!location) continue;
      if (emitted.has(split.prefix)) continue;
      emitted.add(split.prefix);
      lines.push(
        [
          split.prefix,
          clean(location.countryCode),
          clean(location.region),
          clean(location.city),
          clean(location.postal),
        ].join(","),
      );
      if (lines.length > maxFeedLines)
        throw new FeedBuildFailure(
          "max_lines_exceeded",
          `Feed exceeds ${maxFeedLines} lines; check for overly broad prefixes.`,
        );
    }
  }
  return lines;
}

/**
 * The legacy five-column generator behind the `FeedGenerator` port. It refuses
 * to produce an empty artefact: a feed with no line is "nothing to publish",
 * and a zero-byte publication would read as a live feed to every consumer.
 */
export class LegacyFeedGenerator implements FeedGenerator {
  async build(
    source: FeedSourceRecord,
    lookup: PrefixLookup,
    signal: AbortSignal,
  ): Promise<GeneratedFeed> {
    const lines = await buildFeedLines(source, lookup, signal);
    if (lines.length === 0)
      throw new Error("Feed has no lines: no live prefix has a country yet.");
    return {
      bytes: Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8"),
      lineCount: lines.length,
    };
  }
}

export type GenerateDependencies = {
  queue: FeedJobQueue;
  source: FeedSource;
  generator: FeedGenerator;
  lookup: PrefixLookup;
  files: FeedVersionWriter;
};

export type FeedJobOutcome =
  | { state: "idle" }
  | { state: "succeeded"; versionId?: string }
  | { state: "failed"; failureCode: FeedJobFailureCode }
  /** Another attempt owns the job, or its outcome could not be read back. */
  | { state: "abandoned" };

/**
 * Runs one claimed job to a terminal state. The budget is the job's own deadline:
 * the work is aborted with `feedCommitMarginMs` to spare, and the finish itself
 * re-checks the database clock under a lock, so a late result can never be
 * recorded as a success.
 *
 * The lease is renewed while this runs, at a quarter of the window the claim
 * itself took. A run that takes longer than one lease therefore keeps the job it
 * claimed; a run that stops renewing (a killed worker) hands it to the next claim
 * long before the deadline. If a renewal comes back empty another attempt owns
 * the job now, so the work is aborted rather than finished: its result would be
 * refused anyway.
 *
 * Publishing happens inside `queue.complete`, in the same transaction that
 * records the version: this function never touches the public pointer itself.
 */
export async function runClaimedFeedJob(
  dependencies: GenerateDependencies,
  claim: FeedJobClaim,
): Promise<FeedJobOutcome> {
  const remaining = claim.deadlineAt.getTime() - Date.now();
  // The queue wait already spent the budget: fail the attempt before touching
  // the source or the network, so nothing can be produced for a job that cannot
  // be recorded as a success.
  if (remaining <= feedCommitMarginMs) {
    const failed = await dependencies.queue.fail(claim, "deadline_exceeded");
    return failed
      ? { state: "failed", failureCode: "deadline_exceeded" }
      : { state: "abandoned" };
  }
  const budget = AbortSignal.timeout(remaining - feedCommitMarginMs);
  const lost = new AbortController();
  const signal = AbortSignal.any([budget, lost.signal]);
  // Ends the run's lookups once the run is over: one failed lookup ends it while
  // its other readers are still going, and they would keep taking slots other
  // jobs wait for. Kept out of `signal`, which decides the failure code.
  const over = new AbortController();
  // A quarter of the lease this claim actually took, with a floor that keeps a
  // one-second lease renewable several times inside its own window: a timer that
  // fires as late as the lease itself ends would renew a lease that has already
  // lapsed.
  const heartbeat = setInterval(
    () => {
      void dependencies.queue
        .renew(claim)
        .then((lease) => {
          if (lease === null) lost.abort();
        })
        // A renewal that failed to reach the database is not proof that the job
        // was taken over; the next tick tries again and the finish re-checks.
        .catch(() => undefined);
    },
    Math.max(250, Math.round((claim.leaseUntil.getTime() - Date.now()) / 4)),
  );
  heartbeat.unref?.();
  let versionId: string | undefined;
  try {
    const source = await dependencies.source.load(claim.userAsnId);
    const generated = await dependencies.generator.build(
      source,
      dependencies.lookup,
      AbortSignal.any([signal, over.signal]),
    );
    signal.throwIfAborted();
    const id = randomUUID();
    const contentSha256 = createHash("sha256")
      .update(generated.bytes)
      .digest("hex");
    // Red-team E6-F5: identical bytes must not open a new version. The
    // pre-check is lock-free and cheap; `completeUnchanged` re-decides under
    // the record lock with the publish path's full re-checks, so a pointer
    // that moved in between fails the job `stale` instead of hiding a change.
    const servedSha = await dependencies.queue.currentContentSha(
      claim.userAsnId,
    );
    if (servedSha === contentSha256) {
      const unchanged = await dependencies.queue.completeUnchanged(
        claim,
        contentSha256,
      );
      if (unchanged === "unchanged")
        return { state: "succeeded", versionId: undefined };
      const failureCode: FeedJobFailureCode =
        unchanged === "stale" ? "stale" : "deadline_exceeded";
      const failed = await dependencies.queue.fail(claim, failureCode);
      return failed ? { state: "failed", failureCode } : { state: "abandoned" };
    }
    await dependencies.files.writeFeedVersion(id, generated.bytes);
    versionId = id;
    const completion = await dependencies.queue.complete(claim, {
      id,
      contentSha256,
      byteSize: generated.bytes.byteLength,
      lineCount: generated.lineCount,
    });
    if (completion === "ok") return { state: "succeeded", versionId: id };
    // The finish was refused, so the file has no database half and is removed
    // rather than left to look like a version; the record's pointer was never
    // touched, so the previous version keeps serving. `lost` means someone else
    // owns the job now (or the deadline passed); `stale` means this attempt still
    // owns it but the record or an account changed under it, so the output must
    // not count as a success — and is not a generation fault either: it gets
    // its own code, and publishing again includes the change. `fail` still
    // records `deadline_exceeded` when the deadline passed in between.
    await dependencies.files.discardFeedVersion(id).catch(() => undefined);
    const failureCode: FeedJobFailureCode =
      completion === "stale" ? "stale" : "deadline_exceeded";
    const failed = await dependencies.queue.fail(claim, failureCode);
    return failed ? { state: "failed", failureCode } : { state: "abandoned" };
  } catch (error) {
    over.abort();
    if (versionId) {
      // `complete` may have committed and then failed on the way back. Deleting
      // the bytes without asking would leave a succeeded job whose version has no
      // file, so the row is read first; when it cannot be read, the bytes stay,
      // because an orphan file is recoverable and a missing one is not.
      let committed: string | null;
      try {
        committed = await dependencies.queue.committedVersion(claim.id);
      } catch {
        return { state: "abandoned" };
      }
      if (committed === versionId) return { state: "succeeded", versionId };
      await dependencies.files
        .discardFeedVersion(versionId)
        .catch(() => undefined);
    }
    // Which fault ended the run, in the order that decides it: the budget's own
    // abort is a deadline, an unreachable registry is the upstream's fault, and
    // everything else is this pipeline's.
    const failureCode: FeedJobFailureCode = signal.aborted
      ? "deadline_exceeded"
      : error instanceof UpstreamUnavailable
        ? "upstream_unavailable"
        : "generation_failed";
    const failed = await dependencies.queue.fail(claim, failureCode);
    return failed ? { state: "failed", failureCode } : { state: "abandoned" };
  } finally {
    clearInterval(heartbeat);
    over.abort();
  }
}

/** Claims at most one runnable job and runs it; `idle` when the queue is empty. */
export async function runOneFeedJob(
  dependencies: GenerateDependencies,
): Promise<FeedJobOutcome> {
  const claim = await dependencies.queue.claim();
  if (!claim) return { state: "idle" };
  return runClaimedFeedJob(dependencies, claim);
}
