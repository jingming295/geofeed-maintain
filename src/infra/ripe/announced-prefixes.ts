import {
  parseAnnouncedPrefixes,
  PrefixSyncFailure,
  type AnnouncedPrefix,
} from "../../modules/catalog/domain/prefix-sync";
import type { AnnouncedPrefixes } from "../../modules/catalog/ports/prefix-sync";
import { defaultRipeSourceApp, type RipeGate } from "./gate";

export type AnnouncedPrefixesConfig = {
  /** Full announced-prefixes endpoint; overridable so tests never call RIPE. */
  url: string;
  /** Per-attempt bound; the caller's signal bounds the run as a whole. */
  timeoutMs: number;
  /** Total attempts, 1..5. */
  maxRetry: number;
  /** The process's gate; without one (tests, the load test) nothing waits. */
  gate?: RipeGate;
  /** The identifier RIPEstat asks for; the default one when absent. */
  sourceApp?: string;
};

export const defaultAnnouncedPrefixesUrl =
  "https://stat.ripe.net/data/announced-prefixes/data.json";

function positiveInteger(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new Error(`${name} must be an integer in ${min}..${max}.`);
  return parsed;
}

/**
 * The environment form of the adapter's configuration, read where the adapter is
 * composed. `RIPE_TIMEOUT_MS` and `RIPE_MAX_RETRY` are the same knobs the feed
 * worker uses, so one deployment value tunes both upstreams; the URL is overridable
 * for an operator behind a proxy or a mirror and never comes from a request.
 */
export function readAnnouncedPrefixesConfig(
  env: Record<string, string | undefined> = process.env,
): AnnouncedPrefixesConfig {
  // Set-but-empty is absent, exactly like the numeric knobs below: a deployment
  // that writes `RIPE_ANNOUNCED_PREFIXES_URL=` in a template means "default".
  const url = env.RIPE_ANNOUNCED_PREFIXES_URL || defaultAnnouncedPrefixesUrl;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("RIPE_ANNOUNCED_PREFIXES_URL must be an absolute URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol))
    throw new Error("RIPE_ANNOUNCED_PREFIXES_URL must be an HTTP(S) URL.");
  return {
    url: parsed.href,
    timeoutMs: positiveInteger(
      env.RIPE_TIMEOUT_MS,
      "RIPE_TIMEOUT_MS",
      15_000,
      100,
      120_000,
    ),
    maxRetry: positiveInteger(env.RIPE_MAX_RETRY, "RIPE_MAX_RETRY", 3, 1, 5),
  };
}

// Unlike the generation client's pause, an abort here resolves: the loop's own
// `aborted` check then ends the run with the sanitized failure the sync answers,
// instead of an abort reason escaping from a timer.
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * RIPE Stat client for `announced-prefixes`. Every attempt is capped by the
 * per-attempt timeout and the whole loop by the caller's signal, which the sync
 * derives from its own budget — a slow registry ends the refresh, it does not
 * extend it. The request keeps the legacy shape: `resource=AS<number>` and no
 * `min_peers_seeing`, because the old refresh asked for every sighting; only
 * `sourceapp` is added. An attempt waits for its slot in the gate first, ahead
 * of waiting `prefix-overview` requests because someone is waiting for this
 * answer, and holds it until the body is read; its timeout starts with the slot,
 * and no pause holds one.
 */
export class RipeAnnouncedPrefixes implements AnnouncedPrefixes {
  constructor(private readonly config: AnnouncedPrefixesConfig) {
    if (
      !Number.isInteger(config.maxRetry) ||
      config.maxRetry < 1 ||
      config.maxRetry > 5 ||
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 100 ||
      config.timeoutMs > 120_000
    )
      throw new Error("Invalid RIPE announced-prefixes configuration.");
  }

  async list(
    asNumber: number,
    now: Date,
    signal: AbortSignal,
  ): Promise<AnnouncedPrefix[]> {
    const url = new URL(this.config.url);
    url.searchParams.set("resource", `AS${asNumber}`);
    url.searchParams.set(
      "sourceapp",
      this.config.sourceApp ?? defaultRipeSourceApp,
    );
    const { gate } = this.config;
    const request = async (): Promise<unknown> => {
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(this.config.timeoutMs),
        ]),
      });
      if (!response.ok) {
        // An unread body would keep the request open past its slot.
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status}`);
      }
      // A body that is not JSON is the same kind of answer as one that parses
      // but says nothing usable: refused here, so the catch below cannot mistake
      // it for a transient transport fault and retry it.
      try {
        return await response.json();
      } catch {
        throw new PrefixSyncFailure("upstream_unavailable");
      }
    };
    for (let attempt = 1; attempt <= this.config.maxRetry; attempt++) {
      // The caller's budget wins: an exhausted signal starts no further attempt,
      // and a pause that was cut short lands here rather than in the catch below.
      if (signal.aborted) throw new PrefixSyncFailure("upstream_unavailable");
      try {
        const body = await (gate
          ? gate.run(signal, request, { first: true })
          : request());
        return parseAnnouncedPrefixes(body, now);
      } catch (error) {
        // A body that cannot be read is not retried: the same bytes would be
        // parsed again, and a half-announced set is never turned into "nothing is
        // announced" by answering an empty list.
        if (error instanceof PrefixSyncFailure) throw error;
        if (signal.aborted || attempt === this.config.maxRetry)
          throw new PrefixSyncFailure("upstream_unavailable");
        await pause(1000 * attempt, signal);
      }
    }
    // Unreachable: the last attempt either returns or throws above.
    throw new PrefixSyncFailure("upstream_unavailable");
  }
}
